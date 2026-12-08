// The event log. Every source posts batches of what it ingests
// (POST /v1/events); each accepted event is appended once to data/kernel/events.db, which a worker owns (events-store.ts). Every
// reader reads that one log through one selector (kernel/sdk/src/selector.ts), limited at read time to the connections it is
// granted and the resources each source says the owner approved (PUT /v1/events/scope):
// - a module's code service (`subscribes:`, kernel modules.json): pages it with its own cursor (GET /v1/events/log); reading on
//   from `after` acknowledges `after`;
// - a routine (`event:`, grants.json `routine_events`): its runs read fixed sequence ranges (GET /v1/events/range) and acknowledge
//   each page they finished (POST /v1/events/range/ack). A live routine (`wake: live`, or no schedule) is fired by the kernel
//   when a match arrives, at most one run in flight (the dispatch persisted before Paperclip is called, its key reused on an
//   ambiguous answer); a scheduled one binds a range on its run's first read. The cursor moves only on what a run acknowledged;
//   a range three runs ended without any acknowledged progress is skipped and reported, then replayed once on a later sweep.
// A summoned conversation's messages (summon.ts) are held: code readers see them flagged, routines never; a hand-back is
// appended again under a release key, once.
import { randomUUID } from "node:crypto";
import { sha256 } from "./http.ts";
import type { DatabaseSync } from "node:sqlite";
import { intersect, type Selector } from "../sdk/src/selector.ts";
import type { EventsDb, Grant, PageOut, RangeRow, ReaderRow, Row } from "./events-db.ts";
import type { Connection, Grant as AgentGrant } from "./identity.ts";

/** `thread`: the conversation an event replies in (a Slack reply's thread root ts), when it is a reply. */
/** `data`: a small flat object of what a consumer keys on (head, number, state…); never a stranger's words (those are `text`). */
/** `object`: the message, thread or PR the event is about (default: `id`); an edit or delete is its own event (`revision`, `deleted`). */
/** `from_owner`: the owner wrote it, as the source module decided in code from the authenticated identity (summon.ts). `to_agent`:
 * the message was sent to an agent's entry point (an agent key, or "*": route by name, else the chief of staff), and `entry`
 * names that entry point as the source owns it (`slack:bot`, `gmail:<account>:<address>`). All three are kept only from a module
 * the summon path says attests its connection (role kernel.attest-owner), silently dropped from any other. `author_name`: the
 * sender's display name. */
type EventData = Record<string, string | number | boolean | null | (string | number)[]>;
export type SourceEvent = { connection: string; resource: string; id: string; kind: string; object?: string; revision?: string; deleted?: true; author?: string; author_name?: string; text?: string; labels?: string[]; bot?: boolean; url?: string; thread?: string; truncated?: boolean; data?: EventData; from_owner?: boolean; to_agent?: string; entry?: string };
export type LoggedEvent = SourceEvent & { seq: number; at: string; held?: true };
/** A routine reader (grants.json `routine_events[<Paperclip routine id>]`): its compiled key, its assignee, what it reads, live or scheduled. */
type RoutineReader = { key: string; agent: string; selector: Selector; live: boolean };
export type GrantsTable = { agents?: Record<string, AgentGrant>; routine_events?: Record<string, RoutineReader> };
type EventsConnection = Connection & { events?: { reads?: string[] } };
type IngestAnswer = { results: ({ id: string; seq: number; held?: true } | { id: string; duplicate: true } | { index: number; refused: string })[] };
type ReaderInfo = { reader: string; module?: string; routine?: string; routine_id?: string; live?: boolean; connection: string; seen_at?: string; connections: string[]; paused?: boolean; after: number; read_at: string | null; read: boolean; unknown: boolean; waiting: number; waiting_scanned_to: number; oldest: string | null; gap?: { at: string; why: string }; skipped: number; skipped_acked: number };
type Log = (msg: string, f?: Record<string, unknown>) => void;

const DATA_KEYS = 20, DATA_BYTES = 2048;
export const TEXT_MAX = 2000, LABELS_MAX = 10, LOG_KEEP_MS = 3 * 24 * 3600_000;
const BATCH_EVENTS = 500, QUEUE_BYTES = 16_000_000, RETRY_AFTER_S = 2, INACTIVE_RETRY_S = 5;
export const BATCH_BYTES = 1_000_000, QUEUE_EVENTS = 10_000;
const PAGE_SCAN = 5_000, PAGE_EVENTS = 200, PAGE_BYTES = 256_000, WAITING_SCAN = 50_000;
const RANGE_PAGE_EVENTS = 50, RANGE_PAGE_CHARS = 6_000, RUN_SCAN_ROWS = 500_000;
export const RUN_MATCHED_BYTES = 120_000, RANGE_TRIES = 3;
const LIVE_DEADLINE_MS = 10_000;
export const SWEEP_MS = 60_000;
/** How long a live routine's fired range waits for a run's job row (three times the dispatcher's 5-minute deferral cap), so a task
 * queued behind the computer pool is never released as one whose run ended. The same grace bounds an ended job the dispatcher never
 * acknowledged (its outcome post kept failing): past it the range is released, never held by a job nothing will settle. */
export const JOB_GRACE_MS = 15 * 60_000;
/** The least time between two `/run` refusals for the same live range: Paperclip says an earlier run is still open, so the next try is a minute away. */
export const RUN_REFUSED_MS = 60_000;
/** The release key of a held event handed back to the routines (events-store.ts: code readers skip it). */
const REOFFER = "reoffer";
/** The legacy event router's tables (before the event log). A kernel that finds them moves them aside once (`<name>_legacy_router`)
 * at activation: their rows stay on disk for a manual import, and nothing reads them. */
/** How long a reader's gap flag stays: the Fleet Steward reports a gap seen within this day. */
const GAP_KEEP_MS = 24 * 3600_000;
/** How long a reader stays undeclared before its row is dropped (a rolled-back apply or a half-written config file keeps it). */
const ABSENT_MS = 3600_000;
const LEGACY = ["event_queue", "event_batches", "event_log", "event_log_pruned", "event_readers"];
/** Where a legacy table is moved: its rows stay on disk for a manual import, and no reader sees them. */
const legacyAside = (name: string) => `${name}_legacy_router`;
/** How many scan windows one read walks before it answers an empty page (a sparse reader's catch-up). */
const WINDOWS = 20;

export class EventsError extends Error {
  status: 403 | 404 | 409 | 422 | 429 | 503;
  retry_after_s?: number;
  constructor(status: 403 | 404 | 409 | 422 | 429 | 503, message: string, retry_after_s?: number) { super(message); this.status = status; if (retry_after_s !== undefined) this.retry_after_s = retry_after_s; }
}

const str = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max;
const opt = (v: unknown, max: number) => v === undefined || str(v, max);
const scalar = (v: unknown) => v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 200);
/** `data` as the schema allows it: flat, at most 20 keys, each a short string, a number, a boolean, null or a list of at most 20 strings or numbers; 2 KB. */
const dataOk = (d: unknown) => d === undefined || (Boolean(d) && typeof d === "object" && !Array.isArray(d) && Object.keys(d as object).length <= DATA_KEYS
  && Object.values(d as object).every((v) => (Array.isArray(v) ? v.length <= 20 && v.every((x) => typeof x !== "boolean" && x !== null && scalar(x)) : scalar(v)))
  && Buffer.byteLength(JSON.stringify(d)) <= DATA_BYTES);
