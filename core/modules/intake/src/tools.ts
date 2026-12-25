// The `intake` connection's tools: the agent's reads and outcomes, and the owner's ignore list: intake_rule_add
// and intake_rule_undo, from Intake's page or an owner-authority run (Aiden asked by the owner); any other attempt is refused.
import type { HostApi } from "@aidenhq/core-sdk";
import { alertScope, earlierOf, earlierScope, eventFiles, fromOwner, matchOf, messageAt, messageKey, unaddressed, type Ev } from "./rules.ts";
import { asEv, base, sourceDecls, teammateGap, find, isOpen, markers, replaceOwnerRules, storedRules, type Found, type Row } from "./store.ts";
import { ownerTasks } from "@aidenhq/core-sdk/official";
import { alert, chatTask, DECIDED, evidenceOf, filingMarkers, findingMarkers, itemKey, obKey, owe, relatedTask, type Op } from "./subscriber.ts";
import { isMap, Refused } from "@aidenhq/core-sdk";

type Query = HostApi["db"]["query"];
export const OUTCOMES = ["nothing", "owner", "agent", "alert", "note", "waiting", "closed"] as const;
type Outcome = (typeof OUTCOMES)[number];
// What a filed task is, stored as its label: an ask of the owner, or the owner's own promise. An owner task's kind is a fact
// of the item (whose message it is), set in code; an agent's task may name one.
export const KINDS = ["needs-response", "todo"] as const;
type Kind = (typeof KINDS)[number];
export const BATCH_ITEMS = 20;
// Under the ~8k a tool reply keeps to, with room for the up to two `earlier` messages an item now carries.
const PAGE_CHARS = 7_000;
const ALERT_TEXT_MAX = 1_000;
const KEY = /^[\w.-]+\|(author|resource)\|.{1,200}$/;
const ACTION = /^(drop|route:owner|route:[a-z0-9][a-z0-9_-]{0,40})$/;

const args = (v: unknown): Record<string, unknown> => (isMap(v) ? v : {});
const ms = (v: unknown): number => (v instanceof Date ? v.getTime() : Date.parse(String(v)));
// A refusal before anything is written: the agent reads why (any other error reads as a delivery it cannot see).
const fail = (message: string): never => {
  throw new Refused(message);
};

/** The ignore list is the owner's: Intake's page, or a run that carries the owner's own authority (the owner asked Aiden). */
const ownerOnly = (ctx: HostApi, name: string) => {
  if (ctx.call.ref && ctx.call.ref.authority !== "owner") fail(`Refused: ${name} is the owner's, from Intake's page.`);
};

/** When the owner wrote in the conversation after this item: their reply makes an ask stale (a bot's or another person's does not). */
async function answeredAfter(q: Query, c: string, self: Ev): Promise<string | undefined> {
  const at = messageAt(self);
  if (!Number.isFinite(at)) return undefined;
  const { rows } = await q("select ev from items where conv = $1", [c]);
  const later = rows
    .map((r) => asEv(r.ev))
    .filter((e): e is Ev => e !== undefined && fromOwner(e))
    .map(messageAt)
    .filter((t) => Number.isFinite(t) && t > at);
  return later.length ? new Date(Math.max(...later)).toISOString() : undefined;
}

/** The run reading items: its attempt and fence. Judgment items are read and decided only inside Intake's judgment run. */
const runOf = (ctx: HostApi): { attempt: string; fence: number; owner: boolean } => {
  const ref = ctx.call.ref ?? fail("Refused: Intake's items are read and decided in its judgment run.");
  return { attempt: String(ref.attempt), fence: Number(ref.fence), owner: ref.authority === "owner" };
};
// What a run reads: an owner-authority run only the items whose sender the kernel attested as the owner; any other run every
// claimed item (an attempt that took both classes' asks runs external, and an owner item judged there carries no owner authority).
const CLASS = "(not $2 or (i.owner and i.position is not null))";
// Open obligations one item's parties (its author too) already have: a later origin of the same promise names one with `same`.
const PARTY_LOOKUPS = 10;

async function waitingOn(host: HostApi["host"], ev: Ev): Promise<{ key: string; task: string; party: string }[]> {
  const parties = [...new Set([ev.author, ...(ev.parties ?? [])].filter((p): p is string => typeof p === "string" && p.length > 0))].slice(0, PARTY_LOOKUPS);
  const out: { key: string; task: string; party: string }[] = [];
  for (const party of parties) {
    for (const t of await find(host, { counterparty: party })) {
      const f = t.filings.find((x) => x.role === "owner" && isMap(x.evidence) && isMap(x.evidence.counterparty) && x.evidence.counterparty.address === party);
      if (f && isOpen(t) && !out.some((o) => o.key === f.key)) out.push({ key: f.key, task: String(t.number), party });
    }
  }
  return out;
}

