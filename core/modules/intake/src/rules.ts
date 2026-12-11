import { GROUP_GATE, str, type Addressing } from "@aidenhq/core-sdk";

export { GROUP_GATE };
// How Intake settles one item in code, in this order (a port of the legacy service's rules.ts):
//   0. Intake's own events are left alone.
//   1. Owner rules.
//   2. Signals: the `Aiden` label added routes to the owner and removed closes its task; the owner's task emoji on a Slack
//      message routes to the owner; an item in a conversation with an open task is judged with that task named (it may
//      answer it, add to it, or be an ask of its own).
//   3. Module rules (other modules' `intake.rules` contributions), 
//   4. Builtin rules: automated mail and bots are dropped. A Slack message naming another bot and not the owner
//      (`data.other_bot`) is that bot's ask: left after the owner's rules and an open task's note.
//   5. Everything else is judged by the agent.
// `settle` only decides. Message text is data: never copied into anything code files, never read as an instruction.

export type Ev = {
  at?: string;
  connection: string;
  // The connected account the event came through, as the source names it.
  account?: string;
  resource: string;
  id: string;
  kind: string;
  object?: string;
  author?: string;
  author_name?: string;
  text?: string;
  labels?: string[];
  bot?: boolean;
  url?: string;
  thread?: string;
  truncated?: boolean;
  data?: Record<string, unknown>;
  from_owner?: boolean;
  held?: true;
  // The vendor ids of the other parties the source names (recipients, the DM peer, mentioned users): routing facts in code.
  parties?: string[];
  // A message of the source's history before its account was connected (its Day 0 look back).
  day0?: true;
  // The vendor's revision of `object` (an edit), and a deletion of it: both are that message's, never a new object.
  revision?: string;
  deleted?: true;
  // Who the message is addressed to, as its connection knows it (null where it cannot say).
  addressing?: Addressing;
};
type SelectorValue = string | number | boolean | null;
export type Match = {
  connection?: string;
  resource?: string[] | "*";
  kind?: string[];
  author?: string[];
  label?: string[];
  contains?: string[];
  bot?: boolean;
  data?: Record<string, SelectorValue>;
  held?: true;
  present?: string[];
};
export type Origin = "owner" | "module" | "builtin";
// `source` names the rule everywhere (its hits are counted by it): `page:<key>`, `module:<m>:<id>`, `builtin:<x>`.
export type Rule = { id?: number; origin: Origin; match: Match; action: string; key?: string | null; name?: string | null; source: string };
// `task` is the core task's id (`number` what people read); `keys` are Intake's own filing keys on it, which it may close.
export type Marker = { conv: string; task: string; number: number; key: string | null; author: string | null; open: boolean; keys: string[] };
// `missed`: a rule matched but could not route to its teammate (why), so the item went to judgment instead.
export type Settled = { action: "drop" | "leave" | "route" | "close" | "judge"; target?: string; task?: string; keys?: string[]; closedTask?: number; rule?: string; why: string; source?: string; labels?: string[]; missed?: { target: string; reason: string } };
// `refuse(agent, connection)`: why that teammate can't take an item from the connection now (removed, disabled, no read
// access), or undefined when it can.
export type Ctx = { rules: Rule[]; marker: (conv: string) => Marker | undefined; refuse: (agent: string, connection: string) => string | undefined; sources: SourceDecl[] };
// How a source module names its items (`intake.sources` contributions): a source with none gets its connection name and channels.
export type SourceDecl = { connection: string; prefix: string; label: string; channels?: boolean };

// ---- The legacy event selector, copied (kernel/sdk/src/selector.ts; phase 4 ports the same matcher into core) ----