/** An envelope as the schema allows it (text clipped), or why not. */
function envelope(e: unknown): SourceEvent | string {
  const o = (e && typeof e === "object" && !Array.isArray(e) ? e : {}) as Record<string, unknown>;
  if (!str(o.connection, 100) || !str(o.resource, 200) || !str(o.id, 200) || !str(o.kind, 100)) return "connection, resource, id and kind are short strings";
  if (!opt(o.author, 200) || !opt(o.url, 500) || !opt(o.thread, 200) || (o.text !== undefined && typeof o.text !== "string")) return "author, url, thread and text are strings";
  if (!opt(o.author_name, 200) || !opt(o.to_agent, 100) || !opt(o.entry, 300)) return "author_name, to_agent and entry are short strings";
  if (!opt(o.object, 200) || !opt(o.revision, 200) || (o.deleted !== undefined && o.deleted !== true)) return "object and revision are short strings; deleted is true";
  if ((o.bot !== undefined && typeof o.bot !== "boolean") || (o.truncated !== undefined && typeof o.truncated !== "boolean") || (o.from_owner !== undefined && typeof o.from_owner !== "boolean")) return "bot, truncated and from_owner are true or false";
  if (o.labels !== undefined && (!Array.isArray(o.labels) || o.labels.length > LABELS_MAX || o.labels.some((l) => !str(l, 100)))) return `labels are at most ${LABELS_MAX} short strings`;
  if (!dataOk(o.data)) return `data is a flat object of at most ${DATA_KEYS} short values (${DATA_BYTES} bytes)`;
  const pick = (k: string) => (o[k] !== undefined ? { [k]: o[k] } : {});
  return {
    connection: o.connection as string, resource: o.resource as string, id: o.id as string, kind: o.kind as string,
    ...pick("object"), ...pick("revision"), ...pick("deleted"),
    ...pick("author"), ...pick("author_name"), ...(o.text !== undefined ? { text: (o.text as string).slice(0, TEXT_MAX) } : {}),
    ...pick("labels"), ...pick("bot"), ...pick("url"), ...pick("thread"), ...(o.text !== undefined && (o.truncated === true || (o.text as string).length > TEXT_MAX) ? { truncated: true } : {}),
    ...pick("data"), ...pick("from_owner"), ...pick("to_agent"), ...pick("entry"),
  } as SourceEvent;
}

/**
 * Paperclip's `/run` of a routine as the owner (`post`: the control plane with the owner key). The dispatch key is the body's
 * idempotencyKey (Paperclip ignores the header). A run counts only once it created its task: status issue_created with its
 * linkedIssueId. `runStatus` is the run's own word when the answer carries one (`failed`: it ran and made nothing, so a new key is
 * a new attempt; `issue_created` is counted by `issue`), never for a 4xx/5xx (the run wasn't taken) or an absent one (unknown).
 */
export const routineRun = (post: (path: string, body: unknown) => Promise<{ status: number; json: unknown }>) =>
  async (id: string, key: string): Promise<{ status: number; issue?: string; runStatus?: string }> => {
    const r = await post(`/api/routines/${encodeURIComponent(id)}/run`, { idempotencyKey: key });
    const run = (r.json ?? {}) as { status?: string; linkedIssueId?: string };
    return { status: r.status, ...(run.status === "issue_created" && run.linkedIssueId ? { issue: run.linkedIssueId } : {}), ...(typeof run.status === "string" ? { runStatus: run.status } : {}) };
  };

type Reader = { id: string; sel: Selector; code: boolean; grants: Grant[]; hash: string; module?: string; routine?: { id: string; key: string; agent: string; live: boolean } };