// Each open obligation's key with the party who owes it: `same` names one, and the same party.
const waitingOnKeys = async (host: HostApi["host"], ev: Ev) => new Map((await waitingOn(host, ev)).map((w) => [w.key, w.party]));

/**
 * The messages Intake has seen in the scopes of a page's items (their threads, and their chats' recent lines), in one read and in
 * the order Intake logged them: `earlierOf` picks each item's own from them. Intake's rows hold what reached it (a bot's line or
 * an ignored sender's never does); a message deleted since is left out.
 */
async function seenAround(q: Query, evs: Ev[], c: Parameters<typeof earlierScope>[1]): Promise<Ev[]> {
  const scopes = evs.map((e) => earlierScope(e, c)).filter((s) => s !== undefined);
  const convs = scopes.flatMap((s) => ("conv" in s ? [s.conv] : []));
  const chats = scopes.flatMap((s) => ("chat" in s ? [s] : []));
  if (!convs.length && !chats.length) return [];
  // A chat line is logged when it arrives, never before it was sent: the window's start bounds the read.
  const since = chats.length ? new Date(Math.min(...chats.map((s) => s.since))) : new Date();
  const { rows } = await q("select ev from items where conv = any($1) or ((ev->>'connection') || '|' || (ev->>'resource') = any($2) and at >= $3) order by seq", [convs, chats.map((s) => s.chat), since]);
  const seen = rows.map((r) => asEv(r.ev)).filter((e): e is Ev => e !== undefined);
  // A deletion is recorded under the message's own key (`objectOf`): with no revision, or as its `deleted` revision.
  const keys = [...new Set(seen.map(messageKey))];
  const gone = new Set((await q("select object from processed where action = 'deleted' and object = any($1)", [keys.flatMap((k) => [`${k}:deleted`, `${k}:rev:deleted:deleted`])])).rows.map((r) => String(r.object).replace(/(:rev:deleted)?:deleted$/, "")));
  return seen.filter((e) => !gone.has(messageKey(e)));
}

// Open Meetings action tasks for a Gmail item: the meeting is within 14 days before the email, with a small skew after it allowed.
const MEETING_LABEL = "meeting-action";
const MEETING_WINDOW_MS = 14 * 86_400_000;
const MEETING_SKEW_MS = 5 * 60_000;
const MEETING_TASKS_MAX = 10;
const gmailMessage = (ev: Ev) => ev.connection === "google_workspace" && ev.kind === "message";

type MeetingTask = { task: string; number: number; title: string; meeting_at: string };
type MeetingLookup = { tasks?: Promise<Found[]> };

/** All open Meetings `meeting-action` tasks near this Gmail message, nearest first, from one label lookup per batch. */
async function meetingTasks(host: HostApi["host"], ev: Ev, cache: MeetingLookup): Promise<MeetingTask[] | undefined> {
  if (!gmailMessage(ev)) return undefined;
  const emailAt = ev.at ? Date.parse(ev.at) : NaN;
  if (!Number.isFinite(emailAt)) return [];
  const tasks = (cache.tasks ??= find(host, { label: MEETING_LABEL }));
  const out: (MeetingTask & { distance: number })[] = [];
  for (const t of await tasks) {
    if (!isOpen(t)) continue;
    let best: { meeting_at: string; distance: number } | undefined;
    for (const f of t.filings) {
      if (f.filer !== "meetings" || !isMap(f.evidence) || !isMap(f.evidence.origin)) continue;
      const origin = f.evidence.origin;
      if (origin.connection !== "meetings" || typeof origin.at !== "string") continue;
      const at = Date.parse(origin.at);
      if (!Number.isFinite(at) || at < emailAt - MEETING_WINDOW_MS || at > emailAt + MEETING_SKEW_MS) continue;
      const distance = Math.abs(emailAt - at);
      if (!best || distance < best.distance) best = { meeting_at: origin.at, distance };
    }
    if (best) out.push({ task: t.task, number: t.number, title: t.title, meeting_at: best.meeting_at, distance: best.distance });
  }
  return out.sort((a, b) => a.distance - b.distance || b.number - a.number).map(({ task, number, title, meeting_at }) => ({ task, number, title, meeting_at }));
}

