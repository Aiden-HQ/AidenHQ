// The `intake` connection's tools: the agent's reads and outcomes, and the owner's ignore list: intake_rule_add
// and intake_rule_undo, from Intake's page or an owner-authority run (Aiden asked by the owner); any other attempt is refused.
import type { HostApi } from "@aidenhq/core-sdk";
import { alertScope, eventFiles, fromOwner, matchOf, messageAt, unaddressed, type Ev } from "./rules.ts";
import { asEv, base, sourceDecls, teammateGap, find, isOpen, markers, replaceOwnerRules, storedRules, type Found, type Row } from "./store.ts";
import { ownerTasks, type OwnerTask } from "@aidenhq/core-sdk/official";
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
// The kernel caps a tool result at 16,000 characters (core's TOOL_RESULT_MAX). A page is bounded here, before its cursor
// is computed, so the kernel never trims rows behind `next`: each item and the page's owner to-dos must fit whole.
const REPLY_CHARS = 16_000;
const ITEM_CHARS = 6_000;
const OWNER_TASKS_CHARS = 5_000;
// Owner to-dos' JSON plus the comma merging them into a reply: reserved while sizing a page that has an owner message.
const OWNER_TASKS_RESERVE = OWNER_TASKS_CHARS + 64;
const OWNER_TASK_TITLE_CHARS = 120;
const ALERT_TEXT_MAX = 1_000;
const KEY = /^[\w.-]+\|(author|resource)\|.{1,200}$/;
const ACTION = /^(drop|route:owner|route:[a-z0-9][a-z0-9_-]{0,40})$/;
// A bounded reference to an item whose exact key cannot fit its page (`intake_items`): the row's `seq`, resolved on decide.
const ITEM_REF = /^#(\d+)$/;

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

type OwnerTodos = { owner_tasks?: OwnerTask[]; owner_tasks_more?: number };

/**
 * Bounds a `data` object to `max` characters: entries that fit whole stay, a long string is clipped, an array keeps the whole
 * entries that fit and counts the rest in `<key>_omitted`; anything else is left out.
 */
function fitData(data: Record<string, unknown>, max: number): { data: Record<string, unknown>; cut: boolean } {
  if (JSON.stringify(data).length <= max) return { data, cut: false };
  const out: Record<string, unknown> = {};
  // A cut array's `<key>_omitted` count is carried on its key, so counts add up when the budget halves again.
  const counters = new Set(Object.keys(data).flatMap((k) => (Array.isArray(data[k]) ? [`${k}_omitted`] : [])));
  const keyLen = (key: string) => JSON.stringify(key).length + 1;
  // The JSON length of `{ ...out, [key]: <value> }` up to the value: the object so far, the comma, and `"key":`.
  const opened = (key: string) => JSON.stringify(out).length - 1 + (Object.keys(out).length ? 1 : 0) + keyLen(key);
  for (const [k, v] of Object.entries(data)) {
    if (counters.has(k)) continue;
    const prefix = opened(k);
    if (Array.isArray(v)) {
      const moreKey = `${k}_omitted`;
      const prior = typeof data[moreKey] === "number" ? data[moreKey] : 0;
      const counterLen = (omitted: number) => (omitted > 0 ? 1 + keyLen(moreKey) + String(omitted).length : 0);
      let kept = 0;
      let entries = 0;
      for (const entry of v) {
        const len = JSON.stringify(entry ?? null).length;
        const next = kept + 1;
        // `[...]` with whole entries: brackets, entries, commas between them, the omitted count and the closing brace.
        if (prefix + 2 + entries + len + (next > 1 ? next - 1 : 0) + counterLen(prior + (v.length - next)) + 1 > max) break;
        kept = next;
        entries += len;
      }
      const omitted = prior + (v.length - kept);
      if (kept > 0 || prefix + 2 + counterLen(omitted) + 1 <= max) {
        out[k] = v.slice(0, kept);
        if (omitted > 0) out[moreKey] = omitted;
      } else if (omitted > 0) {
        // No room for the list itself: still name how many entries were left out when the count fits.
        const countOnly = JSON.stringify(out).length - 1 + (Object.keys(out).length ? 1 : 0) + keyLen(moreKey) + String(omitted).length + 1;
        if (countOnly <= max) out[moreKey] = omitted;
      }
    } else {
      const raw = JSON.stringify(v ?? null);
      if (prefix + raw.length + 1 <= max) {
        out[k] = v;
      } else if (typeof v === "string") {
        let end = v.length;
        while (end > 0 && prefix + JSON.stringify(v.slice(0, end)).length + 1 > max) end = Math.floor(end * 0.75);
        if (end > 0) out[k] = v.slice(0, end);
      }
    }
  }
  return { data: out, cut: true };
}

