// Intake's subscribers. `batch` reads every item of the sources its agent may read; `on_task` reads the core's task
// events. Each settles in code (rules.ts), writes Intake's own rows in mod_intake, and returns the effects the kernel
// applies with its checkpoint, each naming the event that caused it so the work carries that event's own authority:
//   comment  a note on the open owner task of a conversation (who wrote and where, never the words);
//   enqueue  work for inbox-agent on its standing task: judge the waiting items, or take a source's day 0;
//   call     the Gmail label clear when a labelled thread's task closes, as inbox-agent.
// The rows and the effects of one event are recorded together under its position, so a re-run of a batch (a crash
// before the checkpoint) returns exactly the effects it returned before, which the kernel keys by position and order.
import type { HostApi } from "@aidenhq/core-sdk";
import { conv, fromOwner, lowValue, matchOf, objectOf, pinnedThread, settle, taskText, type Ctx, type Ev, type Settled } from "./rules.ts";
import { asEv, base, markers, type Base } from "./store.ts";

type Query = HostApi["db"]["query"];
export const AGENT = "inbox-agent";
// The event routine whose standing task Intake's work lands on (inbox-agent has more than one).
export const ROUTINE = "intake.intake-work";
const CANCEL_WINDOW_MS = 48 * 3_600_000;
const AIDEN = "Aiden";

export type Delivered = { position: string; source: string; connection?: string; kind: string; actor: unknown; body: unknown; at?: string; taskId?: string; route?: "held" | "pending"; released?: true };
type Out =
  | { kind: "enqueue"; agent: string; routine: string; body: Record<string, unknown> }
  | { kind: "create_task"; agent: string; title: string; body: string; markers: string[] }
  | { kind: "comment"; task: string; body: string } | { kind: "call"; connection: string; tool: string; args: Record<string, unknown> };
export type Effect = { position: string } & Out;

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const JUDGE = { kind: "intake.judgment", text: "Items wait for you. Follow your skill triage: read them with intake_items, act on and decide every item, record the outcomes with intake_decide, then finish with a count line." };

function isDelivered(v: unknown): v is Delivered {
  return isMap(v) && typeof v.position === "string" && typeof v.source === "string" && typeof v.kind === "string";
}

/** The item a delivered event carries: the source event in its body; the kernel's attestation says when the owner sent it. */
export function itemOf(e: Delivered): Ev | undefined {
  if (!isMap(e.body)) return undefined;
  // The kernel's connection and kind win over anything the body carries.
  const ev = asEv({ ...e.body, connection: e.connection ?? e.source, kind: e.kind });
  if (!ev) return undefined;
  // When the source gives no time of its own, the log's is the message's (answered asks compare them).
  if (ev.at === undefined && typeof e.at === "string") ev.at = e.at;
  const actor = isMap(e.actor) ? e.actor : {};
  if (actor.attestedOwner === true || actor.kind === "owner") ev.from_owner = true;
  // A summons held or pending for a teammate is never a candidate for the owner's rules.
  if (e.route) ev.held = true;
  return ev;
}

/** The rule context for one item: the markers of its conversation (and, for a pin, of the pinned message's thread). */
export async function contextFor(q: Query, b: Base, ev: Ev): Promise<Ctx> {
  const own = conv(ev, b);
  const known = await markers(q, ev.connection === "slack" && ev.kind.startsWith("reaction_") ? [own, pinnedThread(ev)] : [own]);
  return { ...b, marker: (c) => known.get(c) };
}

async function taskId(q: Query, number: string): Promise<string | undefined> {
  const { rows } = await q("select id from tasks where number = $1", [number]);
  return typeof rows[0]?.id === "string" ? rows[0].id : undefined;
}