async function items(a: Record<string, unknown>, ctx: HostApi) {
  const after = typeof a.after === "string" && /^\d+$/.test(a.after) ? a.after : "0";
  const run = runOf(ctx);
  // The items the dispatcher claimed for this run's class (an ask of the agent names them); the ones returned are bound to
  // this attempt, so only it records their outcomes. A run of the same task after this one takes them over.
  return ctx.db.tx(async ({ query: q }) => {
    const { rows } = await q(
      `select i.id, i.seq, i.conv, i.ev, i.hint
       from items i
       where i.state = 'queued' and i.claim is not null and i.seq > $1 and ${CLASS} order by i.seq limit 100 for update of i skip locked`,
      [after, run.owner],
    );
    const out: Row[] = [];
    let chars = 0;
    let next: string | undefined;
    const channels = new Map<string, Promise<Found[]>>();
    const meetings: MeetingLookup = {};
    const sources = { sources: await sourceDecls(ctx.host) };
    const seen = await seenAround(q, rows.map((r) => asEv(r.ev)).filter((e): e is Ev => e !== undefined), sources);
    for (const r of rows) {
      const ev = asEv(r.ev);
      if (!ev) continue;
      const earlier = earlierOf(ev, sources, seen);
      // The owner's later word answers an ask of the owner, never the owner's own promise or ask.
      const answered_at = fromOwner(ev) ? undefined : await answeredAfter(q, String(r.conv), ev);
      // Its conversation's open task (the core's), else for a direct-message line with no thread its chat's newest open task:
      // advisory, the agent judges whether it is the same ask.
      const own = (await markers(ctx.host, [String(r.conv)])).get(String(r.conv));
      const chat = own?.open ? undefined : await chatTask(ctx.host, ev, sources);
      const task = own?.open ? own.number : chat?.number;
      const closed = isMap(r.hint) && typeof r.hint.closed_task === "number" ? r.hint.closed_task : undefined;
      const missed = isMap(r.hint) && isMap(r.hint.missed) ? r.hint.missed : undefined;
      const open_waiting = await waitingOn(ctx.host, ev);
      // Another thread's open task in the same channel for the same people (a duplicate ask, a sign-off on the same subject): advisory.
      const related = await relatedTask(ctx.host, ev, sources, { cache: channels });
      // The open Meetings action tasks near a Gmail message: advisory only, the agent compares the actions. The item shows
      // the nearest ten; `meeting_tasks_truncated` says more exist, and decide accepts any of them as a note target.
      const nearMeetings = await meetingTasks(ctx.host, ev, meetings);
      const meeting_tasks = nearMeetings?.slice(0, MEETING_TASKS_MAX).map((m) => ({ number: String(m.number), title: m.title, meeting_at: m.meeting_at }));
      const item: Row = { item: String(r.id), conversation: String(r.conv), ...ev, ...(answered_at ? { answered: true, answered_at } : {}), ...(task ? { open_task: String(task) } : {}), ...(closed ? { closed_task: String(closed) } : {}), ...(meeting_tasks ? { meeting_tasks } : {}), ...(nearMeetings && nearMeetings.length > MEETING_TASKS_MAX ? { meeting_tasks_truncated: true } : {}), ...(missed ? { missed } : {}), ...(open_waiting.length ? { open_waiting } : {}), ...(related ? { related_task: { number: String(related.number), title: related.title } } : {}), ...(earlier.length ? { earlier } : {}) };
      const n = JSON.stringify(item).length;
      if (out.length && (chars + n > PAGE_CHARS || out.length >= BATCH_ITEMS)) break;
      out.push(item);
      chars += n;
      next = String(r.seq);
    }
    await q("update items set reader = $2, reader_fence = $3 where id = any($1)", [out.map((i) => i.item), run.attempt, run.fence]);
    const more = rows.length > out.length;
    // What the owner wrote may settle an ask made anywhere: their open to-dos, once a page, those about its people first.
    const wrote = rows.slice(0, out.length).flatMap((r) => asEv(r.ev) ?? []).filter((ev) => fromOwner(ev));
    const todos = wrote.length ? await ownerTasks(ctx.host, { before: Math.max(...wrote.map((ev) => messageAt(ev) || 0)), people: wrote.flatMap((ev) => ev.parties ?? []) }) : {};
    return { items: out, ...todos, ...(more && next ? { next } : {}), done: !more };
  });
}

// One thing an item says the owner is waiting on: an ask the owner made of `party`, or a promise `party` made to them.
// `party` and `text` may be left out: code takes the item's other person and the title.
type Waiting = { party?: string; title: string; text?: string; same?: string };
type Decision = { item: string; outcome: Outcome; agent?: string; task?: string; text?: string; changed?: true; title?: string; body?: string; kind?: Kind; waiting?: Waiting[] };
const WAITING_MAX = 5;
const TITLE_MAX = 200;
const BODY_MAX = 20_000;

function waitingOf(v: unknown): Waiting[] | string {
  const list = Array.isArray(v) ? v : [];
  if (!list.length || list.length > WAITING_MAX) return `waiting lists the 1 to ${WAITING_MAX} things the owner waits on, each { title, party?, text?, same? }`;
  const out: Waiting[] = [];
  for (const w of list) {
    const title = isMap(w) && typeof w.title === "string" ? w.title.trim().slice(0, TITLE_MAX) : "";
    if (!isMap(w) || !title) return "each waiting entry gives its title (what is owed and by whom)";
    const party = typeof w.party === "string" ? w.party.trim() : "";
    if (w.party !== undefined && !party) return "a waiting entry's party, when given, names who owes it (leave it out for the item's other person)";
    const text = typeof w.text === "string" ? w.text.trim().slice(0, BODY_MAX) : "";
    out.push({ title, ...(party ? { party } : {}), ...(text ? { text } : {}), ...(typeof w.same === "string" && w.same ? { same: w.same } : {}) });
  }
  return out;
}