/** Bounds the owner's open to-dos to `max` characters; tasks left out by budget are added to `owner_tasks_more`. */
function fitOwnerTasks(todos: OwnerTodos, max = OWNER_TASKS_CHARS): OwnerTodos {
  const all = todos.owner_tasks ?? [];
  if (!all.length) return {};
  const baseMore = todos.owner_tasks_more ?? 0;
  const kept = all.map((t) => ({ ...t, title: t.title.slice(0, OWNER_TASK_TITLE_CHARS), ...(t.from !== undefined ? { from: t.from.slice(0, OWNER_TASK_TITLE_CHARS) } : {}) }));
  const size = (n: number) => JSON.stringify({ owner_tasks: kept.slice(0, n), owner_tasks_more: baseMore + all.length - n }).length;
  let n = kept.length;
  while (n > 0 && size(n) > max) n--;
  const left = baseMore + all.length - n;
  return { owner_tasks: kept.slice(0, n), ...(left > 0 ? { owner_tasks_more: left } : {}) };
}

/** Bounds one item to `max` characters; cut fields are named in `fields_truncated` (`item` stays whole unless it alone overflows). */
function fitItem(row: Row, max: number): Row {
  const item: Row = { ...row };
  const cut = new Set<string>();
  const mark = (field: string) => {
    cut.add(field);
    item.fields_truncated = [...cut].sort();
  };
  // Identifiers stay whole or are omitted: a prefix cannot be used to look the record up again.
  const wholeOnly = new Set(["id", "object", "thread", "author", "resource", "account", "revision"]);
  // Identifiers (parties, open_waiting keys, addressing) are never cut mid-value: lists shrink by dropping whole entries.
  const waitingTotal = Array.isArray(row.open_waiting) ? row.open_waiting.length : 0;
  const noteWaiting = () => {
    const kept = Array.isArray(item.open_waiting) ? item.open_waiting.length : 0;
    if (kept < waitingTotal) item.open_waiting_more = waitingTotal - kept;
  };
  // A row still over its budget (several heavy fields at once) is trimmed field by field until it fits.
  const halfList = (field: string, onCut?: () => void) => () => {
    const v = item[field];
    if (!Array.isArray(v) || v.length <= 1) return false;
    item[field] = v.slice(0, Math.floor(v.length / 2));
    mark(field);
    onCut?.();
    return true;
  };
  const clearList = (field: string, onCut?: () => void) => () => {
    const v = item[field];
    if (!Array.isArray(v) || !v.length) return false;
    item[field] = [];
    mark(field);
    onCut?.();
    return true;
  };
  const drop = (field: string, onCut?: () => void) => () => {
    if (!Object.hasOwn(item, field)) return false;
    delete item[field];
    mark(field);
    onCut?.();
    return true;
  };
  const moreMeetings = () => {
    item.meeting_tasks_truncated = true;
  };
  const halfText = () => {
    if (typeof item.text === "string" && item.text.length > 200) {
      item.text = item.text.slice(0, Math.floor(item.text.length / 2));
      mark("text");
      return true;
    }
    return false;
  };
  // Display strings are unbounded too (a long url, name or date): halve the largest first.
  const halfString = (field: string) => () => {
    const v = item[field];
    if (typeof v !== "string" || v.length <= 64) return false;
    item[field] = v.slice(0, Math.max(64, Math.floor(v.length / 2)));
    mark(field);
    return true;
  };
  const shrinkData = () => {
    if (!isMap(item.data) || !Object.keys(item.data).length) return false;
    const size = JSON.stringify(item.data).length;
    if (size <= 64) {
      item.data = {};
    } else {
      const fitted = fitData(item.data, Math.floor(size / 2));
      item.data = fitted.cut ? fitted.data : {};
    }
    mark("data");
    return true;
  };
  const shrinkMeetings = () => {
    const list = item.meeting_tasks;
    if (!Array.isArray(list) || !list.length) return false;
    let longest = -1;
    let longestLen = 40;
    for (const [i, m] of list.entries()) {
      if (isMap(m) && typeof m.title === "string" && m.title.length > longestLen) {
        longest = i;
        longestLen = m.title.length;
      }
    }
    if (longest >= 0) {
      const target = list[longest];
      if (isMap(target) && typeof target.title === "string") {
        const title = target.title.slice(0, Math.floor(target.title.length / 2));
        item.meeting_tasks = list.map((m, i) => (i === longest && isMap(m) ? { ...m, title } : m));
        mark("meeting_tasks");
        return true;
      }
    }
    if (list.length > 1) {
      item.meeting_tasks = list.slice(0, Math.floor(list.length / 2));
      mark("meeting_tasks");
      moreMeetings();
      return true;
    }
    return false;
  };
  // A whole-only identifier that alone exceeds the budget can never be kept: drop it before the shrink loop and drop list
  // discard judgment context (text, meeting tasks, obligations) that fits without it.
  for (const field of wholeOnly) {
    const v = item[field];
    if (typeof v === "string" && JSON.stringify({ [field]: v }).length >= max) drop(field)();
  }
  // Halve the largest remaining field first, so one heavy field never crowds out the rest of what the item says.
  while (JSON.stringify(item).length > max) {
    const fields: { value: unknown; shrink: () => boolean }[] = [
      { value: item.text, shrink: halfText },
      { value: item.data, shrink: shrinkData },
      { value: item.labels, shrink: halfList("labels") },
      { value: item.meeting_tasks, shrink: shrinkMeetings },
      { value: item.parties, shrink: halfList("parties") },
      { value: item.open_waiting, shrink: halfList("open_waiting", noteWaiting) },
    ];
    for (const [k, v] of Object.entries(item)) {
      if (typeof v !== "string" || k === "text" || k === "item" || k === "conversation" || wholeOnly.has(k)) continue;
      fields.push({ value: v, shrink: halfString(k) });
    }
    fields.sort((a, b) => JSON.stringify(b.value ?? null).length - JSON.stringify(a.value ?? null).length);
    if (!fields.some((f) => f.shrink())) break;
  }
  // Shrinking exhausted: an identifier still taking over half the budget is the overflow, so drop it before optional
  // judgment context is discarded for it.
  while (JSON.stringify(item).length > max) {
    const oversized = [...wholeOnly]
      .filter((field) => typeof item[field] === "string" && JSON.stringify(item[field]).length > max / 2)
      .sort((a, b) => JSON.stringify(item[b]).length - JSON.stringify(item[a]).length)[0];
    if (!oversized || !drop(oversized)()) break;
  }
  // Still over after every field is at its minimum: drop optional fields whole, least essential first.
  const drops: (() => boolean)[] = [
    drop("related_task"),
    drop("missed"),
    drop("author_name"),
    clearList("labels"),
    drop("labels"),
    clearList("meeting_tasks", moreMeetings),
    drop("meeting_tasks", moreMeetings),
    drop("parties"),
    drop("data"),
    clearList("open_waiting", noteWaiting),
    drop("open_waiting", noteWaiting),
    drop("addressing"),
    ...["url", "id", "object", "thread", "author", "resource", "account", "revision", "answered_at", "open_task", "closed_task", "at", "connection", "kind"].map((field) => drop(field)),
  ];
  while (JSON.stringify(item).length > max && drops.some((step) => step())) {}
  // Last resort: `item` and `conversation` stay whole until they alone overflow, then clip them to the room left.
  const clip = (field: string) => {
    if (JSON.stringify(item).length <= max) return;
    const v = item[field];
    if (typeof v !== "string" || !v.length) return;
    mark(field);
    let lo = 0;
    let hi = v.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      item[field] = v.slice(0, mid);
      if (JSON.stringify(item).length <= max) lo = mid;
      else hi = mid - 1;
    }
    item[field] = v.slice(0, lo);
  };
  for (const field of ["conversation", "item"]) clip(field);
  if (JSON.stringify(item).length > max) {
    for (const k of Object.keys(item)) {
      if (k === "fields_truncated" || k === "item") continue;
      delete item[k];
      mark(k);
    }
    clip("item");
  }
  return item;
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
    const candidates = rows.flatMap((r) => {
      const ev = asEv(r.ev);
      return ev ? [{ r, ev }] : [];
    });
    const out: Row[] = [];
    const outIds: string[] = [];
    const outEvs: Ev[] = [];
    let pageHasOwner = false;
    let next: string | undefined;
    const channels = new Map<string, Promise<Found[]>>();
    const meetings: MeetingLookup = {};
    const sources = { sources: await sourceDecls(ctx.host) };
    // One builder for the reply we size and the reply we return, so the cap always measures the same final shape.
    const replyOf = (items: Row[], pageTodos: OwnerTodos, more: boolean, nextSeq?: string) => ({ items, ...pageTodos, ...(more && nextSeq ? { next: nextSeq } : {}), done: !more });
    for (const [i, { r, ev }] of candidates.entries()) {
      if (out.length >= BATCH_ITEMS) break;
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
      const raw: Row = { item: String(r.id), conversation: String(r.conv), ...ev, ...(answered_at ? { answered: true, answered_at } : {}), ...(task ? { open_task: String(task) } : {}), ...(closed ? { closed_task: String(closed) } : {}), ...(meeting_tasks ? { meeting_tasks } : {}), ...(nearMeetings && nearMeetings.length > MEETING_TASKS_MAX ? { meeting_tasks_truncated: true } : {}), ...(missed ? { missed } : {}), ...(open_waiting.length ? { open_waiting } : {}), ...(related ? { related_task: { number: String(related.number), title: related.title } } : {}) };
      let item = fitItem(raw, ITEM_CHARS);
      const hasMore = i < candidates.length - 1;
      // The owner's open to-dos are read once after the page is chosen, so reserve their bounded share while sizing rows.
      const ownerShare = pageHasOwner || fromOwner(ev) ? OWNER_TASKS_RESERVE : 0;
      const replySize = (row: Row) => JSON.stringify(replyOf([...out, row], {}, hasMore, String(r.seq))).length;
      const fits = (row: Row) => replySize(row) + ownerShare <= REPLY_CHARS;
      const cutFields = (row: Row) => (Array.isArray(row.fields_truncated) ? row.fields_truncated.filter((f): f is string => typeof f === "string") : []);
      // A row whose `item` or `conversation` did not fit the per-item budget gets the next page's whole room instead, so
      // its key is never truncated and then skipped. A row that still cannot fit is never skipped by `next`.
      if (!fits(item) || cutFields(item).some((f) => f === "item" || f === "conversation")) {
        if (out.length) break;
        const room = REPLY_CHARS - ownerShare - (replySize({}) - 2);
        item = fitItem(raw, room);
        // The exact key cannot fit even the whole page room: return a bounded `#seq` reference instead of a clipped key no
        // lookup can find, and fit the rest of the row around it.
        if (cutFields(item).includes("item")) item = fitItem({ ...raw, item: `#${String(r.seq)}` }, room);
        if (!fits(item) || cutFields(item).includes("item")) break;
      }
      out.push(item);
      outIds.push(String(r.id));
      outEvs.push(ev);
      pageHasOwner ||= fromOwner(ev);
      next = String(r.seq);
    }
    // What the owner wrote may settle an ask made anywhere: their open to-dos, those about the page's people first.
    const wrote = outEvs.filter(fromOwner);
    const todos: OwnerTodos = wrote.length
      ? fitOwnerTasks(await ownerTasks(ctx.host, { before: Math.max(...wrote.map((ev) => messageAt(ev) || 0)), people: wrote.flatMap((ev) => ev.parties ?? []) }))
      : {};
    await q("update items set reader = $2, reader_fence = $3 where id = any($1)", [outIds, run.attempt, run.fence]);
    const more = out.length < candidates.length;
    return replyOf(out, todos, more, next);
  });
}

