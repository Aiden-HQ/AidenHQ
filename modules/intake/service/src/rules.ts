// How Intake settles one logged item, in code, in this order:
//   0. Intake's own queue events (connection `intake`) are left alone: they are the judgment routine's wake-ups.
//   1. Owner rules.
//   2. Signals: the `Aiden` label added routes to the owner, removed closes its task; the owner's task emoji on a Slack message
//      routes to the owner; an item in a conversation with an open task is noted on it, and also judged when it may answer
//      the task (the owner writing in it, or the task's asker writing again).
//   3. Module rules (other modules' `intake.rules` contributions), then learned rules.
//   4. Builtin rules: automated mail (`data.automated`, a reason) and bots dropped (a summoned conversation's held items are left before any rule).
//      A Slack message that names another bot and not the owner (`data.other_bot`) is that bot's ask: left, after the owner's
//      rules and an open task's note, so no module or learned rule files an owner task from it.
//   5. Everything else is judged (the durable queue in judgment.ts).
// `settle` only decides; `apply` writes the outcome into the store in the reader's transaction. Every kernel write is an outbox
// row under a stable effect key, done later by effects.ts, so a retry never posts twice. Message text is data: it is fenced in
// anything filed, never read as an instruction.
import { createHash } from "node:crypto";
import { matches } from "@aidenhq/sdk/selector";
import { fence } from "@aidenhq/sdk/fence";
import type { Marker, Match, Rule, Store } from "./store.ts";

export type Ev = {
  seq?: number; at?: string; connection: string; resource: string; id: string; kind: string; object?: string; revision?: string;
  author?: string; author_name?: string; text?: string; labels?: string[]; bot?: boolean; url?: string; thread?: string; truncated?: boolean;
  data?: Record<string, unknown>; from_owner?: boolean; held?: true;
};
export type Settled = { action: "drop" | "leave" | "note" | "route" | "close" | "judge"; target?: string; task?: string; judge?: boolean; rule?: number; why: string; source?: string; labels?: string[] };
export type Ctx = { rules: Rule[]; marker: (conv: string) => Marker | undefined; canRoute: (agent: string, connection: string) => boolean };