/** Who owes a waiting entry that names no party: someone else's message, its author; the owner's own, the one other person it names, else "unknown". */
function partyOf(ev: Ev): string {
  if (!fromOwner(ev)) return ev.author ?? "unknown";
  const others = [...new Set((ev.parties ?? []).filter((p) => p && p !== ev.author))];
  return others.length === 1 && others[0] ? others[0] : "unknown";
}

type Bad = { item: string; why: string };

/** Each decision checked on its own: one that is malformed comes back refused, with why, and the others stand. */
export function decisionsOf(a: Record<string, unknown>): (Decision | Bad)[] {
  const ds = Array.isArray(a.decisions) ? a.decisions : fail("decisions is required: an array of { item, outcome } with at least one entry");
  if (!ds.length) fail("decisions is required: an array of { item, outcome } with at least one entry");
  if (ds.length > BATCH_ITEMS) fail(`decisions holds at most ${BATCH_ITEMS} entries; got ${ds.length}`);
  return ds.map((d): Decision | Bad => {
    if (!isMap(d) || typeof d.item !== "string") return fail("each decision is { item, outcome: nothing|owner|agent|alert|note|waiting|closed, agent?, title?, body?, kind?, task?, text?, changed?, waiting? }");
    const bad = (why: string): Bad => ({ item: String(d.item), why });
    const outcome = OUTCOMES.find((o) => d.outcome === o);
    if (!outcome) return bad(`outcome is one of ${OUTCOMES.join(", ")}`);
    const agent = typeof d.agent === "string" ? d.agent : undefined;
    // A task by its number, as the core's task tools name it.
    const task = typeof d.task === "number" || (typeof d.task === "string" && /^\d+$/.test(d.task)) ? String(d.task) : undefined;
    if (outcome === "agent" && !agent) return bad("an agent outcome names the agent");
    if (outcome === "note" && !task) return bad("a note names its open task's number");
    if (d.task !== undefined && task === undefined) return bad("task is the task's number");
    // Something the owner waits on is its own outcome, never part of an owner task.
    if (outcome !== "waiting" && d.waiting !== undefined && !(Array.isArray(d.waiting) && d.waiting.length === 0)) return bad(`waiting entries go with outcome waiting (a promise made to the owner, or the owner's ask of someone), not ${outcome}`);
    // Intake files the task itself, once, under the item's own key: the agent gives its words.
    const title = typeof d.title === "string" ? d.title.trim().slice(0, TITLE_MAX) : "";
    const body = typeof d.body === "string" ? d.body.trim().slice(0, BODY_MAX) : "";
    if (outcome === "owner" || outcome === "agent") {
      const missing = [title ? "" : "title", body ? "" : "body"].filter(Boolean);
      if (missing.length) return bad(`${outcome} gives the task's title and body; Intake files it; missing ${missing.join(" and ")}`);
    }
    // An agent's task may name its kind, which becomes its label; an owner task's kind is set in code from whose message it is.
    const kind = outcome === "agent" ? KINDS.find((k) => d.kind === k) : undefined;
    if (outcome === "agent" && d.kind !== undefined && !kind) return bad(`kind is ${KINDS.join(" or ")}`);
    const words = typeof d.text === "string" ? d.text.trim() : "";
    if (outcome === "note" && !words) return bad("a note gives its text (the new information, in your words)");
    // The alert's one line (what, who, what is needed): code adds the item's link and sends it.
    if (outcome === "alert" && !words) return bad("an alert gives its one-line text (what, who, what is needed)");
    const text = outcome === "alert" ? words.slice(0, ALERT_TEXT_MAX) : outcome === "note" ? words.slice(0, BODY_MAX) : "";
    const waiting = outcome === "waiting" ? waitingOf(d.waiting) : [];
    if (typeof waiting === "string") return bad(waiting);
    return { item: d.item, outcome, ...(agent ? { agent } : {}), ...(task ? { task } : {}), ...(text ? { text } : {}), ...(outcome === "alert" && d.changed === true ? { changed: true as const } : {}), ...(title ? { title } : {}), ...(body ? { body } : {}), ...(kind ? { kind } : {}), ...(waiting.length ? { waiting } : {}) };
  });
}