// An item already queued or decided stays as it is; one dropped (a label removed before its task was filed) is queued
// again when the label comes back.
async function queueItem(q: Query, it: { id: string; ev: Ev; c: Ctx; hint: Record<string, unknown> | null; owner: boolean }): Promise<void> {
  await q(
    `insert into items (id, conv, ev, hint, low, owner) values ($1, $2, $3, $4, $5, $6)
     on conflict (id) do update set ev = excluded.ev, hint = excluded.hint, owner = excluded.owner, state = 'queued', claim = null, claim_at = null, at = now() where items.state = 'dropped'`,
    [it.id, conv(it.ev, it.c), JSON.stringify(it.ev), it.hint ? JSON.stringify(it.hint) : null, lowValue(it.ev), it.owner],
  );
}

/**
 * Writes one settled item's rows and returns what it owes outside Intake; `queued` says the agent has something to act
 * on. With `effects` false (inside a tool call, which returns no effects) a teammate route is handed to the agent too.
 */
export async function settleItem(q: Query, it: { ev: Ev; s: Settled; c: Ctx; effects: boolean; owner: boolean }): Promise<{ out: Out[]; queued: boolean }> {
  const { ev, s, c, owner } = it;
  const out: Out[] = [];
  let queued = false;
  const cv = conv(ev, c);
  await q("insert into processed (object, action, rule, missed) values ($1, $2, $3, $4) on conflict (object) do nothing", [objectOf(ev), s.action === "note" && s.judge ? "note+judge" : s.action, s.rule ?? null, s.missed ? JSON.stringify(s.missed) : null]);
  if (ev.connection === "slack" && ev.bot === true) await q("insert into replies (id, conv, ev) values ($1, $2, $3) on conflict (id) do nothing", [`${ev.connection}:${ev.id}`, cv, JSON.stringify(ev)]);
  let judge = s.action === "judge" || s.judge === true;
  if (s.action === "route" && s.target && s.target !== "owner" && it.effects) {
    // A rule routes it to a teammate: filed at once through the kernel's keyed task writer, saying which rule routed it.
    // A teammate's task is theirs: Intake keeps no marker on it, so a follow-up is judged. One filing per conversation:
    // a later message in it is judged rather than filed again.
    const marker = `source:${s.source ?? cv}`;
    const first = await q("insert into routed (marker, agent) values ($1, $2) on conflict do nothing returning marker", [marker, s.target]);
    if (first.rowCount) out.push({ kind: "create_task", agent: s.target, ...taskText(ev, s, c), markers: [marker] });
    else {
      judge = true;
      await q("update processed set action = 'judge' where object = $1", [objectOf(ev)]);
    }
  } else if (s.action === "route") {
    // Code decided the owner takes it: the agent files the task as given and records it with intake_decide.
    const pin = ev.kind.startsWith("reaction_");
    const convs = ev.connection === "slack" && ev.kind === "reaction_added" ? [cv, pinnedThread(ev)] : [cv];
    await queueItem(q, { id: `route:${s.source ?? cv}`, ev, c, hint: { action: "route", target: s.target ?? "owner", marker: `source:${s.source ?? cv}`, convs, ...(s.labels ? { labels: s.labels } : {}), ...taskText(ev, s, c), author: pin ? null : (ev.author ?? null) }, owner });
    queued = true;
  }
  if (s.action === "note" && s.task) {
    const id = await taskId(q, s.task);
    const who = ev.author_name ?? ev.author ?? "someone";
    // Who wrote and where, never the words: a note lands before anyone judges it.
    if (id) out.push({ kind: "comment", task: id, body: `${s.why} ${who}${fromOwner(ev) ? " (you)" : ""} wrote${ev.url ? `: ${ev.url}` : " again"}.` });
    else judge = true;
  }
  // Labelled again while its close waits for judgment: the label back supersedes the close.
  if (s.action === "leave" && s.task) await q("update items set state = 'dropped' where state = 'queued' and hint->>'action' = 'close' and hint->>'task' = $1", [s.task]);
  if (s.action === "close" && s.task) {
    await queueItem(q, { id: `${ev.connection}:${ev.id}`, ev, c, hint: { action: "close", task: s.task, why: s.why }, owner });
    queued = true;
  } else if (s.action === "close" && s.source) {
    // Labelled and unlabelled before its task was filed: the filing still waiting is dropped.
    await q("update items set state = 'dropped' where id = $1 and state = 'queued'", [`route:${s.source}`]);
  }
  if (judge) {
    await queueItem(q, { id: `${ev.connection}:${ev.id}`, ev, c, hint: s.missed ? { action: "judge", rule: s.rule ?? null, missed: s.missed } : null, owner });
    queued = true;
  }
  return { out, queued };
}

