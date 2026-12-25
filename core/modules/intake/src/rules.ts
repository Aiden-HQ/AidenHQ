import { GROUP_GATE, isMap, str, type Addressing } from "@aidenhq/core-sdk";

export { GROUP_GATE };
// How Intake settles one item in code, in this order:
//   0. Intake's own events are left alone.
//   1. Owner rules.
//   2. Signals: a label a source reports added routes to the owner and removed closes its task; the owner's task emoji on a
//      message (a reaction) routes to the owner; an item in a conversation with an open task is judged with that task named
//      (it may answer it, add to it, or be an ask of its own).
//   3. Module rules (other modules' `intake.rules` contributions), 
//   4. Builtin rules: automated mail and bots are dropped. A Slack message naming another bot and not the owner
//      (`data.other_bot`) is that bot's ask: left after the owner's rules and an open task's note.
//   5. Everything else is judged by the agent.
// What a source tells Intake, whatever the vendor: a message is `kind: message` with its `thread` where the vendor has one and
// `data.sent_at`; a label the source was asked to track crossing in or out of a thread is `label_added` / `label_removed` (`data.label`,
// the thread in `thread`); the owner's task emoji on a message is `reaction_added` / `reaction_removed` (`data.emoji`, the message in
// `thread`); any other emoji the owner puts on a message is `reaction` (the message's conversation in `thread`). Which labels and emoji count is the source's (its consumers' contributions): every one that arrives was asked for.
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

// A file a source could not attach to its item, named with why.
export type OmittedFile = { name: string; why: string };
const FILE_KEY = /^[\w:.-]{1,200}$/;
// The most staged files a task's create_task effect attaches.
const FILES_MAX = 10;

/**
 * The files a source staged for one item (`data.files`: `{ key, name }`) and the ones it could not (`{ name, why }`).
 * Staged keys beyond the task's limit are reported as omitted.
 */
export function eventFiles(ev: Ev): { files: string[]; omitted: OmittedFile[] } {
  const raw = Array.isArray(ev.data?.files) ? ev.data.files : [];
  const files: string[] = [];
  const omitted: OmittedFile[] = [];
  for (const f of raw) {
    if (!isMap(f)) continue;
    const name = typeof f.name === "string" && f.name.trim() ? f.name.trim().slice(0, 200) : "file";
    const key = typeof f.key === "string" ? f.key : undefined;
    if (key && FILE_KEY.test(key) && !key.startsWith("check-input:")) {
      if (files.length < FILES_MAX) files.push(key);
      else omitted.push({ name, why: "a task holds at most 10 files" });
    } else {
      const why = typeof f.why === "string" && f.why.trim() ? f.why.trim().slice(0, 500) : "not downloaded";
      omitted.push({ name, why });
    }
  }
  return { files, omitted };
}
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
export type Ctx = { rules: Rule[]; marker: (conv: string) => Marker | undefined; refuse: (agent: string, connection: string) => string | undefined; sources: SourceDecl[]; labels: string[] };
// How a source module names its items (`intake.sources` contributions): a source with none gets its connection name and channels.
// `conv`: the conversation key after the prefix, `{resource}:{thread}` unless it names the thread alone (a mailbox's thread ids are the
// vendor's own, so the account is not part of them). `kind`: the event kinds the source names (default: every kind). `clear`: the call
// that takes what asked for the agents off a conversation whose task closed (`{thread}` and `{account}` filled in).
export type SourceDecl = { connection: string; prefix: string; label: string; channels?: boolean; conv?: string; kind?: string[]; clear?: { tool: string; args: Record<string, unknown> } };

// ---- The event selector, a copy of core's matcher ----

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