type Owed = Waiting & { party: string; text: string };
/** Who owes each waiting entry of one well-formed decision, or why it is refused. `open`: the item's `open_waiting` keys, each with who owes it. */
export function owedOf(waiting: Waiting[], ev: Ev, open: ReadonlyMap<string, string>): Owed[] | string {
  const known = new Set([ev.author, ...(ev.parties ?? [])].filter((p): p is string => typeof p === "string"));
  const owed = waiting.map((w) => ({ ...w, party: w.party ?? partyOf(ev), text: w.text ?? w.title }));
  const why = (w: Owed) =>
    fromOwner(ev) && w.party === ev.author ? "the owner owes nothing they wait on: name who owes it, or leave party out"
    : w.party !== "unknown" && !known.has(w.party) ? `${w.party} is not one of this item's parties: name its author, one of its parties, or "unknown"`
    : w.same === undefined ? undefined
    : !open.has(w.same) ? `${w.same} is not one of this item's open_waiting keys: decide the item again`
    : open.get(w.same) !== w.party ? `${w.same} is owed by ${open.get(w.same)}, not ${w.party}: name its own party, or file it as new`
    : undefined;
  return owed.map(why).find((x) => x !== undefined) ?? owed;
}

/** An owner task on the owner's own message is their promise (`todo`); on anyone else's, an ask of the owner (`needs-response`). */
const kindOf = (d: Decision, ev: Ev): Kind | undefined => (d.outcome === "owner" ? (fromOwner(ev) ? "todo" : "needs-response") : d.kind);

/** The outcome code keeps for one decision, or why it is refused: an ask the owner already answered (`answered`) files nothing, and one that its `addressing` shows does not reach the owner is refused. */
export function filingOf(d: Decision, ev: Ev, answered: boolean): { refused: string } | { kept: Outcome; kind?: Kind } {
  const kept: Outcome = (d.outcome === "owner" || d.outcome === "alert") && !fromOwner(ev) && answered ? "nothing" : d.outcome;
  const kind = kept === d.outcome ? kindOf(d, ev) : undefined;
  const refusal = kept === "owner" && kind === "needs-response" ? unaddressed(ev) : undefined;
  return refusal ? { refused: refusal } : { kept, ...(kind ? { kind } : {}) };
}

type DecisionPlan = {
  d: Decision;
  ops?: Op[];
  alert?: { item: string; text: string; changed: boolean };
  problem?: string;
};