// One thing an item says the owner is waiting on: an ask the owner made of `party`, or a promise `party` made to them.
// `party` and `text` may be left out: code takes the item's other person and the title.
type Waiting = { party?: string; title: string; text?: string; same?: string };
type Decision = { item: string; key: string; outcome: Outcome; agent?: string; task?: string; text?: string; changed?: true; handled?: true; title?: string; body?: string; kind?: Kind; waiting?: Waiting[] };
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
function decisionsOf(a: Record<string, unknown>): (Decision | Bad)[] {
  const ds = Array.isArray(a.decisions) ? a.decisions : fail("decisions is required: an array of { item, outcome } with at least one entry");
  if (!ds.length) fail("decisions is required: an array of { item, outcome } with at least one entry");
  if (ds.length > BATCH_ITEMS) fail(`decisions holds at most ${BATCH_ITEMS} entries; got ${ds.length}`);
  return ds.map((d): Decision | Bad => {
    if (!isMap(d) || typeof d.item !== "string") return fail("each decision is { item, outcome: nothing|owner|agent|alert|note|waiting|closed, agent?, title?, body?, kind?, task?, text?, changed?, handled?, waiting? }");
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
    return { item: d.item, key: d.item, outcome, ...(agent ? { agent } : {}), ...(task ? { task } : {}), ...(text ? { text } : {}), ...(outcome === "alert" && d.changed === true ? { changed: true as const } : {}), ...(outcome === "alert" && d.handled === true ? { handled: true as const } : {}), ...(title ? { title } : {}), ...(body ? { body } : {}), ...(kind ? { kind } : {}), ...(waiting.length ? { waiting } : {}) };
  });
}