async function onItem(q: Query, b: Base, e: Delivered): Promise<Out[]> {
  const ev = itemOf(e);
  if (!ev || ev.connection === "intake") return [];
  const out: Out[] = [];
  // Asked for on the source's first event, and again on a later one while it is not taken (the first ask may have been
  // refused, say while the routine was paused), at most hourly. Its row is locked before any `processed` row, as
  // intake_day0 takes them.
  const first = await q(
    "insert into day0 (connection, first) values ($1, now()) on conflict (connection) do update set asked = now() where day0.done is null and day0.asked < now() - interval '1 hour' returning connection",
    [ev.connection],
  );
  if (first.rowCount) out.push({ kind: "enqueue", agent: AGENT, routine: ROUTINE, body: { kind: "intake.day0", connection: ev.connection, text: `Follow your skill day0 for ${ev.connection}, then finish with a count line.` } });
  // A summoned conversation's line is its teammate's: Intake marks it `held` (so day 0 passes it over) and acts on nothing.
  // If the summons is released without a task, the kernel hands the line back once, flagged `released`, and that copy
  // takes the held mark's place and is triaged like any other.
  const object = objectOf(ev);
  if (ev.held) {
    await q("insert into processed (object, action) values ($1, 'held') on conflict do nothing", [object]);
    return out;
  }
  if (e.released === true) await q("delete from processed where object = $1 and action = 'held'", [object]);
  if ((await q("select 1 from processed where object = $1", [object])).rowCount) return out;
  const c = await contextFor(q, b, ev);
  // The kernel gives an event the owner's authority only when it attests its sender as the owner.
  const owner = isMap(e.actor) && e.actor.attestedOwner === true;
  const r = await settleItem(q, { ev, s: settle(ev, c), c, effects: true, owner });
  out.push(...r.out);
  if (r.queued) out.push({ kind: "enqueue", agent: AGENT, routine: ROUTINE, body: JUDGE });
  return out;
}

/**
 * The core's task events: a filed task's number maps to its id (a note needs it); a closed one closes its conversations,
 * a labelled Gmail thread loses `Aiden`, and the owner's own cancel within 48 hours of filing becomes an owner rule
 * dropping that sender.
 */
/** A sender rule from the owner's word, the latest on its key: learned and earlier owner rules on it go. */
async function ownerRule(q: Query, r: { key: string; action: string; name: unknown; source: string }): Promise<void> {
  await q("delete from rules where key = $1 and source <> $2", [r.key, r.source]);
  await q("insert into rules (origin, match, action, key, name, source) values ('owner', $1, $2, $3, $4, $5) on conflict (source) do nothing", [JSON.stringify(matchOf(r.key)), r.action, r.key, typeof r.name === "string" ? r.name : null, r.source]);
}