async function decide(a: Record<string, unknown>, ctx: HostApi) {
  const all = decisionsOf(a);
  const ds = all.filter((d): d is Decision => "outcome" in d);
  const run = runOf(ctx);
  const malformed = all.filter((d): d is Bad => !("outcome" in d));
  const out: { decided: number; already: string[]; unknown: string[]; quiet?: string[]; refused?: Bad[] } = { decided: 0, already: [], unknown: [], ...(malformed.length ? { refused: malformed } : {}) };
  if (!ds.length) return out;
  // Host reads happen before the item lock: rules, the team directory and the core's tasks are read outside any row lock.
  const c = await base(ctx, ctx.db.query);
  const gap = ds.some((d) => d.outcome === "agent") ? await teammateGap(ctx.host) : () => undefined;
  const meetings: MeetingLookup = {};
  const pre = new Map((await ctx.db.query("select id, conv, ev, state, position, hint, reader, reader_fence from items where id = any($1)", [ds.map((d) => d.item)])).rows.map((r) => [String(r.id), r]));
  const plans: DecisionPlan[] = [];
  for (const d of ds) {
    const row = pre.get(d.item);
    if (!row) {
      plans.push({ d, problem: "unknown" });
      continue;
    }
    const ev = asEv(row.ev);
    if (!ev) {
      plans.push({ d, problem: "unknown" });
      continue;
    }
    // Decided already, or not read by this attempt (a later attempt took it over): this run's outcome changes nothing.
    if (row.state !== "queued" || row.reader !== run.attempt || Number(row.reader_fence) !== run.fence) {
      plans.push({ d, problem: "already" });
      continue;
    }
    const cv = String(row.conv);
    // A teammate the kernel would refuse leaves the item waiting, with why, rather than owing a filing that never lands.
    const missing = d.outcome === "agent" && d.agent ? gap(d.agent) : undefined;
    if (missing) {
      plans.push({ d, problem: `${missing}: decide the item again (owner, or another teammate)` });
      continue;
    }
    const kind = kindOf(d, ev);
    const position = typeof row.position === "string" ? row.position : "";
    const ops: Op[] = [];
    if ((d.outcome === "owner" || d.outcome === "agent") && d.title && d.body) {
      const convs = isMap(row.hint) && Array.isArray(row.hint.convs) ? row.hint.convs.map(String) : [cv];
      const att = eventFiles(ev);
      ops.push({ op: "create", key: itemKey(d.item), position, ...(d.outcome === "owner" ? { owner: true as const } : { agent: d.agent ?? "" }), title: d.title, body: d.body, ...(kind ? { labels: [kind] } : {}), markers: filingMarkers(ev, convs, c), evidence: evidenceOf(ev, c, cv), ...(att.files.length ? { files: att.files } : {}), ...(att.omitted.length ? { omitted: att.omitted } : {}) });
    }
    if (d.outcome === "note" && d.task && d.text) {
      // The conversation's open task, the one `related_task` offered, or a Meetings action task near this Gmail item: never another.
      const own = (await find(ctx.host, { markers: findingMarkers(ev, [cv], c) })).find((t) => String(t.number) === d.task && isOpen(t));
      const related = own ? undefined : await relatedTask(ctx.host, ev, c);
      let target: { task: string; number: number } | undefined = own ?? (related && String(related.number) === d.task ? related : undefined);
      if (!target) {
        const meeting = (await meetingTasks(ctx.host, ev, meetings))?.find((m) => String(m.number) === d.task);
        if (meeting) target = { task: meeting.task, number: meeting.number };
      }
      if (!target) {
        plans.push({ d, problem: `task #${d.task} is not an open task of this conversation, its channel, or a Meetings action task near this email: decide the item again (owner, to file a new task, or nothing)` });
        continue;
      }
      const att = eventFiles(ev);
      ops.push({ op: "note", task: target.task, body: d.text, ...(att.files.length ? { files: att.files } : {}), ...(att.omitted.length ? { omitted: att.omitted } : {}) });
    }
    if (d.outcome === "waiting" && d.waiting) {
      const owed = owedOf(d.waiting, ev, await waitingOnKeys(ctx.host, ev));
      if (typeof owed === "string") {
        plans.push({ d, problem: owed });
        continue;
      }
      const origin = evidenceOf(ev, c, cv);
      for (const [i, w] of owed.entries()) {
        const key = obKey(d.item, i + 1);
        const evidence = { ...origin, ...(w.party === "unknown" ? {} : { counterparty: { address: w.party, ...(w.party === ev.author && ev.author_name ? { name: ev.author_name } : {}) } }), action: w.text, action_id: i + 1 };
        ops.push(w.same ? { op: "attach", key, onto: w.same, position, title: w.title, evidence } : { op: "create", key, position, owner: true, title: w.title, body: w.text, labels: ["waiting-on"], markers: filingMarkers(ev, [cv], c), evidence });
      }
    }
    plans.push({ d, ops, ...(d.outcome === "alert" && d.text ? { alert: { item: d.item, text: d.text, changed: d.changed === true } } : {}) });
  }
  let owed = false;
  const alerts: { item: string; conv: string; ev: Ev; text: string; changed: boolean; decidedAt: unknown; prior: Record<string, unknown> }[] = [];
  await ctx.db.tx(async ({ query: q }) => {
    for (const p of plans) {
      if (p.problem === "unknown") {
        out.unknown.push(p.d.item);
        continue;
      }
      if (p.problem === "already") {
        out.already.push(p.d.item);
        continue;
      }
      if (p.problem) {
        (out.refused ??= []).push({ item: p.d.item, why: p.problem });
        continue;
      }
      const row = (await q("select conv, ev, state, owner, position, hint, reader, reader_fence, claim, claim_until, next_at, fails from items where id = $1 for update", [p.d.item])).rows[0];
      const ev = row ? asEv(row.ev) : undefined;
      if (!row || !ev) {
        out.unknown.push(p.d.item);
        continue;
      }
      // Decided already, or not read by this attempt (a later attempt took it over): this run's outcome changes nothing.
      if (row.state !== "queued" || row.reader !== run.attempt || Number(row.reader_fence) !== run.fence) {
        out.already.push(p.d.item);
        continue;
      }
      const cv = String(row.conv);
      // An ask the owner already answered in the thread files nothing: only the owner's own word settles it.
      const stale = (p.d.outcome === "owner" || p.d.outcome === "alert") && !fromOwner(ev) && (await answeredAfter(q, cv, ev)) !== undefined;
      const f = filingOf(p.d, ev, stale);
      if ("refused" in f) {
        (out.refused ??= []).push({ item: p.d.item, why: f.refused });
        continue;
      }
      const kept = f.kept;
      const outcome = kept === "agent" && p.d.agent ? `agent:${p.d.agent}` : kept;
      const ops = stale ? [] : (p.ops ?? []);
      const position = typeof row.position === "string" ? row.position : "";
      // Decided: the claim, its reader and its lease go with it (an owed filing makes the item due again, for the filing).
      const updated = await q("update items set state = 'decided', outcome = $2, decided_at = now(), claim = null, claim_until = null, reader = null, next_at = null, fails = 0 where id = $1 returning decided_at::text as decided_at", [p.d.item, outcome]);
      if (ops.length) {
        await owe(q, { id: p.d.item, conv: cv, ev, outcome, position }, ops);
        owed = true;
      }
      out.decided++;
      if (p.alert && !stale) {
        const conv = alertScope(ev, c);
        await q(
          `insert into alert_owed (item, conv, text, changed, claim, claim_until) values ($1, $2, $3, $4, $5, now() + interval '5 minutes')
           on conflict (item) do update set conv = excluded.conv, text = excluded.text, changed = excluded.changed, claim = excluded.claim, claim_until = excluded.claim_until, at = now()`,
          [p.alert.item, conv, p.alert.text, p.alert.changed, ctx.call.id],
        );
        alerts.push({ item: p.alert.item, conv, ev, text: p.alert.text, changed: p.alert.changed, decidedAt: updated.rows[0]?.decided_at, prior: row });
      }
    }
  });
  // The dispatcher files them now (Intake's own event), not at the next tick.
  if (owed) await ctx.events.append({ kind: DECIDED, sourceId: `decided:${ctx.call.id}`, body: { resource: "intake" } });
  // Notices go out after the item lock has committed; an owed row keeps one recoverable if this process stops first. One the
  // kernel refuses leaves its item waiting again, as before.
  for (const a of alerts) {
    const sent = await ctx.db.tx(async ({ query: q }) => {
      const result = await alert(q, ctx, a);
      if (result.state !== "refused") return result;
      await q("delete from alert_owed where item = $1", [a.item]);
      const reverted = await q(
        `update items set state = 'queued', outcome = null, decided_at = null, claim = $2, claim_until = $3, reader = $4, reader_fence = $5, next_at = $6, fails = $7
         where id = $1 and state = 'decided' and outcome = 'alert' and decided_at = $8 returning id`,
        [a.item, a.prior.claim ?? null, a.prior.claim_until ?? null, a.prior.reader ?? null, a.prior.reader_fence ?? null, a.prior.next_at ?? null, a.prior.fails ?? 0, a.decidedAt],
      );
      return { ...result, reverted: reverted.rowCount === 1 };
    });
    if (sent.state === "quiet") (out.quiet ??= []).push(a.item);
    else if (sent.state === "refused") {
      if (sent.reverted) out.decided--;
      (out.refused ??= []).push({ item: a.item, why: sent.why });
    }
  }
  return out;
}