type DecisionPlan = {
  d: Decision;
  ops?: Op[];
  alert?: { item: string; text: string; changed: boolean; handled: boolean };
  problem?: string;
};

// Resolve an item's `#<seq>` reference to its row id before any lookup; the answer still names the bounded reference given.
async function resolveRefs(q: Query, ds: Decision[]): Promise<void> {
  const refs = ds.filter((d) => ITEM_REF.test(d.item));
  if (!refs.length) return;
  const { rows } = await q("select id, seq from items where seq = any($1::bigint[])", [refs.map((d) => Number(d.item.slice(1)))]);
  const bySeq = new Map(rows.map((r) => [String(r.seq), String(r.id)]));
  for (const d of refs) {
    const id = bySeq.get(String(Number(d.item.slice(1))));
    if (id !== undefined) d.key = id;
  }
}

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
  await resolveRefs(ctx.db.query, ds);
  const pre = new Map((await ctx.db.query("select id, conv, ev, state, position, hint, reader, reader_fence from items where id = any($1)", [ds.map((d) => d.key)])).rows.map((r) => [String(r.id), r]));
  const plans: DecisionPlan[] = [];
  for (const d of ds) {
    const row = pre.get(d.key);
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
    // An owner task on the owner's own message is their promise (`todo`); on anyone else's, an ask of the owner (`needs-response`).
    const kind: Kind | undefined = d.outcome === "owner" ? (fromOwner(ev) ? "todo" : "needs-response") : d.kind;
    const position = typeof row.position === "string" ? row.position : "";
    const ops: Op[] = [];
    if ((d.outcome === "owner" || d.outcome === "agent") && d.title && d.body) {
      const convs = isMap(row.hint) && Array.isArray(row.hint.convs) ? row.hint.convs.map(String) : [cv];
      const att = eventFiles(ev);
      ops.push({ op: "create", key: itemKey(d.key), position, ...(d.outcome === "owner" ? { owner: true as const } : { agent: d.agent ?? "" }), title: d.title, body: d.body, ...(kind ? { labels: [kind] } : {}), markers: filingMarkers(ev, convs, c), evidence: evidenceOf(ev, c, cv), ...(att.files.length ? { files: att.files } : {}), ...(att.omitted.length ? { omitted: att.omitted } : {}) });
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
      const known = new Set([ev.author, ...(ev.parties ?? [])].filter((p): p is string => typeof p === "string"));
      const open = await waitingOnKeys(ctx.host, ev);
      const owed = d.waiting.map((w) => ({ ...w, party: w.party ?? (w.same !== undefined ? open.get(w.same) : undefined) ?? partyOf(ev), text: w.text ?? w.title }));
      const why = (w: (typeof owed)[number]) =>
        fromOwner(ev) && w.party === ev.author ? "the owner owes nothing they wait on: name who owes it, or leave party out"
        : w.party !== "unknown" && !known.has(w.party) ? `${w.party} is not one of this item's parties: name its author, one of its parties, or "unknown"`
        : w.same === undefined ? undefined
        : !open.has(w.same) ? `${w.same} is not one of this item's open_waiting keys: decide the item again`
        : open.get(w.same) !== w.party ? `${w.same} is owed by ${open.get(w.same)}, not ${w.party}: name its own party, or file it as new`
        : undefined;
      const bad = owed.map(why).find((x) => x !== undefined);
      if (bad) {
        plans.push({ d, problem: bad });
        continue;
      }
      const origin = evidenceOf(ev, c, cv);
      for (const [i, w] of owed.entries()) {
        const key = obKey(d.key, i + 1);
        const evidence = { ...origin, ...(w.party === "unknown" ? {} : { counterparty: { address: w.party, ...(w.party === ev.author && ev.author_name ? { name: ev.author_name } : {}) } }), action: w.text, action_id: i + 1 };
        ops.push(w.same ? { op: "attach", key, onto: w.same, position, title: w.title, evidence } : { op: "create", key, position, owner: true, title: w.title, body: w.text, labels: ["waiting-on"], markers: filingMarkers(ev, [cv], c), evidence });
      }
    }
    plans.push({ d, ops, ...(d.outcome === "alert" && d.text ? { alert: { item: d.key, text: d.text, changed: d.changed === true, handled: d.handled === true } } : {}) });
  }
  let owed = false;
  const alerts: { item: string; ref: string; conv: string; ev: Ev; text: string; changed: boolean; handled: boolean; decidedAt: unknown; prior: Record<string, unknown> }[] = [];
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
      const row = (await q("select conv, ev, state, owner, position, hint, reader, reader_fence, claim, claim_until, next_at, fails from items where id = $1 for update", [p.d.key])).rows[0];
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
      const stale = (p.d.outcome === "owner" || (p.d.outcome === "alert" && !p.d.handled)) && !fromOwner(ev) && (await answeredAfter(q, cv, ev)) !== undefined;
      const kept: Outcome = stale ? "nothing" : p.d.outcome;
      const kind: Kind | undefined = kept === "owner" ? (fromOwner(ev) ? "todo" : "needs-response") : p.d.kind;
      const refusal = (kind === "needs-response" && kept === "owner") || (kept === "waiting" && p.ops?.some((o) => o.op === "create")) ? unaddressed(ev) : undefined;
      if (refusal) {
        (out.refused ??= []).push({ item: p.d.item, why: refusal });
        continue;
      }
      const outcome = kept === "agent" && p.d.agent ? `agent:${p.d.agent}` : kept;
      const ops = stale ? [] : (p.ops ?? []);
      const position = typeof row.position === "string" ? row.position : "";
      // Decided: the claim, its reader and its lease go with it (an owed filing makes the item due again, for the filing).
      const updated = await q("update items set state = 'decided', outcome = $2, decided_at = now(), claim = null, claim_until = null, reader = null, next_at = null, fails = 0 where id = $1 returning decided_at::text as decided_at", [p.d.key, outcome]);
      if (ops.length) {
        await owe(q, { id: p.d.key, conv: cv, ev, outcome, position }, ops);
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
        alerts.push({ item: p.alert.item, ref: p.d.item, conv, ev, text: p.alert.text, changed: p.alert.changed, handled: p.alert.handled, decidedAt: updated.rows[0]?.decided_at, prior: row });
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
        `update items set state = 'queued', outcome = null, decided_at = null, claim = $2, claim_until = $3, reader = $4, reader_fence = $5, next_at = coalesce($6, now()), fails = $7
         where id = $1 and state = 'decided' and outcome = 'alert' and decided_at = $8 returning id`,
        [a.item, a.prior.claim ?? null, a.prior.claim_until ?? null, a.prior.reader ?? null, a.prior.reader_fence ?? null, a.prior.next_at ?? null, a.prior.fails ?? 0, a.decidedAt],
      );
      return { ...result, reverted: reverted.rowCount === 1 };
    });
    if (sent.state === "quiet") (out.quiet ??= []).push(a.ref);
    else if (sent.state === "refused") {
      if (sent.reverted) out.decided--;
      (out.refused ??= []).push({ item: a.ref, why: sent.why });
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