async function onTask(q: Query, b: Base, e: Delivered): Promise<Out[]> {
  const number = isMap(e.body) && (typeof e.body.number === "number" || typeof e.body.number === "string") ? String(e.body.number) : undefined;
  if (!number || !e.taskId) return [];
  await q("insert into tasks (number, id) values ($1, $2) on conflict (number) do nothing", [number, e.taskId]);
  const owner = isMap(e.actor) && (e.actor.kind === "owner" || e.actor.kind === "user");
  if (e.kind === "task.assigned") {
    // The owner handing a task Intake filed to a teammate teaches a sender rule at once (undoable on the page), when that
    // teammate can take the sender's items; otherwise the refusal is recorded with its reason.
    const to = isMap(e.body) && typeof e.body.to === "string" ? e.body.to : undefined;
    if (!owner || !to || to === "owner") return [];
    const keyed = (await q("select key, name from markers where task = $1 and key is not null limit 1", [number])).rows[0];
    if (!keyed) return [];
    const key = String(keyed.key);
    const reason = b.refuse(to, key.split("|")[0] ?? "");
    const source = `assign:${e.taskId}:${e.position}`;
    if (reason) await q("insert into rejections (source, key, target, reason) values ($1, $2, $3, $4) on conflict (source) do nothing", [source, key, to, reason]);
    else await ownerRule(q, { key, action: `route:${to}`, name: keyed.name, source });
    return [];
  }
  if (e.kind !== "task.done" && e.kind !== "task.cancelled") return [];
  const { rows } = await q("select conv, key, account, name, open, at from markers where task = $1", [number]);
  const out: Out[] = [];
  for (const m of rows) {
    const c = String(m.conv);
    if (m.open === true && c.startsWith("gmail:") && !c.startsWith("gmail:label:")) {
      out.push({ kind: "call", connection: "google_workspace", tool: "gmail_label", args: { thread_id: c.slice("gmail:".length), remove: [AIDEN], ...(typeof m.account === "string" ? { account: m.account } : {}) } });
    }
  }
  await q("update markers set open = false where task = $1", [number]);
  const keyed = rows.find((m) => typeof m.key === "string");
  if (e.kind === "task.cancelled" && owner && keyed) {
    const filed = Math.min(...rows.map((m) => (m.at instanceof Date ? m.at.getTime() : Date.parse(String(m.at)))));
    if (Date.now() - filed <= CANCEL_WINDOW_MS) await ownerRule(q, { key: String(keyed.key), action: "drop", name: keyed.name, source: `cancel:${e.taskId}` });
  }
  return out;
}

async function taskConnections(q: Query, events: Delivered[]): Promise<string[]> {
  const numbers = events.flatMap((e) => (e.kind === "task.assigned" && isMap(e.body) && e.body.number !== undefined ? [String(e.body.number)] : []));
  if (!numbers.length) return [];
  const { rows } = await q("select distinct split_part(key, '|', 1) as c from markers where task = any($1) and key is not null", [numbers]);
  return rows.map((r) => String(r.c));
}

function asOut(v: Record<string, unknown>): Out[] {
  if (v.kind === "enqueue" && typeof v.agent === "string" && typeof v.routine === "string" && isMap(v.body)) return [{ kind: "enqueue", agent: v.agent, routine: v.routine, body: v.body }];
  if (v.kind === "create_task" && typeof v.agent === "string" && typeof v.title === "string" && typeof v.body === "string" && Array.isArray(v.markers)) return [{ kind: "create_task", agent: v.agent, title: v.title, body: v.body, markers: v.markers.map(String) }];
  if (v.kind === "comment" && typeof v.task === "string" && typeof v.body === "string") return [{ kind: "comment", task: v.task, body: v.body }];
  if (v.kind === "call" && typeof v.connection === "string" && typeof v.tool === "string" && isMap(v.args)) return [{ kind: "call", connection: v.connection, tool: v.tool, args: v.args }];
  return [];
}

export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  if (handler !== "batch" && handler !== "on_task") throw new Error(`intake has no subscriber ${handler}`);
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  // The directory covers each item's connection, and for an owner's reassignment, the connection of the task's sender.
  const conns = handler === "batch" ? events.flatMap((e) => itemOf(e)?.connection ?? []) : await taskConnections(ctx.db.query, events);
  const b = await base(ctx, ctx.db.query, conns);
  return ctx.db.tx(async ({ query: q }) => {
    const all: Effect[] = [];
    for (const e of events) {
      const prior = (await q("select effects from deliveries where handler = $1 and position = $2", [handler, e.position])).rows[0];
      const out = prior ? (Array.isArray(prior.effects) ? prior.effects.filter(isMap).flatMap(asOut) : []) : handler === "batch" ? await onItem(q, b, e) : await onTask(q, b, e);
      if (!prior) await q("insert into deliveries (handler, position, effects) values ($1, $2, $3)", [handler, e.position, JSON.stringify(out)]);
      all.push(...out.map((o) => ({ position: e.position, ...o })));
    }
    return all;
  });
}