async function status(q: Query) {
  // `deciding`: queued items the dispatcher has asked the agent about (claimed).
  const s = (await q("select count(*)::int as pending, count(*) filter (where claim is not null)::int as deciding, min(at) filter (where claim is null) as oldest from items where state = 'queued'")).rows[0];
  const today = (await q("select action, count(*)::int as n from processed where at >= date_trunc('day', now()) group by action")).rows;
  const rejected = (await q("select key, target, reason, at from rejections order by at desc limit 10")).rows.map((r) => ({ key: String(r.key), target: String(r.target), reason: String(r.reason), at: new Date(ms(r.at)).toISOString() }));
  // The waiting items the page lists: who, where and when, never their text.
  const oldest = (await q("select ev, at from items where state = 'queued' and claim is null order by seq limit 10")).rows.map((r) => {
    const e = isMap(r.ev) ? r.ev : {};
    const data = isMap(e.data) ? e.data : {};
    return { connection: e.connection, author: e.author, author_name: e.author_name, resource: e.resource, resource_name: data.resource_name, url: e.url, at: new Date(ms(r.at)).toISOString() };
  });
  return { rejected, pending: Number(s?.pending ?? 0), deciding: Number(s?.deciding ?? 0), oldest_at: s?.oldest ? new Date(ms(s.oldest)).toISOString() : null, oldest_items: oldest, today: Object.fromEntries(today.map((r) => [String(r.action), Number(r.n)])) };
}

async function rules(ctx: HostApi) {
  const q = ctx.db.query;
  const c = await base(ctx, q);
  const hits = new Map((await q("select rule, count(*)::int as n from processed where rule is not null group by rule")).rows.map((r) => [String(r.rule), Number(r.n)]));
  // One label per connection: its message source when several share the connection.
  const labels = new Map<string, string>();
  for (const s of c.sources) if (!labels.has(s.connection) || s.kind?.includes("message")) labels.set(s.connection, s.label);
  return { ...(await status(q)), sources: Object.fromEntries(labels), rules: c.rules.map((r) => ({ ...(r.id !== undefined ? { id: r.id } : {}), origin: r.origin, match: r.match, name: r.name ?? null, action: r.action, hits: hits.get(r.source) ?? 0 })) };
}

const RECENT_DEFAULT = 20;
const RECENT_MAX = 50;
const TEXT_SHOWN = 160;
// A page stays well inside the model's reply cap (16,000 characters), so no older row is silently cut off.
const RECENT_CHARS = 10_000;
// What Intake's rules settled for good (the rest of `processed` is triage still waiting on the agent, or items nobody acts on).
const SETTLED_IN_CODE = ["drop", "leave", "note"];