const lastPart = (id: string) => id.slice(id.lastIndexOf(":") + 1);
/** A marker as the task store accepts it. */
export const safe = (s: string) => s.replace(/[^\w.:/@#-]/g, "-").slice(0, 200);
/** The source declaration that names an event: an exact match on the connection and kind, else an unqualified one for the connection. */
export const sourceOf = (ctx: Pick<Ctx, "sources">, connection: string, kind?: string) => {
  const forConnection = ctx.sources.filter((x) => x.connection === connection);
  const s = (kind === undefined ? undefined : forConnection.find((x) => x.kind?.includes(kind))) ?? forConnection.find((x) => !x.kind) ?? (kind === undefined ? forConnection[0] : undefined);
  return s ? { prefix: s.prefix, type: s.label, channels: s.channels !== false, conv: s.conv } : { prefix: connection, type: connection, channels: true, conv: undefined };
};
const isReaction = (ev: Pick<Ev, "kind">) => ev.kind.startsWith("reaction_");
const isLabel = (ev: Pick<Ev, "kind">) => ev.kind.startsWith("label_");

/** The thread an item is in: the one its source names, else the item's own object (a message with no thread is its own conversation). */
const threadOf = (ev: Ev): string => ev.thread ?? str(ev.data?.thread) ?? lastPart(ev.object ?? ev.id);

/** The conversation `ev` names `thread` in, as task markers write it (a source's `conv` template says whether the resource is part of it). */
function convIn(ev: Ev, ctx: Pick<Ctx, "sources">, thread: string, pin = false): string {
  const src = sourceOf(ctx, ev.connection, ev.kind);
  const resource = ev.resource.replace(/@/g, "_");
  const tail = src.conv ? src.conv.replace("{resource}", resource).replace("{thread}", thread) : `${resource}:${thread}`;
  return safe(`${src.prefix}:${pin ? "pin:" : ""}${tail}`);
}

/**
 * The conversation an item belongs to, as task markers name it: `<prefix>:<resource>:<thread or object>` (`gmail:<thread>` for a source whose
 * `conv` leaves the resource out). A reaction names the message it is on (its `thread`): the pinned message's own conversation is
 * `pinnedThread`, the pin's `<prefix>:pin:…`.
 */
export const conv = (ev: Ev, ctx: Pick<Ctx, "sources">): string => convIn(ev, ctx, threadOf(ev), isReaction(ev));
/** The conversation of the message a reaction is on. */
export const pinnedThread = (ev: Ev, ctx: Pick<Ctx, "sources">): string => convIn(ev, ctx, threadOf(ev));

/**
 * What one alert a conversation an hour is counted over: the conversation, except a message of a chat source that names no
 * thread, whose follow-ups are each their own conversation to the routing rules: that one counts over its chat or DM.
 */
export function alertScope(ev: Ev, ctx: Pick<Ctx, "sources">): string {
  const threaded = !isReaction(ev) && (ev.thread ?? str(ev.data?.thread));
  return !threaded && sourceOf(ctx, ev.connection, ev.kind).channels ? safe(`chat:${ev.connection}:${ev.resource}`) : conv(ev, ctx);
}

/** The narrow keys of an item: its sender (a task marker's key; an owner rule's), and its channel when the source has channels. */
export function keysOf(ev: Ev, ctx: Pick<Ctx, "sources">): { key: string; match: Match; name?: string }[] {
  const out: { key: string; match: Match; name?: string }[] = [];
  const rn = str(ev.data?.resource_name);
  if (ev.author) out.push({ key: `${ev.connection}|author|${ev.author}`, match: { connection: ev.connection, kind: [ev.kind], author: [ev.author] }, ...(ev.author_name ? { name: ev.author_name } : {}) });
  if (sourceOf(ctx, ev.connection, ev.kind).channels) out.push({ key: `${ev.connection}|resource|${ev.resource}`, match: { connection: ev.connection, kind: [ev.kind], resource: [ev.resource] }, ...(rn ? { name: rn } : {}) });
  return out;
}

/** An owner sender/channel rule's match: a learned rule names its kinds; an unscoped one leaves them out. */
export function matchOf(key: string, kind?: string | string[]): Match {
  const [connection = "", field, ...rest] = key.split("|");
  const v = rest.join("|");
  const kinds = typeof kind === "string" ? [kind] : kind?.length ? [...kind] : undefined;
  return field === "author" ? { connection, ...(kinds ? { kind: kinds } : {}), author: [v] } : { connection, ...(kinds ? { kind: kinds } : {}), resource: [v] };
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

/**
 * An owner sender/channel rule that names a kind matches only it. One that names none targets the source's declared kinds,
 * and never a kind a module leaves: a mail rule cannot act on a Drive file or a calendar reply, while a sender rule for a
 * source with no declared kinds (a chat, an issue tracker) still applies to its items.
 */
function ownerHit(r: Rule, ev: Ev, ctx: Pick<Ctx, "sources">, left: boolean): boolean {
  if (!hit(r.match, ev)) return false;
  if (r.match.kind !== undefined) return true;
  if (left) return false;
  const decls = ctx.sources.filter((s) => s.connection === ev.connection);
  return !decls.length || decls.some((s) => !s.kind || s.kind.includes(ev.kind));
}

type KindScope = { all: boolean; kinds: Set<string>; left: Set<string> };

/** Whether a module leave rule leaves every event of the kinds it names on this connection (no event-narrowing selectors). */
function unconditionalLeave(m: Match, connection: string): boolean {
  if (m.connection && m.connection !== "*" && m.connection !== connection) return false;
  if (m.resource !== undefined && m.resource !== "*") return false;
  if (m.author !== undefined || m.label !== undefined) return false;
  if (m.contains?.length || m.bot !== undefined || m.held) return false;
  if (m.data && Object.keys(m.data).length) return false;
  if (m.present?.length) return false;
  return true;
}

function leaveScope(connection: string, ctx: Pick<Ctx, "rules">): { all: boolean; kinds: Set<string> } {
  const kinds = new Set<string>();
  let all = false;
  for (const r of ctx.rules) {
    if (r.origin !== "module" || r.action !== "leave") continue;
    if (!unconditionalLeave(r.match, connection)) continue;
    if (!r.match.kind) all = true;
    else for (const k of r.match.kind) kinds.add(k);
  }
  return { all, kinds };
}

function ownerScope(match: Match, connection: string, ctx: Pick<Ctx, "sources" | "rules">): KindScope {
  const left = leaveScope(connection, ctx);
  if (match.kind) return { all: false, kinds: new Set(match.kind), left: new Set() };
  // A leave-all rule puts every event out of an unscoped rule's reach; the scope still spans the key's kinds so a newer
  // owner rule replaces the older ones instead of leaving them to win by order.
  if (left.all) return { all: true, kinds: new Set(), left: left.kinds };
  const decls = ctx.sources.filter((s) => s.connection === connection);
  if (!decls.length || decls.some((s) => !s.kind)) return { all: true, kinds: new Set(), left: left.kinds };
  const kinds = new Set<string>();
  for (const d of decls) for (const k of d.kind ?? []) if (!left.kinds.has(k)) kinds.add(k);
  return { all: false, kinds, left: left.kinds };
}

const inScope = (s: KindScope, k: string) => (s.all ? !s.left.has(k) : s.kinds.has(k));

type OwnerRemainder = { match: Match; narrowed: boolean } | null;

/**
 * The non-overlapping part of an existing owner rule after a newer rule for the same key is written: the existing match
 * (unchanged), a narrowed match for the kinds the newer rule does not cover, or null when the newer rule replaces it whole.
 */
export function ownerRemainder(existing: Match, next: Match, connection: string, ctx: Pick<Ctx, "sources" | "rules">): OwnerRemainder {
  const a = ownerScope(existing, connection, ctx);
  const b = ownerScope(next, connection, ctx);
  if (!existing.kind) return unscopedRemainder(existing, a, b);
  const keep = existing.kind.filter((k) => !inScope(b, k));
  if (keep.length === existing.kind.length) return { match: existing, narrowed: false };
  return keep.length ? { match: { ...existing, kind: keep }, narrowed: true } : null;
}

function unscopedRemainder(existing: Match, a: KindScope, b: KindScope): OwnerRemainder {
  if (a.all) return b.all ? null : { match: existing, narrowed: false };
  const keep = [...a.kinds].filter((k) => !inScope(b, k));
  if (keep.length === a.kinds.size) return { match: existing, narrowed: false };
  return keep.length ? { match: { ...existing, kind: keep }, narrowed: true } : null;
}

/**
 * The kinds a rule learned from `eventKind` covers: the matched source declaration's kinds (excluding kinds a module
 * leaves, unless that is the event's own kind), or none for a source that declares no kinds.
 */
export function learnedKinds(connection: string, eventKind: string, ctx: Pick<Ctx, "sources" | "rules">): string[] | undefined {
  const forConnection = ctx.sources.filter((s) => s.connection === connection);
  const source = forConnection.find((s) => s.kind?.includes(eventKind)) ?? forConnection.find((s) => !s.kind);
  if (!source) return [eventKind];
  if (!source.kind) return undefined;
  const left = leaveScope(connection, ctx);
  if (left.all) return [eventKind];
  return source.kind.filter((k) => k === eventKind || !left.kinds.has(k));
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
  // The owner's emoji on a message may answer it: news only for the open task of that conversation, under no rule.
  if (ev.kind === "reaction") return ctx.marker(c)?.open ? { action: "judge", why: "The owner reacted in a conversation with an open task." } : { action: "drop", why: "a reaction where no task is open" };
  const byOrigin = (o: Origin) => ctx.rules.filter((r) => r.origin === o);
  const left = byOrigin("module").some((r) => r.action === "leave" && hit(r.match, ev));
  for (const r of ownerOrder(byOrigin("owner"))) {
    if (!ownerHit(r, ev, ctx, left)) continue;
    const s = act(r, ev, ctx, c);
    if (s) return s;
  }
  if (isLabel(ev) || isReaction(ev)) {
    const src = sourceOf(ctx, ev.connection, ev.kind);
    const label = str(ev.data?.label);
    if (isLabel(ev)) {
      // A label another consumer asked a source to report is that consumer's.
      if (!ctx.labels.some((l) => l === label?.toLowerCase())) return { action: "drop", why: "a label Intake does not act on" };
      const m = ctx.marker(c);
      // The label route's key is the conversation's, with `label:` after the prefix (`gmail:label:<thread>`).
      const source = `${src.prefix}:label:${c.slice(src.prefix.length + 1)}`;
      if (ev.kind === "label_added") {
        if (m?.open) return { action: "leave", task: m.task, keys: m.keys, why: `Labelled \`${label ?? "?"}\` in ${src.type}; its task is already open.` };
        return { action: "route", target: "owner", why: `Labelled \`${label ?? "?"}\` in ${src.type}.`, source, labels: ["todo", src.type.toLowerCase()] };
      }
      if (m?.open) return { action: "close", task: m.task, keys: m.keys, why: `Label removed in ${src.type}.` };
      return { action: "close", source, why: `Label removed in ${src.type} before its task was filed.` };
    }
    const open = ctx.marker(pinnedThread(ev, ctx))?.open;
    if (ev.kind === "reaction_added") return open ? { action: "leave", why: `Pinned in ${src.type}; its task is already open.` } : { action: "route", target: "owner", why: `Reacted with your task emoji in ${src.type}.`, source: c, labels: ["todo"] };
    return ctx.marker(c)?.open ? { action: "judge", why: `Reaction removed in ${src.type}.` } : { action: "drop", why: "a reaction removed" };
  }
  const m = ctx.marker(c);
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

/** Rules for one key stay together in their first-seen order; within a key, kind-scoped rules precede unscoped ones. */
function ownerOrder(rules: Rule[]): Rule[] {
  const groups: Rule[][] = [];
  const byKey = new Map<string, Rule[]>();
  for (const r of rules) {
    if (!r.key) {
      groups.push([r]);
      continue;
    }
    let g = byKey.get(r.key);
    if (!g) {
      g = [];
      byKey.set(r.key, g);
      groups.push(g);
    }
    g.push(r);
  }
  return groups.flatMap((g) => [...g.filter((r) => r.match.kind !== undefined), ...g.filter((r) => r.match.kind === undefined)]);
}

/**
 * The title and body of a task code decided to file: who, where and why, with the link. Never the message's words: a
 * password or reset link in it would land in the task; the agent adds a one-line summary in its own words.
 */
export function taskText(ev: Ev, s: Settled, ctx: Pick<Ctx, "sources">): { title: string; body: string } {
  const src = sourceOf(ctx, ev.connection, ev.kind);
  const who = ev.author_name ?? ev.author ?? "someone";
  const pinned = isReaction(ev);
  const title = `${src.type}${pinned ? " you pinned" : ` from ${who}`}`.slice(0, 200);
  const by = s.rule ? `Intake's ${s.why} (${s.rule})` : `Intake: ${s.why}`;
  const lines = ["## Source", "", `Type: ${src.type}${pinned ? " (pinned)" : ""}`, `From: ${who}`, ...(ev.at ? [`Sent: ${ev.at}`] : []), ...(ev.url ? [`Link: ${ev.url}`] : []), "", "## Routed by", "", by];
  return { title, body: lines.join("\n") };
}

// Each revision of an object is settled once (C2): an edit is news on its message, a deletion retires it, both named by the
// object. Any other event is its own occurrence, by its id: a label crossing, a pin, a new comment on a page, a reassigned issue.
export const objectOf = (ev: Ev) => `${ev.connection}:${ev.revision || ev.deleted ? (ev.object ?? ev.id) : ev.id}${ev.revision ? `:rev:${ev.revision}` : ""}${ev.deleted ? ":deleted" : ""}`;
/** An item's id: its event's, with its revision (a vendor's edit keeps the message's id). */
export const itemId = (ev: Ev) => `${ev.connection}:${ev.id}${ev.revision ? `:rev:${ev.revision}` : ""}`;

/** A message's own time: the source's `data.sent_at`, else the logged time. */
export function messageAt(ev: Ev): number {
  const sent = typeof ev.data?.sent_at === "string" ? Date.parse(ev.data.sent_at) : NaN;
  if (Number.isFinite(sent)) return sent;
  return ev.at ? Date.parse(ev.at) : NaN;
}

// The earlier messages an item is judged with: a few, each clipped, and a DM's or group's lines only from a short window before it.
const EARLIER_MAX = 2;
const EARLIER_CHARS = 300;
const EARLIER_WINDOW_MS = 12 * 3_600_000;
export type Earlier = { from: string; owner?: true; at: string; text: string };
const namedThread = (ev: Ev) => ev.thread ?? str(ev.data?.thread);

/**
 * Where an item's earlier messages come from: its thread, or for an unthreaded line in a direct or group chat, the chat's own
 * unthreaded lines from the window before it. A channel's top-level line has none: its neighbours are other conversations.
 * The owner's own message has none: it is judged on the owner's words (the eval measured earlier lines costing the owner's
 * promises and asks), and a run with the owner's authority reads nobody else's.
 */
export function earlierScope(ev: Ev, ctx: Pick<Ctx, "sources">): { conv: string } | { chat: string; since: number } | undefined {
  if (ev.kind !== "message" || ev.deleted || fromOwner(ev)) return undefined;
  if (namedThread(ev)) return { conv: conv(ev, ctx) };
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
  const inScope = (e: Ev) => ("conv" in scope ? conv(e, ctx) === scope.conv : `${e.connection}|${e.resource}` === scope.chat && !namedThread(e) && messageAt(e) >= scope.since);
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
