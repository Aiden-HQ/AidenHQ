// Intake's subscriber (`subscribes.intake.handler: batch`): one batch of logged events in, keyed effects out. It decides in
// code (rules.ts) and returns only effects the subscription applies with its checkpoint, each naming its triggering
// event's position so the work it causes carries that event's own authority:
//   upsert   its own rows in mod_intake (items, markers, processed, replies, day 0, owner corrections);
//   comment  a note on the open owner task of a conversation (who wrote and where, never the words);
//   enqueue  keyed work for inbox-agent: judge the queued items, or take a source's day 0;
//   call     the Gmail label clear when a labelled thread's task closes, as inbox-agent with that event's authority.
// A re-run of the same batch returns the same keys, so nothing applies twice.
import { createHash } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import { conv, fromOwner, lowValue, objectOf, safe, settle, taskText, type Ctx, type Ev, type Settled } from "./rules.ts";
import { asEv, context, type Row } from "./store.ts";

export const AGENT = "inbox-agent";
// A conversation's items wait this long for more of it before the agent is woken, so one run sees them together.
export const COALESCE_MS = 120_000;
export const DAY0_AFTER_MS = 3_600_000;
const CANCEL_WINDOW_MS = 48 * 3_600_000;
const AIDEN = "Aiden";

export type Logged = { position: string; source: string; kind: string; actor: unknown; taskId?: string | null; body: unknown; at: string };
type Pos = { position: string };
export type Effect =
  | (Pos & { kind: "upsert"; table: string; conflict: string[]; row: Row; update: "ignore" | "replace" })
  | (Pos & { kind: "comment"; key: string; task: string; body: string })
  | (Pos & { kind: "enqueue"; key: string; agent: string; due: string; input: Row })
  | (Pos & { kind: "call"; key: string; connection: string; tool: string; args: Row });

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hash = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
const iso = (ms: number) => new Date(ms).toISOString();

/** The item a logged event carries: the source event in its body, with the kernel's attestation of the owner as sender. */
export function itemOf(e: Logged): Ev | undefined {
  const body = isMap(e.body) ? { connection: e.source, kind: e.kind, ...e.body } : undefined;
  const ev = asEv(body);
  if (!ev) return undefined;
  const actor = isMap(e.actor) ? e.actor : {};
  if (actor.attestedOwner === true || actor.kind === "owner") ev.from_owner = true;
  if (!ev.at) ev.at = e.at;
  return ev;
}

const ownerActor = (a: unknown) => isMap(a) && (a.kind === "owner" || a.kind === "user");

export async function batch(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const events: Logged[] = isMap(input) && Array.isArray(input.events) ? input.events.filter(isLogged) : [];
  const q = ctx.db.query;
  const items = events.map((e) => ({ e, ev: itemOf(e) }));
  const c = await context(ctx, q, (sources) =>
    items.flatMap(({ ev }) => {
      if (!ev) return [];
      const own = conv(ev, { sources });
      return ev.connection === "slack" && ev.kind.startsWith("reaction_") ? [own, safe(`slack:${ev.resource}:${ev.id.split(":")[1] ?? ""}`)] : [own];
    }),
  );
  const out: Effect[] = [];
  const objects = items.flatMap(({ ev }) => (ev ? [objectOf(ev)] : []));
  const done = new Set((await q("select object from processed where object = any($1)", [objects])).rows.map((r) => String(r.object)));
  const seen = new Set((await q("select connection from day0")).rows.map((r) => String(r.connection)));
  const closedTasks = events.filter((e) => e.source === "core" && (e.kind === "task.done" || e.kind === "task.cancelled") && e.taskId);
  let judge: { at: number; position: string } | undefined;

  for (const { e, ev } of items) {
    if (!ev) continue;
    const object = objectOf(ev);
    if (done.has(object)) continue;
    done.add(object);
    if (ev.connection !== "intake" && !seen.has(ev.connection)) {
      seen.add(ev.connection);
      out.push({ position: e.position, kind: "upsert", table: "day0", conflict: ["connection"], row: { connection: ev.connection, first: ev.at ?? e.at }, update: "ignore" });
      const due = Date.parse(e.at) + DAY0_AFTER_MS;
      out.push({ position: e.position, kind: "enqueue", key: `intake:day0:${ev.connection}`, agent: AGENT, due: iso(due), input: { kind: "intake.day0", connection: ev.connection, text: `Follow your skill day0 for ${ev.connection}, then finish with a count line.` } });
    }
    const s = settle(ev, c);
    out.push(...effectsOf(e, ev, s, c));
    if (s.action === "judge" || s.judge || s.action === "route" || (s.action === "close" && s.task)) {
      const at = Date.parse(e.at);
      if (!judge || at > judge.at) judge = { at, position: e.position };
    }
  }
  if (judge) {
    // One judgment run per coalescing window: items arriving in the same window ride on the same keyed work.
    const window = Math.floor(judge.at / COALESCE_MS);
    out.push({ position: judge.position, kind: "enqueue", key: `intake:judge:${window}`, agent: AGENT, due: iso((window + 1) * COALESCE_MS), input: { kind: "intake.judgment", text: "Items wait for you. Follow your skill triage: read them with intake_items, act on and decide every item, record the outcomes with intake_decide, then finish with a count line." } });
  }
  out.push(...(await closures(closedTasks, ctx)));
  return out;
}

function isLogged(v: unknown): v is Logged {
  return isMap(v) && typeof v.position === "string" && typeof v.source === "string" && typeof v.kind === "string" && typeof v.at === "string";
}