export function createEvents(o: {
  /** The log (events-db.ts). */
  store: EventsDb;
  /** kernel.db: each source's stated scope, and the summon path's claims. */
  db: DatabaseSync;
  grants: () => GrantsTable; connections: () => Record<string, EventsConnection>;
  /** Modules' compiled subscriptions: module -> key (a connection, or "*") -> selector (kernel modules.json `subscribes`). */
  subscriptions?: () => Record<string, Record<string, Selector>>;
  /** Paperclip's /run as the owner: `issue` only when the run created its task. */
  run: (routineId: string, key: string) => Promise<{ status: number; issue?: string }>;
  /** The routine as Paperclip has it now; undefined when it is gone. Throws when it can't be read now. */
  routine: (id: string) => Promise<{ status: string; assignee: string } | undefined>;
  /** A task's status; undefined when it is gone (404). Throws when it can't be read now. */
  issue: (id: string) => Promise<{ status: string } | undefined>;
  /** Stops a task's newest run (a no-op once it ended): a fired range released after the grace must have nothing posting into it. */
  stop?: (job: string) => unknown;
  /** Settles an ended job (the dispatcher's `aidenhq` ack), so a dispatcher still retrying its outcome post finds it acknowledged and
   * leaves it alone. `stop` alone never reaches an ended job: it only ends an admitted one or cancels a followed running one. */
  settle?: (job: string) => unknown;
  /** The summon path (summon.ts): whether `module` attests its connection, and whether it takes an event (inside a kernel.db transaction). */
  summon?: { attests: (module: string, connection: string) => boolean; claim: (ev: SourceEvent, t: number) => boolean; claimed: () => void };
  now?: () => number; log?: Log;
}) {
  const { store, db } = o, now = o.now ?? Date.now, log = o.log ?? (() => {});
  db.exec("CREATE TABLE IF NOT EXISTS event_scopes (connection TEXT PRIMARY KEY, resources TEXT NOT NULL, at INTEGER NOT NULL)");
  let active = false;
  /** Why the log is off after activation ran: set only when the legacy tables could not be moved aside (a retry cannot fix it). */
  let off: string | null = null;
  /** The legacy router's tables still in kernel.db (the ones already moved aside are not among them). */
  const legacyTables = () => (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${LEGACY.map(() => "?").join(", ")})`).all(...LEGACY) as { name: string }[]).map((t) => t.name);
  /**
   * The highest legacy sequence (the log's rows and its prune point, and the queue's). Both a table's own name and its
   * `_legacy_router` name count: a pass that moved some tables and then could not move another is retried over only the ones
   * left, and the watermark it raises must still cover what it already moved.
   */
  const legacySeq = () => {
    const has = (t: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t));
    const max = (t: string, col: string) => (has(t) ? Number((db.prepare(`SELECT max(${col}) AS m FROM ${t}`).get() as { m: number | null }).m ?? 0) : 0);
    return Math.max(
      max("event_log", "seq"), max(legacyAside("event_log"), "seq"),
      max("event_queue", "seq"), max(legacyAside("event_queue"), "seq"),
      max("event_log_pruned", "through"), max(legacyAside("event_log_pruned"), "through"),
    );
  };
  /**
   * A read or write before the log is active: a retryable 503 while activation is still running, and once it has finished without
   * the log, a 503 naming the cause (`off`) and no Retry-After: sources keep their items either way, but only the first clears on
   * its own.
   */
  const inactive = () => new EventsError(503, off ?? "the event log is starting", off === null ? INACTIVE_RETRY_S : undefined);
  const iso = (t: number) => new Date(t).toISOString();
  const ownerOf = (module: string, connection: string) => {
    if (o.connections()[connection]?.module !== module) throw new EventsError(403, `${module} isn't connection ${connection.slice(0, 100)}'s module`);
  };
  const evented = () => Object.entries(o.connections()).filter(([, c]) => c.events).map(([n]) => n);
  /** What the source says the owner approved on its connection ("*" when it said nothing). */
  const scopeOf = (connection: string): string[] | "*" => {
    const r = db.prepare("SELECT resources FROM event_scopes WHERE connection = ?").get(connection) as { resources: string } | undefined;
    return r ? JSON.parse(r.resources) : "*";
  };
  /** Whether `agent` holds one of the connection's declared `reads` tools. */
  const reads = (agent: string, connection: string) => {
    const tools = o.grants().agents?.[agent]?.tools?.[connection] ?? [];
    return (o.connections()[connection]?.events?.reads ?? []).some((t) => tools.includes(t));
  };
  /**
   * Whether a run of `routine` on `agent` may read `connection`: a recipe routine's run is held to the frozen `tools` its
   * grant carries (`grants.agents.<agent>.routines.<key>.tools`, admission): an update that switches its selector never widens
   * a run already admitted under the old recipe. Every other routine reads by its agent's grants.
   */
  const held = (agent: string, routine: string | undefined, connection: string, frozen?: Record<string, string[]>) => {
    // A run reads only what it was admitted with (`frozen`: the job's own tools, else the recipe's frozen `uses`) and what the
    // agent still holds: revoking its read tool stops it even when the frozen list still names it. Non-recipe routines use `reads`.
    const declared: Record<string, string[]> | undefined = frozen ?? (routine ? (o.grants().agents?.[agent]?.routines as Record<string, { tools?: Record<string, string[]> }> | undefined)?.[routine]?.tools : undefined);
    if (!declared) return reads(agent, connection);
    if (!reads(agent, connection)) return false;
    return (o.connections()[connection]?.events?.reads ?? []).some((t) => (declared[connection] ?? []).includes(t));
  };
  const routines = () => o.grants().routine_events ?? {};
  const modSubs = () => o.subscriptions?.() ?? {};
  /** A reader as it may read now: its selector, the connections it is granted, each limited to the source's scope. */
  function build(id: string, sel: Selector, conns: string[], extra: Pick<Reader, "module" | "routine">): Reader {
    const grants = conns.map((c) => ({ connection: c, resources: intersect(sel.resource, scopeOf(c)) }));
    // A changed selector or connection grant moves the reader to the tail, recording a gap only when the jump skipped events it would
    // have read; a source's scope only filters (it changes as channels come and go).
    const hash = sha256(JSON.stringify({ sel, conns: [...conns].sort() })).slice(0, 32);
    return { id, sel, code: Boolean(extra.module), grants, hash, ...extra };
  }
  function moduleReader(module: string, key: string): Reader | undefined {
    const sel = modSubs()[module]?.[key];
    if (!sel) return undefined;
    const have = new Set(evented());
    const conns = (key === "*" ? sel.connections ?? [] : [key]).filter((c) => have.has(c));
    return build(`module:${module}:${key}`, sel, conns, { module });
  }
  function routineReader(key: string, frozen?: Record<string, string[]>): Reader | undefined {
    const hit = Object.entries(routines()).find(([, s]) => s.key === key && s.selector);
    if (!hit) return undefined;
    const [id, s] = hit;
    // A recipe routine's run reads only what it was admitted with (`frozen`, else its frozen `uses` in the grants table): an
    // update that rewrites its selector never widens a run admitted under the old recipe.
    const conns = (s.selector.connection === "*" ? evented() : [s.selector.connection]).filter((c) => held(s.agent, key, c, frozen));
    return build(`routine:${key}`, s.selector, conns, { routine: { id, key, agent: s.agent, live: s.live } });
  }
  const absent = new Map<string, number>();
  const declared = (): Reader[] => [
    ...Object.entries(modSubs()).flatMap(([m, subs]) => Object.keys(subs).map((k) => moduleReader(m, k)!)),
    ...Object.values(routines()).filter((s) => s.selector).map((s) => routineReader(s.key)!),
  ].filter(Boolean);

  /** The reader's row: created at the live tail (or the oldest retained event for `history`); a changed hash moves it to the tail. */
  const resetKey = (id: string) => `reader.reset:${id}`;
  async function row(r: Reader): Promise<{ row: ReaderRow; reset: boolean }> {
    const cur = await store.call<ReaderRow | undefined>("reader.get", { reader: r.id });
    const { tail, pruned } = await store.call<{ tail: number; pruned: number }>("tail");
    if (!cur) return { row: await store.call<ReaderRow>("reader.put", { reader: r.id, set: { sel: r.hash, acked: r.sel.history ? pruned : tail, at: now() } }), reset: false };
    // Retention passed the cursor (a reader paused or offline for days): the loss is recorded before it reads on. `read_at` is three
    // states (events-store.ts): NULL is a row this code created that never acknowledged a page (a module feed it never read, like the
    // design module's): nothing of its own to lose, the cursor moves past retention silently. 0 is a pre-upgrade row the migration
    // could not classify: its existing `retention` note, if any, is kept (a real legacy loss is not dropped) but no new one is
    // recorded (a false one an earlier pass wrote clears with the 24-hour tidy instead of re-filing forever). >0 acknowledged a page. A
    // skipped range is not an acknowledgement (it stamps no time): a reader that only skipped still proves it had work, so `skipped`
    // keeps its retention loss from being excused. A routine's selector is declared work, not an optional feed: its first run consumes
    // the backlog, so a routine that never read and fell past retention did lose it and its gap is recorded (its `read` stays false;
    // the detector tells it from a quiet module by `routine`).
    if (cur.sel === r.hash && cur.acked < pruned) {
      const lost = (cur.read_at !== null && cur.read_at !== 0) || cur.skipped > 0 || r.routine !== undefined;
      return { row: await store.call<ReaderRow>("reader.put", { reader: r.id, set: { acked: pruned, at: now(), ...(lost ? { gap_at: now(), gap_why: "retention" } : {}) } }), reset: false };
    }
    if (cur.sel === r.hash) return { row: cur, reset: false };
    // The jump to the tail is a loss only when it skipped events the new reader would have read: count them under the new selector and
    // grants (the same `waiting` scan the readers listing uses), bounded by the tail the cursor jumps to. A re-scope that skipped
    // nothing re-anchors quietly; a scan the window cut short says "at least" and still records a gap (it cannot prove nothing was
    // skipped). An old cursor already past retention lost events that cannot be counted, so that jump always records a gap too:
    // pruned events cannot be proven not to have matched.
    const w = await store.call<{ n: number; oldest: number | null; scanned_to: number }>("waiting", pageArgs(r, cur.acked, tail, WAITING_SCAN, 0, 0));
    const cut = w.scanned_to < tail;
    const count = cut ? `at least ${w.n} skipped (the scan window stopped before the tail)` : `${w.n} skipped`;
    const skipped = cur.acked < pruned ? `selector or grants changed: ${count}; events past retention were also skipped` : `selector or grants changed: ${count}`;
    // A scan that stopped before the tail cannot prove there was nothing to read, so only a complete zero-match scan is quiet.
    const quiet = w.n === 0 && !cut && cur.acked >= pruned;
    log(quiet ? "events: a reader's selector or grants changed; it skipped nothing, so it re-anchors at the tail" : "events: a reader's selector or grants changed; it starts at the tail", { reader: r.id });
    const live = await store.call<RangeRow | undefined>("range.live", { reader: r.id });
    if (live && live.state === "open") await store.call("range.set", { id: live.id, set: { state: "done", why: "selector or grants changed", at: now() } });
    // A skip under the old scope was never acknowledged, and the new scope decides what the reader sees: it is not replayed.
    for (const g of await store.call<RangeRow[]>("range.list", { state: "skipped" })) if (g.reader === r.id) await store.call("range.set", { id: g.id, set: { state: "done", why: "selector or grants changed", at: now() } });
    const moved = await store.call<ReaderRow>("reader.put", { reader: r.id, set: { sel: r.hash, acked: Math.max(cur.acked, tail), at: now(), ...(quiet ? {} : { gap_at: now(), gap_why: skipped }) } });
    // The reset boundary is kept until the module advances past it, so a later call (a `sync()`'s reset, a retry) still fences the old cursor.
    await store.call("meta.set", { k: resetKey(r.id), v: moved.acked });
    return { row: moved, reset: true };
  }
  const pageArgs = (r: Reader, after: number, through: number | undefined, scan: number, events: number, bytes: number) =>
    ({ reader: r.id, after, ...(through !== undefined ? { through } : {}), grants: r.grants, ...(r.sel.kind ? { kinds: r.sel.kind } : {}), sel: r.sel, code: r.code, scan, events, bytes });
  /** Pages from `after` until a page holds events, the end (`through`, else the tail) or `windows` scan windows. */
  async function read(r: Reader, after: number, through: number | undefined, limits: { events: number; bytes: number; scan: number }, windows = WINDOWS): Promise<PageOut> {
    let p: PageOut, scanned = 0;
    for (let i = 0; ; i++) {
      p = await store.call<PageOut>("page", pageArgs(r, after, through, Math.min(PAGE_SCAN, Math.max(1, limits.scan - scanned)), limits.events, limits.bytes));
      scanned += p.scanned;
      if (p.rows.length || !p.more || i + 1 >= windows || scanned >= limits.scan) return { ...p, scanned };
      after = p.next;
    }
  }
  const logged = (x: Row): LoggedEvent => ({ connection: x.connection, ...JSON.parse(x.body), seq: x.seq, at: iso(x.at), ...(x.held ? { held: true as const } : {}) });

  /** The run's routine as Paperclip has it now: still active and assigned to this run's agent, or the run reads nothing. */
  async function stillAssigned(r: Reader, agent: string): Promise<void> {
    let st: Awaited<ReturnType<typeof o.routine>>;
    try { st = await o.routine(r.routine!.id); } catch { throw new EventsError(503, "the routine couldn't be read now; try again", RETRY_AFTER_S); }
    if (st?.status !== "active" || st.assignee !== agent) throw new EventsError(403, "this routine is paused or no longer assigned to this agent");
  }
  /**
   * A task's newest run as kernel.db records it: `seen` (a job row), `live` (still admitted or running), `settled` (the
   * dispatcher has acknowledged the ended job: it has posted its outcome or armed its retry, so no second run competes), and
   * `pending` (the dispatcher still holds a wake for the task: queued behind the pool, or a retry due later).
   */
  function jobState(task: string): { id: string | null; seen: boolean; live: boolean; settled: boolean; pending: boolean } {
    const has = (t: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t));
    const row = has("jobs")
      // as: the jobs table's own columns (jobs.ts), a one-row read keyed on `task` (or its identifier)
      ? db.prepare("SELECT id, state, acked FROM jobs WHERE task = ? OR identifier = ? ORDER BY at DESC LIMIT 1").get(task, task) as { id: string; state: string; acked: number | null } | undefined
      : undefined;
    const pending = has("wakes") && Boolean(db.prepare("SELECT 1 FROM wakes WHERE task = ? AND (state = 'open' OR (state = 'claimed' AND job IS NULL))").get(task));
    return { id: row?.id ?? null, seen: Boolean(row), live: Boolean(row && (row.state === "admitted" || row.state === "running")), settled: Boolean(row && row.acked != null), pending };
  }
  // Live routines: the first append after a quiet spell arms one wake at a fixed deadline, so a burst lands in one run.
  let armed: ReturnType<typeof setTimeout> | undefined, waking = false, sweeping = false, closed = false, synced = "";
  const spent = new Map<string, { bytes: number; rows: number }>();

  async function dispatch(r: Reader, g: RangeRow): Promise<void> {
    const rt = r.routine!;
    let state: Awaited<ReturnType<typeof o.routine>>;
    try { state = await o.routine(rt.id); } catch (e) { log("events: routine lookup failed; retried next wake", { routine: rt.key, err: String((e as Error).message).slice(0, 200) }); return; }
    // A paused or reassigned routine keeps its range: it runs once the routine is active again.
    if (state?.status !== "active" || state.assignee !== rt.agent) return;
    // The claim is atomic with the lookup above's end: a scheduled run of the same routine that bound the range to `fired` meanwhile
    // keeps it, and no run is started. `dispatching` stays claimable so an ambiguous run answer is retried with the same key.
    const last = await store.call<{ key: string; attempt: number; state: string; at: number } | undefined>("dispatch.last", { range: g.id });
    // Paperclip refused the last try (its earlier run is still open): wait out RUN_REFUSED_MS instead of calling /run on every
    // wake. The range stays open and the next wake after the wait tries a new key.
    if (last && ["not_taken", "refused"].includes(last.state) && now() - last.at < RUN_REFUSED_MS) return;
    if (!(await store.call<RangeRow | null>("range.claim", { id: g.id }))) return;
    // An ambiguous answer (a timeout, a 5xx) is retried with the same key: Paperclip's idempotency returns the same issue.
    const attempt = last?.state === "dispatching" ? last.attempt : (last?.attempt ?? -1) + 1, key = `range:${g.id}:${attempt}`;
    await store.call("dispatch.put", { key, range: g.id, attempt, state: "dispatching", issue: null, at: now() });
    let res: { status: number; issue?: string };
    try { res = await o.run(rt.id, key); } catch (e) { log("events: run failed; retried with the same key", { routine: rt.key, key, err: String((e as Error).message).slice(0, 200) }); return; }
    if (res.status >= 200 && res.status < 300 && res.issue) {
      // A scheduled run of the same routine that bound this range first keeps it.
      await store.call("dispatch.put", { key, range: g.id, attempt, state: "fired", issue: res.issue, at: now() });
      // Claimed and settled in one conditional write: a scheduled run that bound the range between the claim and here keeps it.
      await store.call("range.settle", { id: g.id, set: { state: "fired", task: res.issue, at: now() } });
      return;
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429) { log("events: run not taken; retried with the same key", { routine: rt.key, key, status: res.status }); return; }
    // Taken but no task (Paperclip skipped it: an earlier run is still open) or refused: the next wake tries a new key.
    await store.call("dispatch.put", { key, range: g.id, attempt, state: res.status < 300 ? "not_taken" : "refused", issue: null, at: now() });
    // A run of the same routine that bound the range meanwhile (its schedule) keeps it: the settle is conditional.
    await store.call("range.settle", { id: g.id, set: { state: "open", at: now() } });
    log("events: run not taken; the next wake tries again", { routine: rt.key, key, status: res.status });
  }

  /** One live routine reader: dispatch its open range, or cut one when a match waits past its cursor. */
  async function wakeOne(r: Reader): Promise<void> {
    const { row: cur } = await row(r);
    const live = await store.call<RangeRow | undefined>("range.live", { reader: r.id });
    if (live) { if (live.state !== "fired") await dispatch(r, live); return; }
    const p = await read(r, cur.acked, undefined, { events: 1, bytes: PAGE_BYTES, scan: WINDOWS * PAGE_SCAN });
    if (!p.rows.length) {
      // Nothing of its own: the cursor passes what it scanned (no range is open, so nothing is in flight).
      if (p.next > cur.acked) await store.call("reader.put", { reader: r.id, set: { acked: p.next, read_at: now() } });
      return;
    }
    const from = p.rows[0]!.seq;
    if (from - 1 > cur.acked) await store.call("reader.put", { reader: r.id, set: { acked: from - 1, read_at: now() } });
    const g = await store.call<RangeRow>("range.cut", { id: randomUUID(), reader: r.id, from, to: p.tail });
    await dispatch(r, g);
  }

  const api = {
    /** Whether the log is active: main.ts starts it once the previous kernel has exited (ingest answers 503 before). */
    active: () => active,
    /**
     * Starts the log: the legacy router's tables are moved aside once (one transaction: each `<name>_legacy_router`, its rows left
     * on disk for a manual import, nothing imported), then every reader's row is written at the tail as it is now (nothing is taken
     * before this) and ingest opens. A table that could not be moved aside keeps the log off, with a reason the reads report (a
     * retry cannot clear it); a second start finds nothing to move and is quiet.
     */
    async activate(): Promise<boolean> {
      if (active) return true;
      const legacy = legacyTables();
      if (legacy.length) {
        // One transaction, so an interrupted move leaves either all of the tables or none of them. A target already taken by an
        // earlier pass is skipped, never overwritten: its rows are the manual import's.
        const rows = Object.fromEntries(legacy.map((t) => [t, Number((db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n)]));
        // The watermark is raised before the rename commits: a crash between the two leaves the legacy tables in place and the
        // counter already high, so the retry raises it again (idempotent) and moves the tables; it can never start below a legacy
        // cursor. The rows themselves are not imported (the recorded decision); only the counter moves.
        await store.call("seq.raise", { seq: legacySeq() });
        db.exec("BEGIN IMMEDIATE");
        let failed: string | undefined;
        try {
          for (const t of legacy) {
            if (legacyTables().includes(legacyAside(t)) || (db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'index', 'view') AND name = ?").get(legacyAside(t)))) continue;
            db.exec(`ALTER TABLE ${t} RENAME TO ${legacyAside(t)}`);
          }
          db.exec("COMMIT");
        } catch (e) {
          db.exec("ROLLBACK");
          failed = String((e as Error).message).slice(0, 200);
        }
        const left = legacyTables();
        if (left.length) {
          off = `the event log is off: the legacy event router's tables (${left.join(", ")}) are still in kernel.db and could not be moved aside; their rows are intact for a manual import, and the log starts once they can be`;
          log("events: the legacy event router's tables could not be moved aside; the event log stays off", { tables: left, rows, err: failed });
          return false;
        }
        off = null;
        log("events: moved the legacy router's tables aside; the event log starts", { tables: Object.keys(rows), rows });
      }
      await api.sync();
      active = true;
      off = null;
      return true;
    },
    /**
     * Every declared reader's row, created where it starts (a paused routine's too), so its cursor is kept from install. Rows of
     * readers no config declares any more go with their ranges, and a gap older than GAP_KEEP_MS clears (the Steward reports a
     * gap within that day, so it has seen it).
     */
    async sync(): Promise<void> {
      for (const r of declared()) await row(r);
      // A reader is dropped only once no config has declared it for ABSENT_MS: a config read mid-rewrite (the watched files fall back
      // to {}) or an apply that is rolled back leaves rows alone. The keep list is read here, after the last await.
      const declaredNow = new Set(declared().map((r) => r.id)), t = now();
      for (const id of [...absent.keys()]) if (declaredNow.has(id)) absent.delete(id);
      const keep = [...declaredNow];
      for (const { reader } of await store.call<ReaderRow[]>("reader.list")) {
        if (declaredNow.has(reader)) continue;
        if (!absent.has(reader)) absent.set(reader, t);
        if (t - absent.get(reader)! < ABSENT_MS) keep.push(reader);
      }
      const stale = await store.call<string[]>("reader.tidy", { keep, gapsBefore: t - GAP_KEEP_MS });
      for (const id of stale) absent.delete(id);
      if (stale.length) log("events: readers no longer declared were dropped", { readers: stale });
    },

    /**
     * A batch of source events from `module`. Refuses the whole batch with 503 before activation, 403 when it names a connection
     * that isn't the module's, 422 for a body that isn't `{ events }` within the limits, and 429 when the log is behind (nothing
     * claimed, nothing committed). Each envelope the schema refuses is answered by its index; the rest commit together.
     */
    async ingest(module: string, body: unknown): Promise<IngestAnswer> {
      if (!active) throw inactive();
      // A reader declared since the last batch (an apply added a subscription or routine) gets its row, at the tail, before this
      // batch is appended: so a source's first events after the apply (a mailbox's label seeds) are never behind its start.
      const decl = JSON.stringify([modSubs(), routines()]);
      if (decl !== synced) { await api.sync(); synced = decl; }
      const list = (body as { events?: unknown } | null)?.events;
      if (!Array.isArray(list)) throw new EventsError(422, "the body is { events: [...] }");
      if (list.length > BATCH_EVENTS || Buffer.byteLength(JSON.stringify(list)) > BATCH_BYTES) throw new EventsError(422, `a batch holds at most ${BATCH_EVENTS} events and ${BATCH_BYTES} bytes`);
      for (const e of list) { const c = (e as { connection?: unknown } | null)?.connection; if (typeof c === "string" && c) ownerOf(module, c); }
      const results: IngestAnswer["results"] = [];
      const good: { i: number; ev: SourceEvent; body: string }[] = [];
      list.forEach((e, i) => {
        const ev = envelope(e);
        if (typeof ev === "string") { results[i] = { index: i, refused: ev }; return; }
        // One release: history from sources built before the log carried only news (delete next release).
        if ((e as { replay?: unknown }).replay || ev.data?.backfill === true) { results[i] = { id: ev.id, duplicate: true }; return; }
        if (!o.summon?.attests(module, ev.connection)) { delete ev.from_owner; delete ev.to_agent; delete ev.entry; }
        const { connection: _c, ...rest } = ev;
        good.push({ i, ev, body: JSON.stringify(rest) });
      });
      if (results.length) log("events: refused invalid events", { module, n: results.filter(Boolean).length });
      const p = store.pending(), bytes = good.reduce((s, g) => s + g.body.length, 0);
      if (p.events + good.length > QUEUE_EVENTS || p.bytes + bytes > QUEUE_BYTES) throw new EventsError(429, "the event log is behind; try again shortly", RETRY_AFTER_S);
      const t = now();
      // Summons claim in one kernel.db transaction; a source's retry of a lost answer is claimed once (summon_events).
      const claimed = new Set<number>();
      if (o.summon && good.length) {
        db.exec("BEGIN IMMEDIATE");
        try { for (const g of good) if (o.summon.claim(g.ev, t)) claimed.add(g.i); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
      }
      let out: Awaited<ReturnType<EventsDb["append"]>>;
      try {
        out = await store.append(good.map((g) => ({ connection: g.ev.connection, resource: g.ev.resource, id: g.ev.id, object: g.ev.object ?? g.ev.id, kind: g.ev.kind, author: g.ev.author ?? null, bot: g.ev.bot === true, held: claimed.has(g.i) || g.ev.to_agent !== undefined, release: "", body: g.body, at: t })));
      } catch (e) {
        log("events: append failed", { module, err: String((e as Error).message).slice(0, 200) });
        throw new EventsError(503, "the event log couldn't take the batch; try again", RETRY_AFTER_S);
      }
      good.forEach((g, k) => {
        const a = out[k]!;
        results[g.i] = "seq" in a ? { id: g.ev.id, seq: a.seq, ...(claimed.has(g.i) || g.ev.to_agent !== undefined ? { held: true as const } : {}) } : { id: g.ev.id, duplicate: true };
      });
      if (claimed.size) o.summon!.claimed();
      return { results };
    },
    /**
     * An event the summon path held, handed back (its summons was refused, or no open task took a follow-up): appended again
     * unheld under release `reoffer`, once per event however often it is handed back, so routines see it once (a reader already
     * past the original sees it at its new seq). Code readers had the held original and skip it.
     */
    async deliver(ev: SourceEvent): Promise<void> {
      // Before activation the summon pump keeps the hand-back and tries again (its readers don't exist yet).
      if (!active) throw inactive();
      const release = REOFFER;
      const { connection: _c, ...rest } = ev;
      await store.append([{ connection: ev.connection, resource: ev.resource, id: ev.id, object: ev.object ?? ev.id, kind: ev.kind, author: ev.author ?? null, bot: ev.bot === true, held: false, release, body: JSON.stringify(rest), at: now() }]);
    },
    /** A source states the resources the owner approved on its connection; readers are limited to them from their next page. */
    scope(module: string, connection: string, resources: unknown): void {
      ownerOf(module, connection);
      if (resources !== "*" && !(Array.isArray(resources) && resources.length <= 10_000 && resources.every((r) => str(r, 200)))) throw new EventsError(422, "resources is \"*\" or a list of short strings");
      db.prepare("INSERT INTO event_scopes (connection, resources, at) VALUES (?, ?, ?) ON CONFLICT (connection) DO UPDATE SET resources = excluded.resources, at = excluded.at").run(connection, JSON.stringify(resources), now());
    },
    /** The resources a source module should watch on its connection: every reader's on it ("*" for all). */
    resources(module: string, connection: string): string[] {
      ownerOf(module, connection);
      // A routine entry without a selector is the previous setup's shape, carried until this pass's routines are written (paperclip-setup writeGrants): the set would be too narrow, so the source keeps its last one and retries.
      if (Object.values(routines()).some((s) => !s.selector)) throw new EventsError(503, "the routine subscriptions are being republished", INACTIVE_RETRY_S);
      const sels = [...Object.values(routines()).map((s) => s.selector), ...Object.values(modSubs()).flatMap((m) => Object.values(m))];
      const on = sels.filter((s) => s.connection === connection || (s.connection === "*" && (s.connections ?? [connection]).includes(connection)));
      return [...new Set(on.flatMap((s) => (s.resource === "*" ? ["*"] : s.resource.map((r) => r.toLowerCase()))))];
    },
    /**
     * A module's page of the log under its subscription `key` (a connection, or "*"). With no `after`: no events and `next` at the
     * reader's acknowledged cursor (where a fresh one starts). A read with `after` acknowledges `after`. `next` passes what was
     * scanned; `more`: the scan stopped before `tail`. `gap`: rows after `after` were already pruned.
     */
    async log(module: string, key: string, after?: number, limit = PAGE_EVENTS): Promise<{ events: LoggedEvent[]; next: number; gap: boolean; more: boolean; tail: number }> {
      if (!active) throw inactive();
      const r = moduleReader(module, key);
      if (!r) throw new EventsError(403, `${module} doesn't subscribe to ${key.slice(0, 100)}'s events`);
      const { row: cur, reset } = await row(r);
      const { tail, pruned } = await store.call<{ tail: number; pruned: number }>("tail");
      if (after === undefined) return { events: [], next: cur.acked, gap: false, more: cur.acked < tail, tail };
      // A reset by a changed selector or grants starts at the tail: the module's stale `after` can't pull it back before the reset.
      // The fence is the stored reset boundary, not this call's, so a reset by `sync()`/`activate()`/`readers()`, or a retried call
      // after a lost answer, keeps it; an ordinary cursor that a lost answer left behind is not a reset and may read again.
      // A cursor past the tail is not this log's (a legacy router's, or one left by a replaced events.db): it can never catch up.
      // It is reset to the oldest retained row and read forward, with a gap, so events already in the log are not skipped.
      const past = after > tail;
      const start = past ? pruned : after;
      const gap = start < pruned || past;
      // The fence is checked against the effective start, so a past-tail rewind cannot jump back over a selector reset's boundary
      // and deliver events from before the reset. The reset boundary is where the reader resumes.
      const fence = await store.call<number | null | undefined>("meta.get", { k: resetKey(r.id) });
      if ((reset || (typeof fence === "number" && start < fence)) && cur.acked >= pruned) {
        // The reader's own cursor is never moved back: a row recreated after a tidy starts at the tail, and an old fence left
        // behind by the dropped row must not rewind it into events from while its subscription was absent.
        // The answer and the stored cursor are never past the tail, so a past-tail cursor always leaves this state. A fence above the
        // tail sits past every event the log can hold: it can never be acknowledged, so it is dropped, and the cursor resumes at the
        // oldest retained row (a live fence, at or below the tail, still wins). Without a fence, a past-tail cursor resumes there too.
        const stale = typeof fence === "number" && fence > tail;
        if (stale) await store.call("meta.set", { k: resetKey(r.id), v: null });
        const bound = typeof fence === "number" && !stale ? Math.min(fence, tail) : undefined;
        const next = past ? (bound === undefined ? pruned : Math.max(bound, pruned)) : Math.max(Math.min(cur.acked, tail), bound ?? 0);
        if (past) await store.call("reader.put", { reader: r.id, set: { acked: next, gap_at: now(), gap_why: "the cursor was past the log's tail (a legacy cursor); it was reset to the reset boundary", at: now() } });
        return { events: [], next, gap: true, more: false, tail };
      }
      if (past) {
        await store.call("reader.put", { reader: r.id, set: { acked: pruned, gap_at: now(), gap_why: "the cursor was past the log's tail (a legacy cursor); it was reset to the retained start", at: now(), read_at: now() } });
        after = pruned;
      } else {
        // The first read of a row this code created but never used clears a stale `retention` note (one an earlier poll left at the
        // prune boundary; there is no evidence it lost anything). An upgraded row (0) keeps its note: it may be a real gap the upgrade
        // cannot disprove. A real gap this read finds is the note in either case.
        const stale = cur.read_at === null && !gap && cur.gap_why === "retention";
        await store.call("reader.put", { reader: r.id, set: { acked: after, at: now(), read_at: now(), ...(gap ? { gap_at: now(), gap_why: "retention" } : stale ? { gap_at: null, gap_why: null } : {}) } });
      }
      if (typeof fence === "number" && Math.max(after, pruned) >= fence) await store.call("meta.set", { k: resetKey(r.id), v: null });
      const p = await read(r, Math.max(after, pruned), undefined, { events: Math.min(Math.max(1, limit), PAGE_EVENTS), bytes: PAGE_BYTES, scan: WINDOWS * PAGE_SCAN });
      return { events: p.rows.map(logged), next: p.next, gap, more: p.more, tail: p.tail };
    },
    /** The event connections an agent may read (it holds one of each one's `reads` tools): where a module may route an item to it. */
    readable: (agent: string): string[] => evented().filter((c) => reads(agent, c)),
    /** Every declared reader: where it is, when it last read, how many of its events wait (counted within WAITING_SCAN rows). */
    async readers(): Promise<ReaderInfo[]> {
      const out: ReaderInfo[] = [];
      for (const r of declared()) {
        const { row: cur } = await row(r);
        const seen = await store.call<number | undefined>("seen", { connections: r.grants.map((g) => g.connection) });
        const w = await store.call<{ n: number; oldest: number | null; scanned_to: number }>("waiting", pageArgs(r, cur.acked, undefined, WAITING_SCAN, 0, 0));
        // A routine's own state, as Paperclip has it now (unknown when it can't be read): a paused reader's events wait.
        // ignore: a routine that can't be read is unknown
        const st = r.routine ? await o.routine(r.routine.id).catch(() => null) : null;
        const conns = r.grants.map((g) => g.connection);
        out.push({
          reader: r.id, ...(r.module ? { module: r.module } : {}), ...(r.routine ? { routine: r.routine.key, routine_id: r.routine.id, live: r.routine.live } : {}), connection: r.sel.connection,
          ...(seen !== undefined || (cur.gap_at && cur.gap_why !== "retention") ? { seen_at: iso(seen ?? cur.gap_at!) } : {}),
          connections: conns, ...(st !== null ? { paused: st?.status !== "active" } : {}),
          after: cur.acked, read_at: cur.read_at ? iso(cur.read_at) : null, read: cur.read_at !== null && cur.read_at !== 0, unknown: cur.read_at === 0, waiting: w.n, waiting_scanned_to: w.scanned_to, oldest: w.oldest ? iso(w.oldest) : null,
          ...(cur.gap_at ? { gap: { at: iso(cur.gap_at), why: cur.gap_why ?? "" } } : {}), skipped: cur.skipped, skipped_acked: cur.skipped_acked,
        });
      }
      return out;
    },

    /**
     * A routine run's next page (`job.routine`: its routine's compiled key). The run's task holds its range: the one fired into it,
     * else the reader's open range, else a new one cut to the tail now ({ none } when nothing waits). Pages stop at the range's
     * fixed tail or the run's budget (`done`); a page with no events acknowledges what it scanned.
     */
    async range(job: { task: string; agent: string; routine?: string | null; tools?: Record<string, string[]> }, after?: number): Promise<{ events: LoggedEvent[]; next: number; done: boolean; budget_left: { bytes: number; rows: number } } | { none: true }> {
      if (!active) throw inactive();
      let g = await store.call<RangeRow | undefined>("range.byTask", { task: job.task });
      if (g && !["fired", "dispatching"].includes(g.state)) g = undefined;
      const key = g ? g.reader.replace(/^routine:/, "") : job.routine ?? "";
      // A range is read only under the routine it was bound to: this run's own (`job.routine`), never one an update rebound,
      // and never by a job that isn't a routine's (its routine is null).
      if (g && g.reader !== `routine:${job.routine ?? ""}`) throw new EventsError(403, "this run isn't the event routine's");
      const r = key ? routineReader(key, job.tools) : undefined;
      if (!r || r.routine!.agent !== job.agent) throw new EventsError(403, "this run isn't an event routine's");
      // A run admitted before its recipe changed reads under a reader the current config no longer declares: refuse it before
      // `row()`, which on a hash mismatch would move the shared cursor to the tail over events the current routine still reads.
      const current = key ? routineReader(key) : undefined;
      if (!r.grants.length || (current && current.hash !== r.hash)) throw new EventsError(403, "this run's admitted tools no longer reach its routine's events");
      await stillAssigned(r, job.agent);
      const { row: cur } = await row(r);
      if (!g) {
        const live = await store.call<RangeRow | undefined>("range.live", { reader: r.id });
        if (live?.state === "fired" && live.task !== job.task) throw new EventsError(409, "another run of this routine holds its events");
        if (live) g = await store.call<RangeRow>("range.set", { id: live.id, set: { state: "fired", task: job.task, at: now() } });
        else {
          const { tail } = await store.call<{ tail: number }>("tail");
          if (tail <= cur.acked) return { none: true };
          g = await store.call<RangeRow>("range.cut", { id: randomUUID(), reader: r.id, from: cur.acked + 1, to: tail, state: "fired", task: job.task });
        }
      }
      const range = g!;
      const use = spent.get(job.task) ?? { bytes: 0, rows: 0 };
      const left = () => ({ bytes: Math.max(0, RUN_MATCHED_BYTES - use.bytes), rows: Math.max(0, RUN_SCAN_ROWS - use.rows) });
      const from = Math.max(after ?? range.acked, range.acked, range.from_seq - 1);
      if (from >= range.to_seq || !left().bytes || !left().rows) return { events: [], next: Math.max(from, range.acked), done: true, budget_left: left() };
      const p = await read(r, from, range.to_seq, { events: RANGE_PAGE_EVENTS, bytes: RANGE_PAGE_CHARS, scan: left().rows });
      use.bytes += p.matched_bytes; use.rows += p.scanned;
      spent.set(job.task, use);
      await store.call("range.set", { id: range.id, set: { served: Math.max(range.served, p.next) } });
      // A page with nothing of the run's that starts at its acknowledged cursor acknowledges what it scanned (nothing to process).
      if (!p.rows.length && from === range.acked && p.next > range.acked) await store.call("range.ack", { id: range.id, through: p.next });
      return { events: p.rows.map(logged), next: p.next, done: p.next >= range.to_seq || !left().bytes || !left().rows, budget_left: left() };
    },
    /** The run finished every event through `through` (at most what it was served): its range and its reader's cursor move there. */
    async ack(job: { task: string; agent: string; routine?: string | null; tools?: Record<string, string[]> }, through: number): Promise<{ acked: number }> {
      if (!active) throw inactive();
      const g = await store.call<RangeRow | undefined>("range.byTask", { task: job.task });
      if (!g || g.state !== "fired") {
        // Name the range the routine is serving and the cursor offered, so a mismatched ack (a released range, another task's
        // run) says what is wrong instead of only that there is nothing to acknowledge.
        const served = job.routine ? await store.call<RangeRow | undefined>("range.live", { reader: `routine:${job.routine}` }) : undefined;
        const why = g ? `this task's range is ${g.state} (events ${g.from_seq}-${g.to_seq}, served through ${g.served})`
          : served ? `the served range is events ${served.from_seq}-${served.to_seq} through ${served.served}${served.task && served.task !== job.task ? ", held by another task" : ""}`
            : "no range is served for this reader";
        throw new EventsError(409, `this run holds no events to acknowledge: ${why}; it offered through ${through}`);
      }
      // The range must be this run's routine's: a later job on the task (its routine since changed, or a non-routine job whose
      // routine is null) acknowledges nothing that isn't its own.
      if (g.reader !== `routine:${job.routine ?? ""}`) throw new EventsError(403, "this run isn't the event routine's");
      const r = routineReader(g.reader.replace(/^routine:/, ""), job.tools);
      // No live check here: work a run finished is recorded even if its routine was paused or reassigned meanwhile (reads are
      // what that check guards), so it isn't delivered again.
      if (!r || r.routine!.agent !== job.agent) throw new EventsError(403, "this run isn't the routine's");
      if (!Number.isInteger(through) || through > g.served) throw new EventsError(422, `ack at most the last page's next (${g.served})`);
      return { acked: (await store.call<RangeRow>("range.ack", { id: g.id, through })).acked };
    },
    /** Whether this task's run reads events (a range was bound to it): it changes nothing about its agent. */
    bound: async (task: string) => Boolean(await store.call("range.byTask", { task })),
    /** A run cancelled as coalesced or stale gives its range back, no try counted. */
    async release(task: string): Promise<void> {
      const g = await store.call<RangeRow | undefined>("range.byTask", { task });
      if (g?.state === "fired") await store.call("range.set", { id: g.id, set: { state: "open", task: null, at: now() } });
    },
    /** After each append: arms one wake LIVE_DEADLINE_MS out (a fixed deadline, never extended). */
    appended(): void {
      if (armed || closed || !active) return;
      armed = setTimeout(() => { armed = undefined; void api.wake().catch((e: Error) => log("events: wake failed", { err: String(e.message).slice(0, 300) })); }, LIVE_DEADLINE_MS);
      armed.unref?.();
    },
    /** One pass over the live routine readers (never two at once). */
    async wake(): Promise<void> {
      if (waking || !active) return;
      waking = true;
      try {
        for (const s of Object.values(routines())) {
          if (!s.live) continue;
          const r = routineReader(s.key);
          if (!r?.grants.length) continue;
          try { await wakeOne(r); } catch (e) { log("events: wake of a reader failed", { reader: r.id, err: String((e as Error).message).slice(0, 200) }); }
        }
      } finally { waking = false; }
    },
    /**
     * Each fired range whose run ended: Paperclip says its task is terminal (or gone), or kernel.db has no admitted/running job
     * for the task (a task left open after its run's job ended must not hold the range). A job the dispatcher hasn't acknowledged
     * yet may still be retried, and a wake it still holds for the task (queued behind the computer pool, or an armed retry it
     * scheduled before acknowledging the job) keeps the range whichever branch. Both holds are bounded by JOB_GRACE_MS: a task with
     * no job row and no wake until then, so releasing can't double-dispatch, and an ended job nothing settled (its outcome post kept
     * failing, so no ack ever follows) once the grace has run, with the job stopped first so nothing posts or retries into the range.
     * A pending wake is never cut short: an armed retry is bounded by the dispatcher's own retry cap. The grace never releases the
     * no-job-row branch while its task Paperclip shows open: a manual "run now" starts a task with no job row and keeps it open for
     * the whole run, and releasing under it would strand the run's later ack.
     * Then done when acknowledged through its tail; else its remainder is the reader's next range, a try counted only when the
     * run acknowledged nothing, and skipped at RANGE_TRIES. Then readers are synced and live ones woken.
     */
    async sweep(): Promise<void> {
      if (sweeping || !active) return;
      sweeping = true;
      try {
        // The skips already recorded when this sweep began: one skipped by this sweep waits for a later one, so a replay never
        // reopens the range it just gave up on.
        const skipped = await store.call<RangeRow[]>("range.list", { state: "skipped" });
        for (const g of await store.call<RangeRow[]>("range.list", { state: "fired" })) {
          let st: { status: string } | undefined, read = true;
          try { st = await o.issue(g.task!); } catch { read = false; }
          const taskEnded = read && (!st || ["done", "cancelled"].includes(st.status));
          const job = jobState(g.task!);
          // An open task holds its range whatever the job row says: a manual "run now" never gets a job row, so its range must
          // not be called ended under it. Ended only once the run's job is gone and the dispatcher has settled it (or, with no
          // job row at all, once the grace has passed and the task is not open: the pre-admission window where Paperclip may not
          // show the task yet, so a task nothing will close still can't hold the routine's events forever), and no wake for the
          // task is still queued: an unacknowledged job or an armed retry would compete for these events, and a retry the
          // dispatcher scheduled before acknowledging the job is exactly such a pending wake.
          const taskOpen = read && st !== undefined && !taskEnded;
          const late = now() - g.at >= JOB_GRACE_MS;
          // A live job still runs; an ended one settles on the dispatcher's ack, or the grace releases it (a failed outcome post
          // leaves it unsettled forever). A pending wake holds the range: a queued run or an armed retry would claim these events.
          const runEnded = !job.pending && (job.seen ? !job.live && (job.settled || late) : !taskOpen && late);
          if (!taskEnded && !runEnded) continue;
          // A run released past the grace may still be followed (the dispatcher's watcher kept retrying the outcome post): stop it
          // before releasing, so nothing posts or retries into the range another run now holds. A stop that fails is retried on
          // the next sweep: the range is not released under a run that may still post. A task that ended is left to dispatch, which
          // lets a run its own `task_finish` closed finish its final reply.
          if (!taskEnded && late && job.seen && job.id) {
            try {
              o.stop?.(job.id);
              // `stop` ends an admitted job or cancels a running one (settled once its watcher sees it end); an ended job it can't
              // reach is settled here, so the dispatcher's retry sees it acknowledged and posts nothing into the range.
              if (!job.live) o.settle?.(job.id);
            } catch (e) { log("events: a run could not be stopped; the range is held", { reader: g.reader, task: g.task, job: job.id, err: String(e instanceof Error ? e.message : e).slice(0, 200) }); continue; }
          }
          // The awaits above may have overlapped a cancel or a scheduled run rebinding the range: decide on the row as it is now,
          // and only while it is still this task's fired range.
          const fresh = await store.call<RangeRow | undefined>("range.get", { id: g.id });
          if (!fresh || fresh.state !== "fired" || fresh.task !== g.task) continue;
          g.acked = fresh.acked; g.tries = fresh.tries;
          // The run ended but its task didn't: released on the job (or, with no job row, on the grace and a task Paperclip doesn't
          // show as open), not on the task, so a task nothing will close can't hold the routine's events forever.
          if (!taskEnded) log("events: a fired range is released while its task is not known to have ended", { reader: g.reader, task: g.task, seen: job.seen, open: taskOpen, pending: job.pending, settled: job.settled, grace: late });
          spent.delete(g.task!);
          if (g.acked >= g.to_seq) { await store.call("range.set", { id: g.id, set: { state: "done", at: now() } }); continue; }
          const progress = g.acked >= g.from_seq;
          const tries = progress ? 0 : g.tries + 1;
          if (tries >= RANGE_TRIES) {
            const why = `${RANGE_TRIES} runs ended without acknowledging any of events ${g.from_seq}-${g.to_seq}`;
            // The skip keeps what it reached, so the replay pass tells a never-replayed skip (at or below RANGE_TRIES - 1) from one
            // it already replayed (marked RANGE_TRIES + 1 when reopened).
            await store.call("range.set", { id: g.id, set: { tries } });
            await store.call("range.skip", { id: g.id, why });
            log("events: range skipped", { reader: g.reader, from: g.from_seq, to: g.to_seq, why });
            continue;
          }
          await store.call("range.set", { id: g.id, set: { from_seq: progress ? g.acked + 1 : g.from_seq, state: "open", task: null, tries, at: now() } });
        }
        // A skipped range is not lost: with no fired range to serve now, the reader's oldest skip is replayed once. Its try count is
        // kept and one more added (a second failure re-skips at once, not in a loop), so no later sweep reopens it again. One whose
        // events fell past retention has nothing left to replay, so it stays skipped.
        const { pruned } = await store.call<{ pruned: number }>("tail");
        for (const s of [...new Set(skipped.map((g) => g.reader))]) {
          if (await store.call<RangeRow | undefined>("range.live", { reader: s })) continue;
          const g = skipped.filter((x) => x.reader === s && x.to_seq > pruned && x.tries <= RANGE_TRIES).sort((a, b) => a.at - b.at)[0];
          if (!g) continue;
          // The no-live check and the reopen are one store transaction: a wake cutting this reader a new range meanwhile makes the
          // reopen a no-op (the row comes back live), never a second live range. RANGE_TRIES + 1 marks the one replay: a second
          // failure skips it past that, so no later sweep reopens it. A skip an earlier release wrote without its last try (it saved
          // RANGE_TRIES - 1) comes in at or below RANGE_TRIES and is marked here.
          const opened = await store.call<RangeRow | null>("range.reopen", { id: g.id, tries: RANGE_TRIES + 1 });
          if (opened?.state === "open") log("events: a skipped range is replayed", { reader: g.reader, from: g.from_seq, to: g.to_seq, tries: g.tries });
        }
        await api.sync();
      } finally { sweeping = false; }
      await api.wake();
    },
    close(): void { closed = true; if (armed) clearTimeout(armed); armed = undefined; },
  };
  return api;
}
export type Events = ReturnType<typeof createEvents>;