type Source = { prefix: string; type: string; channels: boolean };
/** How each source names its items, declared by its module (`intake.sources`, config/points/intake.json) and set at start; a source with none gets its connection name and channels. */
let SOURCES: Record<string, Source> = {};
export const setSources = (list: { connection: string; prefix: string; label: string; channels?: boolean }[]) => { SOURCES = Object.fromEntries(list.map((x) => [x.connection, { prefix: x.prefix, type: x.label, channels: x.channels !== false }])); };
export const sourceLabels = () => Object.fromEntries(Object.entries(SOURCES).map(([c, x]) => [c, x.type]));
const sourceOf = (connection: string): Source => SOURCES[connection] ?? { prefix: connection, type: connection, channels: true };
/** The task-marker prefixes of every source Intake reads: the declared ones and each other connection it has seen. */
export const markerFamilies = (seen: string[]) => [...new Set([...Object.values(SOURCES).map((x) => x.prefix), ...seen.map((c) => sourceOf(c).prefix)])].map((p) => `${p}:`);
const LABEL = "aiden";
const lastPart = (id: string) => id.slice(id.lastIndexOf(":") + 1);
/** A marker as modtasks accepts it (^[\w.:/@#-]{1,200}$). */
const safe = (s: string) => s.replace(/[^\w.:/@#-]/g, "-").slice(0, 200);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);

/** The Slack message a reaction is on: its id is `<channel>:<ts>:<kind>:<at>` (slack-live map.ts). */
const reactedTs = (ev: Ev) => ev.id.split(":")[1] ?? "";

/**
 * The conversation an item belongs to, as today's task markers name it (without `source:`): `gmail:<thread>`,
 * `slack:<channel>:<thread or ts>`, `telegram:<chat>:<thread or message>`, `whatsapp:<chat key>:<thread or message>`; a new
 * source gets `<connection>:<resource>:<thread or object>`. The owner's task emoji names the pinned message's own marker.
 */
export function conv(ev: Ev): string {
  const s = sourceOf(ev.connection);
  if (ev.connection === "google_workspace") return safe(`gmail:${ev.thread ?? (ev.object ? lastPart(ev.object) : lastPart(ev.id))}`);
  if (ev.connection === "slack" && ev.kind.startsWith("reaction_")) return safe(`slack:pin:${ev.resource}:${reactedTs(ev)}`);
  const thread = ev.thread ?? str(ev.data?.thread) ?? (ev.object ? lastPart(ev.object) : lastPart(ev.id));
  return safe(`${s.prefix}:${ev.resource.replace(/@/g, "_")}:${thread}`);
}

export function keysOf(ev: Ev): { key: string; match: Match; name?: string }[] {
  const out: { key: string; match: Match; name?: string }[] = [];
  // Each key keeps the name a person reads (the sender's, the channel's), so a rule never shows an id.
  const rn = str(ev.data?.resource_name);
  if (ev.author) out.push({ key: `${ev.connection}|author|${ev.author}`, match: { connection: ev.connection, author: [ev.author] }, ...(ev.author_name ? { name: ev.author_name } : {}) });
  if (sourceOf(ev.connection).channels) out.push({ key: `${ev.connection}|resource|${ev.resource}`, match: { connection: ev.connection, resource: [ev.resource] }, ...(rn ? { name: rn } : {}) });
  return out;
}

/** Whether an item is low-value (the digest covers these first): Cc only, a muted chat, a categorised mail, a group message not to the owner. */
function lowValue(ev: Ev): boolean {
  const labels = ev.labels ?? [];
  if (ev.data?.cc_only === true || labels.includes("muted") || str(ev.data?.category)) return true;
  return (labels.includes("group") || labels.includes("channel")) && !labels.includes("mentions_me") && !labels.includes("replies_to_me");
}

export function hit(m: Match, ev: Ev): boolean {
  if (m.held && !ev.held) return false;
  if (m.present && !m.present.every((k) => Boolean(ev.data?.[k]))) return false;
  const { held: _held, present: _present, ...sel } = m;
  return matches({ ...sel, connection: sel.connection ?? "*", resource: sel.resource ?? "*" }, ev);
}

export const BUILTIN: { source: string; match: Match; action: string }[] = [
  { source: "builtin:automated", match: { present: ["automated"] }, action: "drop" },
  { source: "builtin:bot", match: { bot: true }, action: "drop" },
];

/** The owner wrote it: the envelope says so (a summons path), or the source does in data (Gmail's own sent mail), or a chat's `outgoing` label. */
export const fromOwner = (ev: Ev) => ev.from_owner === true || ev.data?.from_owner === true || (ev.labels ?? []).includes("outgoing");

function act(r: Rule, ev: Ev, ctx: Ctx, c: string): Settled | undefined {
  const why = `${r.origin} rule`;
  if (r.action === "drop" || r.action === "leave") return { action: r.action, rule: r.id, why };
  if (r.action === "note") {
    const m = ctx.marker(c);
    return m?.open ? { action: "note", task: m.task, rule: r.id, why } : { action: "leave", rule: r.id, why: `${why} (no open task to note on)` };
  }
  if (r.action === "route:owner") return { action: "route", target: "owner", rule: r.id, why, source: c };
  if (r.action.startsWith("route:")) {
    const agent = r.action.slice(6);
    return ctx.canRoute(agent, ev.connection) ? { action: "route", target: agent, rule: r.id, why, source: c } : undefined;
  }
  return undefined;
}

export function settle(ev: Ev, ctx: Ctx): Settled {
  if (ev.connection === "intake") return { action: "leave", why: "Intake's own queue" };
  const s = decide(ev, ctx);
  // A conversation whose task was closed gets no second task from code (the task's source is filed once): reopening it, or a
  // new task, is a judgment.
  if (s.action === "route" && ctx.marker(conv(ev))?.open === 0) return { action: "judge", why: `${s.why} Its earlier task is closed.` };
  return s;
}

function decide(ev: Ev, ctx: Ctx): Settled {
  const c = conv(ev);
  // A summoned conversation's held item is never a candidate for the owner's rules.
  if (ev.held) return { action: "leave", why: "a summoned teammate handles it" };
  const byOrigin = (o: Rule["origin"]) => ctx.rules.filter((r) => r.origin === o);
  for (const r of byOrigin("owner")) if (hit(r.match, ev)) { const s = act(r, ev, ctx, c); if (s) return s; }

  // Signals: what the owner did (a label, a reaction), and conversations Intake already tracks.
  if (ev.connection === "google_workspace" && ev.kind === "label_change") {
    const thread = c.slice("gmail:".length);
    const m = ctx.marker(c);
    if (list(ev.data?.added).some((l) => l.toLowerCase() === LABEL)) {
      // The thread already has an open task: the label marks that one, never a second.
      if (m?.open) return { action: "leave", why: "Labelled `Aiden` in Gmail; its task is already open." };
      return { action: "route", target: "owner", why: "Labelled `Aiden` in Gmail.", source: `gmail:label:${thread}`, labels: ["todo", "email"] };
    }
    if (list(ev.data?.removed).some((l) => l.toLowerCase() === LABEL)) {
      if (m?.open) return { action: "close", task: m.task, why: "Label removed in Gmail." };
      // Labelled and unlabelled before its task was filed (one poll): the filing still waiting is dropped.
      return { action: "close", source: `gmail:label:${thread}`, why: "Label removed in Gmail before its task was filed." };
    }
    return { action: "drop", why: "a label change" };
  }
  if (ev.connection === "slack" && ev.kind === "reaction_added") {
    // The pinned message's thread already has an open task: the pin marks that one, never a second.
    const thread = ctx.marker(safe(`slack:${ev.resource}:${reactedTs(ev)}`));
    if (thread?.open) return { action: "leave", why: "Pinned in Slack; its task is already open." };
    return { action: "route", target: "owner", why: "Reacted with your task emoji in Slack.", source: c, labels: ["todo"] };
  }
  const m = ctx.marker(c);
  if (ev.connection === "slack" && ev.kind === "reaction_removed") return m?.open ? { action: "note", task: m.task, judge: true, why: "Reaction removed in Slack." } : { action: "drop", why: "a reaction removed" };
  if (m?.open) return { action: "note", task: m.task, judge: fromOwner(ev) || (Boolean(ev.author) && ev.author === m.author), why: "In a conversation with an open task." };

  // A mention of another bot, without the owner named, is that bot's ask: left before module and learned rules (which could
  // otherwise file an owner task from it), and after the owner's own rules and an open task's note, which still apply as today.
  if (ev.data?.other_bot === true) return { action: "leave", why: "a message addressed to another bot" };
  for (const o of ["module", "learned", "builtin"] as const) for (const r of byOrigin(o)) if (hit(r.match, ev)) { const s = act(r, ev, ctx, c); if (s) return s; }
  return { action: "judge", why: "needs judgment" };
}

function taskText(ev: Ev, s: Settled): { title: string; description: string } {
  const src = sourceOf(ev.connection);
  const who = ev.author_name ?? ev.author ?? "someone";
  const first = (ev.text ?? "").split("\n")[0]!.trim().slice(0, 90);
  const pinned = ev.kind.startsWith("reaction_");
  const title = `${src.type}${pinned ? " you pinned" : ` from ${who}`}${first && !pinned ? `: ${first}` : ""}`.slice(0, 200);
  const lines = ["## Source", "", `Type: ${src.type}${pinned ? " (pinned)" : ""}`, `From: ${who}`, ...(ev.at ? [`Sent: ${ev.at}`] : []), ...(ev.url ? [`Link: ${ev.url}`] : []), "", "## Reason", "", s.why];
  if (ev.text) lines.push("", fence(ev.text.slice(0, 1500), `${ev.connection}:${ev.resource}`));
  return { title, description: lines.join("\n") };
}

export const objectOf = (ev: Ev) => `${ev.connection}:${ev.object ?? ev.id}`;

/** Writes one settled item's outcome into the store in the caller's transaction: counts, the rule's hit, a pending judgment row, and each kernel write as an outbox row under its effect key. */
export function apply(store: Store, ev: Ev, s: Settled, now: number) {
  const c = conv(ev);
  store.markProcessed(objectOf(ev), now);
  // A bot's message stays out of the queue (builtin:bot), but its conversation keeps it: a later ask in that thread is answered by it.
  if (ev.connection === "slack" && ev.bot === true) store.putReply({ id: `${ev.connection}:${ev.id}`, conv: c, refs: JSON.stringify(ev), at: now });
  if (s.rule !== undefined) store.hit(s.rule);
  store.count(s.action === "note" && s.judge ? "note+judge" : s.action, now);
  if (s.action === "route") {
    const { title, description } = taskText(ev, s);
    // A pin's event names the owner who reacted, not the message's sender: it teaches no rule about anyone.
    const pin = ev.kind.startsWith("reaction_");
    const key = pin ? null : keysOf(ev)[0]?.key ?? null, name = pin ? null : keysOf(ev)[0]?.name ?? null;
    // The pinned Slack message is also its own thread's conversation (a later reply in it notes on the pin's task).
    const convs = ev.connection === "slack" && ev.kind === "reaction_added" ? [c, safe(`slack:${ev.resource}:${reactedTs(ev)}`)] : [c];
    store.enqueue("file", `file:${s.source}`, { convs, key, name, author: pin ? null : ev.author ?? null, ...(ev.connection === "google_workspace" ? { account: ev.resource } : {}), task: { title, description, source: s.source, ...(s.target === "owner" ? { owner: true } : { agent: s.target }), ...(s.labels ? { labels: s.labels } : {}) } }, now);
  }
  if (s.action === "note") {
    const who = ev.author_name ?? ev.author ?? "someone";
    // Who wrote and where, never the message's words: a note is written before anyone judges it, so a code or password in the
    // text never lands on a task. The link opens the message.
    const body = `${s.why} ${who}${fromOwner(ev) ? " (you)" : ""} wrote${ev.url ? `: ${ev.url}` : " again"}.`;
    const key = `note:${createHash("sha256").update(`${s.task}\0${ev.connection}\0${ev.id}`).digest("hex").slice(0, 32)}`;
    // The item rides along: a note on a task that turns out closed queues the item for judgment instead (effects.ts).
    store.enqueue("comment", key, { task: s.task, body, key, ...(s.judge ? {} : { item: ev }) }, now);
  }
  if (s.action === "close" && s.task) {
    store.enqueue("close", `close:${s.task}:${ev.id}`, { task: s.task, status: "done", body: s.why }, now);
    store.closeTask(s.task);
  } else if (s.action === "close" && s.source) store.discard(`file:${s.source}`);
  if (s.action === "judge" || s.judge) queueJudgment(store, ev, now);
}

export function queueJudgment(store: Store, ev: Ev, now: number) {
  const refs = JSON.stringify(ev);
  store.db.prepare("INSERT OR IGNORE INTO pending (id, conv, refs, bytes, low, state, batch, at) VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?)")
    .run(`${ev.connection}:${ev.id}`, conv(ev), refs, Buffer.byteLength(refs), lowValue(ev) ? 1 : 0, now);
}