// A judged item is keyed by its event; a routed one by the task marker it files under, so the label removed before its
// task was filed finds it and drops it.
function item(e: Logged, ev: Ev, c: Ctx, hint: Row | null, id = `${ev.connection}:${ev.id}`): Effect {
  return { position: e.position, kind: "upsert", table: "items", conflict: ["id"], row: { id, conv: conv(ev, c), ev: JSON.stringify(ev), hint: hint ? JSON.stringify(hint) : null, low: lowValue(ev), state: "queued", at: e.at }, update: "ignore" };
}

/** One settled item's effects. */
export function effectsOf(e: Logged, ev: Ev, s: Settled, c: Ctx): Effect[] {
  const out: Effect[] = [];
  const at = e.at;
  out.push({ position: e.position, kind: "upsert", table: "processed", conflict: ["object"], row: { object: objectOf(ev), action: s.action === "note" && s.judge ? "note+judge" : s.action, rule: s.rule ?? null, at }, update: "ignore" });
  if (ev.connection === "slack" && ev.bot === true) out.push({ position: e.position, kind: "upsert", table: "replies", conflict: ["id"], row: { id: `${ev.connection}:${ev.id}`, conv: conv(ev, c), ev: JSON.stringify(ev), at }, update: "ignore" });
  if (s.action === "route") {
    // Code decided the owner (or a teammate) takes it: the agent files the task as given and records it with intake_decide.
    const pin = ev.kind.startsWith("reaction_");
    const convs = ev.connection === "slack" && ev.kind === "reaction_added" ? [conv(ev, c), safe(`slack:${ev.resource}:${ev.id.split(":")[1] ?? ""}`)] : [conv(ev, c)];
    out.push(item(e, ev, c, { action: "route", target: s.target ?? "owner", marker: `source:${s.source ?? conv(ev, c)}`, convs, ...(s.labels ? { labels: s.labels } : {}), ...taskText(ev, s, c), author: pin ? null : (ev.author ?? null) }, `route:${s.source ?? conv(ev, c)}`));
  }
  if (s.action === "note" && s.task) {
    const who = ev.author_name ?? ev.author ?? "someone";
    // Who wrote and where, never the words: a note lands before anyone judges it.
    const body = `${s.why} ${who}${fromOwner(ev) ? " (you)" : ""} wrote${ev.url ? `: ${ev.url}` : " again"}.`;
    out.push({ position: e.position, kind: "comment", key: `intake:note:${hash(s.task, ev.connection, ev.id)}`, task: s.task, body });
  }
  if (s.action === "close" && s.task) {
    out.push(item(e, ev, c, { action: "close", task: s.task, why: s.why }));
    out.push({ position: e.position, kind: "upsert", table: "markers", conflict: ["conv"], row: { conv: conv(ev, c), task: s.task, open: false }, update: "replace" });
  } else if (s.action === "close" && s.source) {
    // Labelled and unlabelled before its task was filed: the filing still waiting is dropped.
    out.push({ position: e.position, kind: "upsert", table: "items", conflict: ["id"], row: { id: `route:${s.source}`, conv: conv(ev, c), ev: JSON.stringify(ev), state: "dropped", at }, update: "replace" });
  }
  if (s.action === "judge" || s.judge) out.push(item(e, ev, c, null));
  return out;
}

/**
 * A closed owner task closes its conversations: a labelled Gmail thread loses `Aiden` (once per task), and the owner's own
 * cancel within 48 hours of filing becomes an owner rule dropping that sender.
 */
async function closures(closed: Logged[], ctx: HostApi): Promise<Effect[]> {
  if (!closed.length) return [];
  const { rows } = await ctx.db.query("select conv, task, key, account, name, open, at from markers where task = any($1)", [closed.map((e) => e.taskId)]);
  const out: Effect[] = [];
  for (const e of closed) {
    const marks = rows.filter((r) => r.task === e.taskId);
    for (const m of marks) {
      const c = String(m.conv);
      out.push({ position: e.position, kind: "upsert", table: "markers", conflict: ["conv"], row: { conv: c, task: String(m.task), open: false }, update: "replace" });
      if (m.open === true && c.startsWith("gmail:") && !c.startsWith("gmail:label:")) {
        out.push({ position: e.position, kind: "call", key: `intake:unlabel:${e.taskId}:${c}`, connection: "google_workspace", tool: "gmail_label", args: { thread_id: c.slice("gmail:".length), remove: [AIDEN], ...(typeof m.account === "string" ? { account: m.account } : {}) } });
      }
    }
    const keyed = marks.find((m) => typeof m.key === "string");
    if (e.kind !== "task.cancelled" || !ownerActor(e.actor) || !keyed) continue;
    const filed = Math.min(...marks.map((m) => (m.at instanceof Date ? m.at.getTime() : Date.parse(String(m.at)))));
    if (Date.parse(e.at) - filed > CANCEL_WINDOW_MS) continue;
    const key = String(keyed.key);
    out.push({ position: e.position, kind: "upsert", table: "rules", conflict: ["source"], row: { origin: "owner", match: JSON.stringify(matchOfKey(key)), action: "drop", key, name: typeof keyed.name === "string" ? keyed.name : null, source: `cancel:${e.position}` }, update: "ignore" });
  }
  return out;
}

const matchOfKey = (key: string) => {
  const [connection = "", field, ...rest] = key.split("|");
  return field === "author" ? { connection, author: [rest.join("|")] } : { connection, resource: [rest.join("|")] };
};