export type Selector = { connection: string; resource: string[] | "*"; kind?: string[]; author?: string[]; label?: string[]; contains?: string[]; bot?: boolean; data?: Record<string, SelectorValue> };
const lower = (s: string) => s.toLowerCase();
export function matches(s: Selector, e: Pick<Ev, "connection" | "resource" | "kind" | "author" | "labels" | "text" | "bot" | "data">): boolean {
  if (s.connection !== "*" && s.connection !== e.connection) return false;
  if (s.resource !== "*" && !s.resource.some((r) => lower(r) === lower(e.resource))) return false;
  if (s.kind && !s.kind.includes(e.kind)) return false;
  if (s.author && !s.author.includes(e.author ?? "")) return false;
  const labels = s.label;
  if (labels && !(e.labels ?? []).some((l) => labels.includes(l))) return false;
  if (s.contains?.length) {
    const text = lower(e.text ?? "");
    if (!s.contains.some((c) => text.includes(lower(c)))) return false;
  }
  if (s.bot !== undefined && (e.bot === true) !== s.bot) return false;
  if (s.data) {
    const d = e.data ?? {};
    for (const [k, v] of Object.entries(s.data)) if (!Object.hasOwn(d, k) || d[k] !== v) return false;
  }
  return true;
}

const LABEL = "aiden";
const lastPart = (id: string) => id.slice(id.lastIndexOf(":") + 1);
/** The ts of the Slack message an event id names: the id is `[<team>:]<channel>:<ts>`, then an edit's `:edit:<ts>` or a reaction's `:<kind>:<at>`. */
const slackTs = (id: string) => /[CGD][A-Z0-9]+:(\d{1,12}\.\d{1,8})/.exec(id)?.[1] ?? lastPart(id);
/** A marker as the task store accepts it. */
export const safe = (s: string) => s.replace(/[^\w.:/@#-]/g, "-").slice(0, 200);
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);
const sourceOf = (ctx: Pick<Ctx, "sources">, connection: string) => {
  const s = ctx.sources.find((x) => x.connection === connection);
  return s ? { prefix: s.prefix, type: s.label, channels: s.channels !== false } : { prefix: connection, type: connection, channels: true };
};

/** The Slack message a reaction is on: its id is `[<team>:]<channel>:<ts>:<kind>:<at>`. */
const reactedTs = (ev: Ev) => slackTs(ev.id);
/** The thread marker of the message a Slack reaction is on. */
export const pinnedThread = (ev: Ev) => safe(`slack:${ev.resource}:${reactedTs(ev)}`);

/**
 * The conversation an item belongs to, as task markers name it: `gmail:<thread>`, `slack:<channel>:<thread or ts>`,
 * `telegram:<chat>:<thread or message>`; a new source gets `<prefix>:<resource>:<thread or object>`. The owner's task emoji
 * names the pinned message's own marker.
 */
export function conv(ev: Ev, ctx: Pick<Ctx, "sources">): string {
  if (ev.connection === "google_workspace") return safe(`gmail:${ev.thread ?? (ev.object ? lastPart(ev.object) : lastPart(ev.id))}`);
  if (ev.connection === "slack" && ev.kind.startsWith("reaction_")) return safe(`slack:pin:${ev.resource}:${reactedTs(ev)}`);
  const thread = ev.thread ?? str(ev.data?.thread) ?? (ev.connection === "slack" ? slackTs(ev.object ?? ev.id) : ev.object ? lastPart(ev.object) : lastPart(ev.id));
  return safe(`${sourceOf(ctx, ev.connection).prefix}:${ev.resource.replace(/@/g, "_")}:${thread}`);
}

/**
 * What one alert a conversation an hour is counted over: the conversation, except a message of a chat source that names no
 * thread, whose follow-ups are each their own conversation to the routing rules: that one counts over its chat or DM.
 */
export function alertScope(ev: Ev, ctx: Pick<Ctx, "sources">): string {
  const threaded = ev.thread ?? str(ev.data?.thread);
  return !threaded && sourceOf(ctx, ev.connection).channels ? safe(`chat:${ev.connection}:${ev.resource}`) : conv(ev, ctx);
}

/** The narrow keys of an item: its sender (a task marker's key; an owner rule's), and its channel when the source has channels. */
export function keysOf(ev: Ev, ctx: Pick<Ctx, "sources">): { key: string; match: Match; name?: string }[] {
  const out: { key: string; match: Match; name?: string }[] = [];
  const rn = str(ev.data?.resource_name);
  if (ev.author) out.push({ key: `${ev.connection}|author|${ev.author}`, match: { connection: ev.connection, author: [ev.author] }, ...(ev.author_name ? { name: ev.author_name } : {}) });
  if (sourceOf(ctx, ev.connection).channels) out.push({ key: `${ev.connection}|resource|${ev.resource}`, match: { connection: ev.connection, resource: [ev.resource] }, ...(rn ? { name: rn } : {}) });
  return out;
}

export function matchOf(key: string): Match {
  const [connection = "", field, ...rest] = key.split("|");
  const v = rest.join("|");
  return field === "author" ? { connection, author: [v] } : { connection, resource: [v] };
}

/** Low-value items (Cc only, a muted chat, a categorised mail, a group message not to the owner). */
export function lowValue(ev: Ev): boolean {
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

export const BUILTIN: Rule[] = [
  { source: "builtin:automated", origin: "builtin", match: { present: ["automated"] }, action: "drop" },
  { source: "builtin:bot", origin: "builtin", match: { bot: true }, action: "drop" },
];

/** The owner wrote it: the event says so, or the source does in data (Gmail's sent mail), or a chat's `outgoing` label. */
export const fromOwner = (ev: Ev) => ev.from_owner === true || ev.data?.from_owner === true || (ev.labels ?? []).includes("outgoing");

function act(r: Rule, ev: Ev, ctx: Ctx, c: string): Settled | undefined {
  const why = `${r.origin} rule`;
  if (r.action === "drop" || r.action === "leave") return { action: r.action, rule: r.source, why };
  // A note rule's item, in a conversation whose task is open, is judged with that task named (its note is the agent's words).
  if (r.action === "note") return ctx.marker(c)?.open ? { action: "judge", rule: r.source, why: `${why} (its conversation's task is open)` } : { action: "leave", rule: r.source, why: `${why} (no open task to note on)` };
  if (r.action === "route:owner") return { action: "route", target: "owner", rule: r.source, why, source: c };
  if (r.action.startsWith("route:")) {
    const agent = r.action.slice(6);
    const reason = ctx.refuse(agent, ev.connection);
    // Checked again at match time: a target removed, disabled or without access since the rule was accepted sends the
    // item to judgment, with the rule, the target and the reason recorded.
    return reason ? { action: "judge", rule: r.source, why: `${why} routes to ${agent}, but ${reason}.`, missed: { target: agent, reason } } : { action: "route", target: agent, rule: r.source, why, source: c };
  }
  return undefined;
}

export function settle(ev: Ev, ctx: Ctx): Settled {
  if (ev.connection === "intake") return { action: "leave", why: "Intake's own events" };
  const s = decide(ev, ctx);
  // A conversation whose task was closed gets no second task from code: reopening it, or a new task, is a judgment.
  const m = s.action === "route" ? ctx.marker(conv(ev, ctx)) : undefined;
  if (m?.open === false) return { action: "judge", why: `${s.why} Its earlier task is closed.`, closedTask: m.number };
  // One task per conversation: a rule hit in a conversation whose task is open (the owner may have handed it on) is judged
  // with that task named, as any message there is.
  if (m?.open) return { action: "judge", ...(s.rule ? { rule: s.rule } : {}), why: `${s.why} Its task is open.` };
  return s;
}

function decide(ev: Ev, ctx: Ctx): Settled {
  const c = conv(ev, ctx);
  if (ev.held) return { action: "leave", why: "a summoned teammate handles it" };
  const byOrigin = (o: Origin) => ctx.rules.filter((r) => r.origin === o);
  for (const r of byOrigin("owner")) {
    if (!hit(r.match, ev)) continue;
    const s = act(r, ev, ctx, c);
    if (s) return s;
  }
  if (ev.connection === "google_workspace" && ev.kind === "label_change") {
    const thread = c.slice("gmail:".length);
    const m = ctx.marker(c);
    if (list(ev.data?.added).some((l) => l.toLowerCase() === LABEL)) {
      if (m?.open) return { action: "leave", task: m.task, keys: m.keys, why: "Labelled `Aiden` in Gmail; its task is already open." };
      return { action: "route", target: "owner", why: "Labelled `Aiden` in Gmail.", source: `gmail:label:${thread}`, labels: ["todo", "email"] };
    }
    if (list(ev.data?.removed).some((l) => l.toLowerCase() === LABEL)) {
      if (m?.open) return { action: "close", task: m.task, keys: m.keys, why: "Label removed in Gmail." };
      return { action: "close", source: `gmail:label:${thread}`, why: "Label removed in Gmail before its task was filed." };
    }
    return { action: "drop", why: "a label change" };
  }
  if (ev.connection === "slack" && ev.kind === "reaction_added") {
    const thread = ctx.marker(pinnedThread(ev));
    if (thread?.open) return { action: "leave", why: "Pinned in Slack; its task is already open." };
    return { action: "route", target: "owner", why: "Reacted with your task emoji in Slack.", source: c, labels: ["todo"] };
  }
  const m = ctx.marker(c);
  if (ev.connection === "slack" && ev.kind === "reaction_removed") return m?.open ? { action: "judge", why: "Reaction removed in Slack." } : { action: "drop", why: "a reaction removed" };
  if (m?.open) return { action: "judge", why: "In a conversation with an open task." };
  if (ev.data?.other_bot === true) return { action: "leave", why: "a message addressed to another bot" };
  for (const o of ["module", "builtin"] as const) {
    for (const r of byOrigin(o)) {
      if (!hit(r.match, ev)) continue;
      const s = act(r, ev, ctx, c);
      if (s) return s;
    }
  }
  // A conversation whose task is closed: the new message is judged, with that task named (it may reopen it).
  return m && !m.open ? { action: "judge", why: "needs judgment; its conversation's task is closed", closedTask: m.number } : { action: "judge", why: "needs judgment" };
}

/**
 * The title and body of a task code decided to file: who, where and why, with the link. Never the message's words: a
 * password or reset link in it would land in the task; the agent adds a one-line summary in its own words.
 */
export function taskText(ev: Ev, s: Settled, ctx: Pick<Ctx, "sources">): { title: string; body: string } {
  const src = sourceOf(ctx, ev.connection);
  const who = ev.author_name ?? ev.author ?? "someone";
  const pinned = ev.kind.startsWith("reaction_");
  const title = `${src.type}${pinned ? " you pinned" : ` from ${who}`}`.slice(0, 200);
  const by = s.rule ? `Intake's ${s.why} (${s.rule})` : `Intake: ${s.why}`;
  const lines = ["## Source", "", `Type: ${src.type}${pinned ? " (pinned)" : ""}`, `From: ${who}`, ...(ev.at ? [`Sent: ${ev.at}`] : []), ...(ev.url ? [`Link: ${ev.url}`] : []), "", "## Routed by", "", by];
  return { title, body: lines.join("\n") };
}

// A label change is its own item (every change on one thread shares the thread's object); anything else is its object.
// Each revision of an object is settled once (C2): an edit is news on its message, a deletion retires it; an event that names
// no object (a pin) is its own.
export const objectOf = (ev: Ev) => `${ev.connection}:${ev.kind === "label_change" ? ev.id : (ev.object ?? ev.id)}${ev.revision ? `:rev:${ev.revision}` : ""}${ev.deleted ? ":deleted" : ""}`;
/** An item's id: its event's, with its revision (a vendor's edit keeps the message's id). */
export const itemId = (ev: Ev) => `${ev.connection}:${ev.id}${ev.revision ? `:rev:${ev.revision}` : ""}`;

/**
 * A message's own time when its source carries it: a Slack event id ends in the message's `ts`, Outlook carries
 * `data.sent_at`; other sources fall back to the logged time.
 */
export function messageAt(ev: Ev): number {
  if (ev.connection === "slack") {
    // An edit is news at its revision's time; the original ts stays the conversation's identity (`slackTs`).
    const ts = /:edit:(\d{1,12}\.\d{1,8})/.exec(ev.id)?.[1] ?? slackTs(ev.id);
    if (/^\d{10}(\.\d{1,8})?$/.test(ts)) return Math.round(Number(ts) * 1000);
  }
  const sent = typeof ev.data?.sent_at === "string" ? Date.parse(ev.data.sent_at) : NaN;
  if (Number.isFinite(sent)) return sent;
  return ev.at ? Date.parse(ev.at) : NaN;
}

// The earlier messages an item is judged with: a few, each clipped, and a DM's or group's lines only from a short window before it.
const EARLIER_MAX = 2;
const EARLIER_CHARS = 300;
const EARLIER_WINDOW_MS = 12 * 3_600_000;
export type Earlier = { from: string; owner?: true; at: string; text: string };
const threadOf = (ev: Ev) => ev.thread ?? str(ev.data?.thread);

/**
 * Where an item's earlier messages come from: its thread, or for an unthreaded line in a direct or group chat, the chat's own
 * unthreaded lines from the window before it. A channel's top-level line has none: its neighbours are other conversations.
 * The owner's own message has none: it is judged on the owner's words (the eval measured earlier lines costing the owner's
 * promises and asks), and a run with the owner's authority reads nobody else's.
 */
export function earlierScope(ev: Ev, ctx: Pick<Ctx, "sources">): { conv: string } | { chat: string; since: number } | undefined {
  if (ev.kind !== "message" || ev.deleted || fromOwner(ev)) return undefined;
  if (threadOf(ev)) return { conv: conv(ev, ctx) };
  const at = messageAt(ev);
  const chat = ev.addressing?.conversation === "direct" || ev.addressing?.conversation === "group";
  return chat && Number.isFinite(at) ? { chat: `${ev.connection}|${ev.resource}`, since: at - EARLIER_WINDOW_MS } : undefined;
}

/** A message's identity across its revisions: its `object`, or the id its revisions keep. */
export const messageKey = (e: Ev) => `${e.connection}:${e.object ?? e.id}`;

/**
 * The last `EARLIER_MAX` messages of an item's scope strictly before it, oldest first, out of what Intake has seen (`seen`, in the
 * order it logged them, its deleted messages already left out). Each reads as it stands now: its first row (who, where, when)
 * with the text of its last logged revision (a Slack edit keeps its message's time, so only the log order says which is newest).
 */
export function earlierOf(ev: Ev, ctx: Pick<Ctx, "sources">, seen: readonly Ev[]): Earlier[] {
  const scope = earlierScope(ev, ctx);
  if (!scope) return [];
  const at = messageAt(ev);
  const rows = new Map<string, Ev[]>();
  for (const e of seen) if (e.kind === "message" && !e.deleted && messageKey(e) !== messageKey(ev)) rows.set(messageKey(e), [...(rows.get(messageKey(e)) ?? []), e]);
  const current = [...rows.values()].flatMap((l) => {
    const first = l.find((e) => !e.revision) ?? [...l].sort((a, b) => messageAt(a) - messageAt(b))[0];
    const text = l.at(-1)?.text ?? first?.text;
    return first && text ? [{ ...first, text }] : [];
  });
  const inScope = (e: Ev) => ("conv" in scope ? conv(e, ctx) === scope.conv : `${e.connection}|${e.resource}` === scope.chat && !threadOf(e) && messageAt(e) >= scope.since);
  return current
    .filter((e) => e.text?.trim() && messageAt(e) < at && inScope(e))
    .sort((a, b) => messageAt(a) - messageAt(b))
    .slice(-EARLIER_MAX)
    .map((e) => {
      const text = (e.text ?? "").trim();
      return { from: e.author_name ?? e.author ?? "unknown", ...(fromOwner(e) ? { owner: true as const } : {}), at: new Date(messageAt(e)).toISOString(), text: text.length > EARLIER_CHARS ? `${text.slice(0, EARLIER_CHARS)}…` : text };
    });
}

/**
 * Why a `needs-response` task for the owner is refused for this item, or undefined when one may be filed: a message in a
 * channel or group conversation of `GROUP_GATE` or more members (a channel of unknown size counts as wide), that neither names the owner, nor answers the owner's
 * own message, nor sits in a thread the owner started or wrote in, is nobody's ask of the owner. Only facts its connection
 * stated count: an unknown (null) fact never refuses. The owner's own messages are never refused here.
 */
export function unaddressed(ev: Ev): string | undefined {
  const a = ev.addressing;
  if (!a || fromOwner(ev)) return undefined;
  const wide = a.conversation_size !== null ? (a.conversation === "channel" || a.conversation === "group") && a.conversation_size >= GROUP_GATE : a.conversation === "channel";
  if (!wide || a.mentions_owner !== false || a.reply_to_owner !== false || a.owner_in_thread !== false) return undefined;
  const where = a.conversation === "channel" ? `a channel${a.conversation_size === null ? "" : ` of ${String(a.conversation_size)}`}` : `a group of ${String(a.conversation_size)}`;
  return `not an ask of the owner: a message in ${where} that neither mentions the owner, nor answers the owner's message, nor sits in a thread the owner is in. Decide nothing, a note on its open task, waiting, or an alert`;
}