/**
 * Intake's own recent decisions, newest first: the agent's outcomes (with the item's source, sender and a clip of its text) and
 * the items its rules settled in code, so a question about "the last thing you did" is a read. `since` and `before` are ISO times;
 * a page cut short by its size names `more_before`, the time to ask `before` from for the older ones.
 */
async function decisionsRecent(a: Record<string, unknown>, ctx: HostApi) {
  const n = Math.min(Math.max(Number.isInteger(a.n) ? Number(a.n) : RECENT_DEFAULT, 1), RECENT_MAX);
  const time = (k: "since" | "before", dflt: Date): Date => (typeof a[k] === "string" ? (Number.isFinite(Date.parse(a[k])) ? new Date(a[k]) : fail(`${k} is an ISO time`)) : dflt);
  const since = time("since", new Date(0));
  const before = time("before", new Date("9999-01-01T00:00:00Z"));
  const q = ctx.db.query;
  const agent = (await q("select id, conv, outcome, ev, coalesce(decided_at, at) as at from items where state = 'decided' and coalesce(decided_at, at) > $1 and coalesce(decided_at, at) < $2 order by coalesce(decided_at, at) desc, seq desc limit $3", [since, before, n])).rows.map((r) => {
    const ev = asEv(r.ev);
    return {
      at: ms(r.at),
      row: { by: "agent", item: String(r.id), outcome: String(r.outcome), conversation: String(r.conv), ...(ev ? { connection: ev.connection, resource: ev.resource, ...(ev.author_name ?? ev.author ? { from: ev.author_name ?? ev.author } : {}), ...(ev.url ? { url: ev.url } : {}), text: (ev.text ?? "").slice(0, TEXT_SHOWN), ...(ev.at ? { arrived: ev.at } : {}) } : {}) },
    };
  });
  const code = (await q("select object, action, rule, at from processed where action = any($3) and at > $1 and at < $2 order by at desc limit $4", [since, before, SETTLED_IN_CODE, n])).rows.map((r) => ({ at: ms(r.at), row: { by: "code", object: String(r.object), outcome: String(r.action), ...(r.rule ? { rule: String(r.rule) } : {}) } }));
  const all = [...agent, ...code].sort((x, y) => y.at - x.at).slice(0, n);
  const decisions: Record<string, unknown>[] = [];
  let chars = 0;
  for (const d of all) {
    const row = { decided_at: new Date(d.at).toISOString(), ...d.row };
    chars += JSON.stringify(row).length;
    if (decisions.length && chars > RECENT_CHARS) return { decisions, more_before: String(decisions.at(-1)?.decided_at) };
    decisions.push(row);
  }
  return { decisions };
}

/** The owner's "Never show me this": the latest word on a key wins, so an earlier owner rule on it goes. */
async function ruleAdd(a: Record<string, unknown>, ctx: HostApi) {
  ownerOnly(ctx, "intake_rule_add");
  const key = typeof a.key === "string" && KEY.test(a.key) ? a.key : fail("key is <connection>|author|<sender> or <connection>|resource|<channel>");
  const source = `page:${key}`;
  const match = matchOf(key);
  const c = await base(ctx, ctx.db.query);
  return ctx.db.tx(async ({ query: q }) => {
    await replaceOwnerRules(q, c, { key, source, match });
    const { rows } = await q(
      "insert into rules (origin, match, action, key, name, source) values ('owner', $1, $2, $3, $4, $5) on conflict (source) do update set action = excluded.action, name = coalesce(excluded.name, rules.name) returning id",
      [JSON.stringify(match), a.action === "leave" ? "leave" : "drop", key, typeof a.name === "string" ? a.name.slice(0, 200) : null, source],
    );
    return { id: Number(rows[0]?.id) };
  });
}

async function ruleUndo(a: Record<string, unknown>, ctx: HostApi) {
  ownerOnly(ctx, "intake_rule_undo");
  const id = Number.isInteger(a.id) ? Number(a.id) : fail("id is the rule's id");
  return ctx.db.tx(async ({ query: q }) => {
    if (!(await storedRules(q)).some((x) => x.id === id)) fail("only your own rules can be undone");
    await q("delete from rules where id = $1", [id]);
    return { removed: id };
  });
}

export const intakeTools = {
  intake_items: (input: unknown, ctx: HostApi) => items(args(input), ctx),
  intake_rules: (_input: unknown, ctx: HostApi) => rules(ctx),
  intake_decide: (input: unknown, ctx: HostApi) => decide(args(input), ctx),
  intake_decisions_recent: (input: unknown, ctx: HostApi) => decisionsRecent(args(input), ctx),
  intake_rule_add: (input: unknown, ctx: HostApi) => ruleAdd(args(input), ctx),
  intake_rule_undo: (input: unknown, ctx: HostApi) => ruleUndo(args(input), ctx),
};
