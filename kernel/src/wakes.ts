// The wake inbox: every reason to run an agent on a task is one durable row in kernel.db, written by
// one per-task scan. The reconcile poll reads what changed in each company since its cursor (one paged list) into the issue
// mirror, then scans every open task of the polled agents from that mirror, reading a task's comments only when it changed; a
// Paperclip event (the paperclip-events plugin, at most once and with duplicates) scans its one task sooner, merged per task.
// Scans of one task never overlap (`lane`). A dispatcher (role kernel.jobs) claims rows and
// turns them into jobs; admission binds `job` (unique, so a wake starts at most one job).
// Keys (never Paperclip's eventId): comment:<commentId>, issue:<issueId>:<updatedAt> (assigned or moved to todo),
// routine-run:<issueId> (a routine run's new task, cause routine:<key>: the routine's compiled key, so admission applies its own
// model; dispatch folds a run into an earlier open one of its routine, and cancels overtaken blocked ones), reopen:<issueId>:<statusVersion> (a comment reopened a finished task),
// wake_at:<module>.<id> (a module's scheduled wake, due at `until`), wait:<issueId>:<until> (an agent's own wait, idle.ts; re-keyed `:due` when idle.ts makes it due early),
// idle:<issueId>:<since> (the idle sweep's nudge, idle.ts), unblocked:<issueId>:<closure> (a blocked task whose first-class
// blockers (blockedBy) are all done, cancelled or deleted: the poll moves it to todo with one tagged notice, then files
// this wake).
// Polled agents: those the modules that claim wakes dispatch (compile's `dispatches`); a module joins on its first claim.
// So nothing is polled until a dispatcher claims, and an agent's first scan only wakes for comments after its dispatcher
// joined or its own last word on the task, whichever is later.
import { randomBytes } from "node:crypto";
import { sha256 } from "./http.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Api } from "./channels.ts";
import { inTx, iso, strictFact } from "./factlog.ts";
import type { FactRow, Facts } from "./facts.ts";
import type { Outcomes } from "./outcomes.ts";
import { mentionedRepos } from "./boxes.ts";
import { agentPaused } from "../sdk/src/agent-paused.ts";
import { CONTINUITY_MS, decisionText, pickMember, weightsOf, type Candidate, type Weights } from "./team-routing.ts";
import { ensureColumns } from "./schema.ts";
import { maxOf } from "./extent.ts";

/** A comment the kernel posted for a job (outcomes.ts): it never wakes anyone. */
export const SELF_TAG = /<!-- aidenhq:job=/;
/** A system note: shown on the task, nobody's words, never a wake (dispatch thread.ts reads it the same way). */
export const SYSTEM_NOTE = "<!-- aidenhq-notice -->";
/** Marks a "Still running" notice (writes.ts waitOf): informational, so it wakes its agent only when no wait of its own is armed. */
export const WAIT_NOTICE = "<!-- aidenhq-wait-notice -->";
/** The notice's own footer: the marker ends the comment (before the sender's tag), so quoted or fenced text never matches. */
const WAIT_FOOTER = new RegExp(`${WAIT_NOTICE}\\s*(<!-- aidenhq-kernel-notice:\\w+ -->\\s*)?$`);
const OPEN = "todo,in_progress,in_review";
const LIVE = "('admitted','running')";
/** A task unchanged since its comments were last read whole has them read again at least this often anyway. */
const READ_EVERY_MS = 10 * 60_000;
/** The state a comment read covers: a new comment moves the task's updatedAt (and its lastActivityAt). */
/** Up to half of READ_EVERY_MS more per task (fixed by its id), so the refreshes of tasks first seen together spread out. */
const jitter = (id: string) => parseInt(sha256(id).slice(0, 8), 16) % (READ_EVERY_MS / 2);
const stampOf = (i: { updatedAt?: string; lastActivityAt?: string }) => `${i.updatedAt ?? ""}|${i.lastActivityAt ?? ""}`;
/** A claimed row with no job comes back to its claimer after this (a dispatcher crash, a busy admission). */
export const LEASE_MS = 60_000;

const DDL = `CREATE TABLE IF NOT EXISTS wakes (key TEXT PRIMARY KEY, task TEXT NOT NULL, agent TEXT NOT NULL, cause TEXT NOT NULL,
  at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open', claimed_by TEXT, job TEXT UNIQUE, until INTEGER);
CREATE INDEX IF NOT EXISTS wakes_task ON wakes (task, state);
CREATE TABLE IF NOT EXISTS wake_tasks (task TEXT PRIMARY KEY, agent TEXT, status TEXT, comment TEXT);
CREATE TABLE IF NOT EXISTS wake_dispatchers (module TEXT PRIMARY KEY, since INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS dispatch_since (agent TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS team_routes (task TEXT PRIMARY KEY, team TEXT NOT NULL, member TEXT, repos TEXT NOT NULL, at INTEGER NOT NULL,
  state TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, record TEXT NOT NULL DEFAULT '', snapshot TEXT);
CREATE TABLE IF NOT EXISTS chat_reopen (task TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wake_first (task TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wake_cursor (company TEXT PRIMARY KEY, since TEXT NOT NULL, floor INTEGER NOT NULL, full_at INTEGER NOT NULL DEFAULT 0, after TEXT, after_at INTEGER);`;
/** What a decision was made from (team_routes.snapshot): the learning loop replays it with other weights or repos (routing-tune.ts). */
export type RouteSnapshot = { weights: Weights; candidates: Candidate[] };
/**
 * The rows a pass can start now, in claim's order: open and due, or a claim whose lease ran out with no job. `claimPass` and
 * `/v1/work`'s waiting set read this one query, so the two can't disagree on what is startable. Priority (a summon's task
 * first) is applied by the caller: it changes which task goes first, never which rows are startable.
 */
export function startableWakes(db: DatabaseSync, t: number): (Wake & { claimed: number })[] {
  // A hold parks its task until its release: no other wake due inside that window may start the held agent early. A timer
  // after the release is kept, as idle.ts's park keeps one. A kernel still starting has no hold table yet.
  const holds = new Map<string, number>();
  try {
    for (const h of db.prepare("SELECT task, until FROM wait_holds").all() as { task: string; until: number }[]) holds.set(h.task, h.until); // as: wait_holds rows, read by the DDL idle.ts declares
  } catch { /* ignore: the hold table isn't made yet (a kernel still starting) */ }
  return (db.prepare(`SELECT *, state = 'claimed' AS claimed FROM wakes
      WHERE (state = 'open' AND (until IS NULL OR until <= ?)) OR (state = 'claimed' AND job IS NULL AND until <= ?)
      ORDER BY state = 'claimed', at, key`).all(t, t) as unknown as (Wake & { claimed: number })[]) // as: wakes rows, read by the columns the DDL declares
    .filter((w) => {
      if (w.key.startsWith("hold:")) return true;
      const until = holds.get(w.task);
      return until === undefined || (w.until !== null && w.until > until);
    });
}
/** The tasks whose starter a dispatcher is holding right now (claimed, no job, still leased): a later wake of theirs waits for it. */
export function leasedTasks(db: DatabaseSync, t: number): Set<string> {
  return new Set((db.prepare("SELECT DISTINCT task FROM wakes WHERE state = 'claimed' AND job IS NULL AND until > ?").all(t) as { task: string }[]).map((r) => r.task));
}

/** A grants-table entry as the router reads it (compile's grantEntry): a team record lists its members; a member names its record. */
type TeamGrant = { key?: string; max_parallel?: number; team?: { name: string; members: string[]; weights?: Partial<Weights> }; member_of?: string; repos?: string[] };

/**
 * A wake notice: a labelled comment on the task, posted as the owner, which wakes its agent (asker.tell's open-parent path and
 * the team router's blocked path). A closed task hears nothing (a comment would reopen it).
 *
 * `id` is the producer's key for the notice: with one, the comment also carries `<!-- aidenhq-wake-id:<id> -->` and the task's
 * thread is read first, so a notice filed again (a retry after the send's answer was lost) posts nothing when its comment is
 * already there. The plain `WAKE_NOTICE` tag stays whole beside it, so every reader of a wake notice is unaffected. Without an
 * id it posts every time, as the kernel's own notices (escalate, outcomes) always have.
 */
export async function wakeNotice(owner: Api, task: string, text: string, id?: string): Promise<"posted" | "closed" | "missing" | "duplicate"> {
  // The control plane offers no idempotency key on a comment, so a notice's dedupe is a read of its marker and then a post. Two
  // sends of the same notice that overlapped (a producer's retry racing its first request, a restarted dispatcher) would both
  // read no marker and both post. One kernel process is the only writer of wake notices, so notices with a key are chained here,
  // per key: a second send waits for the first and then reads its marker back, and sees a duplicate.
  if (!id) return postNotice(owner, task, text);
  const key = `${task}\n${id}`;
  const prior = inFlight.get(key) ?? Promise.resolve();
  // ignore: a failed earlier notice doesn't stop this one
  const run = prior.catch(() => {}).then(() => postNotice(owner, task, text, id));
  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key);
  }
}

/** Wake notices with a producer key that are being posted now, so the next send of one waits for this one (`wakeNotice`). */
const inFlight = new Map<string, Promise<"posted" | "closed" | "missing" | "duplicate">>();

async function postNotice(owner: Api, task: string, text: string, id?: string): Promise<"posted" | "closed" | "missing" | "duplicate"> {
  const issue = await owner("GET", `/api/issues/${encodeURIComponent(task)}`);
  // Only a 404 says the task is gone. Anything else (a 5xx, a timeout) says nothing about it, and `missing` would be read as "no
  // task" by the producer, whose fallback is the owner: a transient read would alert the owner over a task that is still there.
  if (issue.status === 404) return "missing";
  if (issue.status !== 200) throw Object.assign(new Error(`the control plane answered ${issue.status} reading the task`), { status: 502 });
  const mark = id ? `<!-- aidenhq-wake-id:${id} -->` : "<!-- aidenhq-wake -->";
  if (id) {
    // Its own marker, read back from the task's thread: the control plane offers no comment idempotency key, so this is the only
    // way a second send of the same notice is known to be a second send. Read before the status is judged: a notice that already
    // landed is a duplicate even if its task has closed since, and a producer told "closed" would alert the owner for nothing.
    // A read that failed says nothing either way, so it is retried (502) rather than posting blind and waking the agent twice.
    const h = await owner("GET", `/api/issues/${encodeURIComponent(issue.json.id)}/comments`);
    if (h.status !== 200) throw Object.assign(new Error(`the control plane answered ${h.status} reading the task's thread`), { status: 502 });
    const seen = h.json as Comment[] | { comments?: Comment[] };
    const list = Array.isArray(seen) ? seen : seen?.comments ?? [];
    if (list.some((c) => !c.deletedAt && String(c.body ?? "").includes(mark))) return "duplicate";
  }
  if (["done", "cancelled"].includes(issue.json.status)) return "closed";
  const body = `[wake] ${text}\n\n<!-- aidenhq-wake -->${id ? `\n${mark}` : ""}`;
  const c = await owner("POST", `/api/issues/${encodeURIComponent(issue.json.id)}/comments`, { body });
  if (c.status >= 300) throw Object.assign(new Error(`the control plane answered ${c.status}`), { status: 502 });
  return "posted";
}

export interface Wake { key: string; task: string; agent: string; cause: string; at: number; state: string; claimed_by: string | null; job: string | null; until: number | null }
type Issue = { id: string; identifier?: string; title?: string; lastActivityAt?: string; description?: string | null; parentId?: string | null; status?: string; assigneeAgentId?: string | null; assigneeUserId?: string | null; labels?: { name?: string }[]; updatedAt?: string; createdAt?: string; statusVersion?: number; completedAt?: string | null; cancelledAt?: string | null; blockedBy?: { id: string; identifier?: string | null; status: string }[]; originKind?: string | null; originId?: string | null; companyId?: string; createdByAgentId?: string | null };
type Comment = { id: string; body?: string; authorAgentId?: string | null; authorUserId?: string | null; createdAt?: string; deletedAt?: string | null };
type Log = (msg: string, f?: Record<string, unknown>) => void;
const ms = (t?: string) => (t ? Date.parse(t) || 0 : 0);
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

export function createWakes({ db, owner, post, dispatches, containers = () => new Set(), routineKey = () => undefined, grants = () => ({}), knownRepo = () => false, tellBlocked = async () => {}, facts, log = () => {}, now = Date.now, debounceMs = 200 }: {
  /** How long a task's events are gathered before its one scan (duplicates and echoes of a burst merge into it). */
  debounceMs?: number;
  /** Flow's fact log (facts.ts): task changes the scan sees, and each wake's opening, binding and dropping. */
  facts?: Facts;
  db: DatabaseSync;
  /** The control plane as the owner (only reads). */
  owner: Api;
  /** Writes as the task's agent (outcomes.ts): notes, and a routine run a dispatcher cancels. */
  post: Outcomes["post"];
  /** Whether a module dispatches an agent (jobs.ts dispatchesFrom), and the agents it dispatches (ids). */
  dispatches: { may: (module: string, agent: string) => boolean; agents: (module: string) => string[] };
  /**
   * The log tasks setup makes and an agent holds (grants review_log, chat_task, fleet_issues), by id or
   * identifier: written to by many, they wake nobody (the chat lane answers a chat task's words itself).
   */
  containers?: () => Set<string>;
  /** A Paperclip routine's compiled key (grants `routine_keys`, setup): none for a routine setup didn't make. */
  routineKey?: (routine: string) => string | undefined;
  /** The grants table's agents by id: teams and members (team routing). */
  grants?: () => Record<string, TeamGrant | undefined>;
  /** Whether a repo (owner/name, lower case) is one the instance's code hosts have: a task's text names only those for routing. */
  knownRepo?: (repo: string) => boolean;
  /** A team task no member can take, blocked: whoever delegated it hears why (its open parent's wake notice, else the owner). */
  tellBlocked?: (task: Issue, text: string) => Promise<void>;
  log?: Log; now?: () => number;
}) {
  db.exec(DDL);
  // What the task facts last recorded of each task (task_facts_seen: its holder, status and blockers, and when): their own cursor,
  // apart from wake_tasks, so a change the kernel observes at once (observe) records its facts and never swallows the wake the scan
  // files from that same change. Born from wake_tasks when it first appears.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'task_facts_seen'").get()) {
    db.exec("CREATE TABLE task_facts_seen (task TEXT PRIMARY KEY, holder TEXT, status TEXT, blocked TEXT, at INTEGER NOT NULL DEFAULT 0)");
    db.exec("INSERT INTO task_facts_seen (task, holder, status, blocked) SELECT task, CASE WHEN agent IS NULL THEN NULL ELSE 'agent:' || agent END, status, NULL FROM wake_tasks");
  }
  // The issue mirror (task_facts_seen beside its facts cursor): what Paperclip last reported of each task, written with the task's
  // facts (the poll's change list, the full listing, events and the kernel's own writes). `issue` is the row the poll scans from
  // (no description); identifier, title, parent and updated_at serve the board's batch reads (GET /v1/tasks/issues).
  ensureColumns(db, "task_facts_seen", { identifier: "TEXT", title: "TEXT", parent: "TEXT", updated_at: "TEXT", issue: "TEXT" });
  db.exec("CREATE INDEX IF NOT EXISTS task_facts_seen_identifier ON task_facts_seen (identifier)");
  ensureColumns(db, "team_routes", { snapshot: "TEXT" });
  // What the scan last saw of a task (wake_tasks): `blocked` its blocker ids, and `polled` whether the wake logic has run on it
  // (a row made only to diff the task's facts, for a task nobody polls, is not a first sight's cursor).
  ensureColumns(db, "wake_tasks", {
    blocked: "TEXT",
    // The names its blockers had when last seen, and the verdict one issue read reached for each id, held for the live-list state
    // it was read in: `blocked_deleted` (a 404, id → `listed`/`absent`) and `blocked_exists` (a 200, the same shape). An id costs
    // one read per state change, so a blocker that sits unresolved costs one GET in total and the steady-state poll issues none.
    blocked_names: "TEXT",
    blocked_deleted: "TEXT",
    blocked_exists: "TEXT",
    polled: "INTEGER NOT NULL DEFAULT 1",
    // The state whose comments the scan last read whole (`seen_stamp`: its updatedAt|lastActivityAt) and when (`read_at`): a scan of
    // a task unchanged since then reads no comments. The comment cursor stays the authority over what was consumed.
    seen_stamp: "TEXT",
    read_at: "INTEGER",
  });
  // When a row was last claimed (`claimed_at`): the dispatcher reads the task's thread after it claims, so the job a wake starts
  // covers what happened before its claim, not before its spawn (a box start or a clone can take minutes).
  ensureColumns(db, "wakes", { claimed_at: "INTEGER" });
  // An unblock half done (unblock): its blocker relations cleared, its move to todo not yet written.
  db.exec("CREATE TABLE IF NOT EXISTS unblocking (task TEXT PRIMARY KEY, closure TEXT NOT NULL, line TEXT NOT NULL)");
  const q = (sql: string) => db.prepare(sql);
  // Strict: every fact here is written in the move it describes, which fails with it.
  const fact = facts ? strictFact(facts) : () => {};
  const keyOf = (agent: string | null | undefined) => (agent ? grants()[agent]?.key ?? agent : null);
  // A claim waiting for work (`claimWait`) is rung when a row opens or a live job ends: the next claim runs at once.
  const bells = new Set<() => void>();
  const ring = () => { for (const b of [...bells]) b(); };
  const insert = (key: string, task: string, agent: string, cause: string, at: number, until: number | null = null, author = "unknown") => {
    const opened = inTx(db, "wake_open", () => {
      const r = q("INSERT OR IGNORE INTO wakes (key, task, agent, cause, at, until) VALUES (?, ?, ?, ?, ?, ?)").run(key, task, agent, cause, at, until);
      if (r.changes) fact({ type: "wake.opened", subject: `wake:${key}`, version: "opened", at: iso(at), actor: author, task, data: { cause, author } });
      return r.changes > 0;
    });
    if (opened) { log("wake", { key, task, cause }); ring(); }
    return opened;
  };
  /**
   * A routine run's dropped wake comes back: dispatch drops a 4xx for good (the 403 on the routine read), and without a
   * re-arm the run then sits in `todo` with no job until someone writes its status. Only a dropped row moves; open, claimed,
   * delivered and done rows stay as they are, so a run still gets exactly one job.
   */
  const rearmRoutine = (key: string, task: string, agent: string, cause: string, author: string) => {
    const t = now();
    const reopened = inTx(db, "wake_rearm", () => {
      const r = q("UPDATE wakes SET state = 'open', agent = ?, cause = ?, claimed_by = NULL, job = NULL, until = NULL, at = ? WHERE key = ? AND task = ? AND state = 'dropped'").run(agent, cause, t, key, task);
      if (r.changes) fact({ type: "wake.opened", subject: `wake:${key}`, version: `reopened@${t}`, at: iso(t), actor: author, task, data: { cause, author } });
      return r.changes > 0;
    });
    if (reopened) { log("wake reopened", { key, task }); ring(); }
  };
  const dropped = (w: { key: string; task: string }, why: string) => fact({ type: "wake.dropped", subject: `wake:${w.key}`, version: "dropped", at: iso(now()), actor: "kernel", task: w.task, data: { why: why.slice(0, 200) } });
  /** A comment a job consumed (its prompt, or its live input, carried it): bound to that job, as admission binds a starter. */
  const covered = (w: { key: string; task: string }, job: string) => fact({ type: "wake.bound", subject: `wake:${w.key}`, version: `bound:${job}`, at: iso(now()), actor: "kernel", task: w.task, data: { job } });
  /** Whether idle.ts holds this task for the Fleet Steward: its own wake is the one that releases it, never a comment or a dependency. */
  const onHold = (task: string) => { try { return Boolean(q("SELECT 1 AS x FROM wait_holds WHERE task = ?").get(task)); } catch { return false; } };
  /**
   * A held task whose assignee changed: its hold wake and row name the new holder, or the release run would wake the old one,
   * whom admission refuses (idle.ts's row).
   */
  const rehomeHold = (task: string, agent: string) => {
    if (!agent) return;
    for (const w of q("SELECT key FROM wakes WHERE task = ? AND key LIKE 'hold:%' AND (state = 'open' OR (state = 'claimed' AND job IS NULL)) AND agent <> ?").all(task, agent) as { key: string }[]) {
      q("UPDATE wakes SET agent = ? WHERE key = ?").run(agent, w.key);
      fact({ type: "wake.rehomed", subject: `wake:${w.key}`, version: "rehomed", at: iso(now()), actor: "kernel", task, data: { agent } });
    }
    try { q("UPDATE wait_holds SET agent = ? WHERE task = ?").run(agent, task); } catch { /* ignore: the hold table isn't made yet (a kernel still starting) */ }
  };
  const blockedKey = (i: Issue) => (i.blockedBy ? i.blockedBy.map((b) => b.id).sort().join(",") : null);
  /** A read's verdict for a blocker id: `listed` or `absent`, the live list at the time it was read. */
  type Verdicts = Record<string, "listed" | "absent">;
  /** The verdicts one issue read reached, id → the list state it was read in. Tolerates the plain arrays older rows hold. */
  const verdicts = (v: string | null | undefined): Verdicts => {
    try {
      const raw: unknown = v ? JSON.parse(v) : null;
      if (Array.isArray(raw)) return Object.fromEntries(raw.filter((x): x is string => typeof x === "string").map((id) => [id, "absent" as const]));
      if (raw && typeof raw === "object") return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, "listed" | "absent"] => e[1] === "listed" || e[1] === "absent")) as Verdicts;
    // ignore: an unreadable file is an empty set
    } catch {}
    return {};
  };
  /** The ids whose verdict holds for this live list: each read is evidence only for the state it was read in. */
  const held = (v: Verdicts, live: Set<string>) => Object.keys(v).filter((id) => (v[id] === "listed") === live.has(id));
  /**
   * What a scan writes of a task's blockers, scoped to its current blocked period: the ids it had (`blocked`), their names,
   * and the verdicts one issue read reached (`blocked_deleted` on a 404, `blocked_exists` on a 200), kept until `unblock()`
   * releases the task. The live list is added, never replaces them, so an id that went is still known. A row that leaves
   * `blocked`, or enters it from outside, starts with this period's list only: a completed blocker on a todo task, or an
   * earlier period, is never mistaken for a deletion. A list row may leave `blockedBy` out: then it says nothing and the row
   * keeps exactly what it has, including nothing.
   */
  const memory = (seen: { status: string | null; blocked: string | null; blocked_names: string | null; blocked_deleted: string | null; blocked_exists: string | null } | undefined, status: string, issue: Issue) => {
    // A done or cancelled task is before `blocked`, whatever its row still says.
    const carried = status === "blocked" && seen?.status === "blocked";
    if (status !== "blocked") return { blocked: null, names: null, deleted: null, exists: null };
    if (!Array.isArray(issue.blockedBy)) return { blocked: carried ? seen!.blocked : null, names: carried ? seen!.blocked_names : null, deleted: carried ? seen!.blocked_deleted : null, exists: carried ? seen!.blocked_exists : null };
    const ids = new Set((carried ? (seen?.blocked ?? "").split(",") : []).filter(Boolean));
    for (const b of issue.blockedBy) ids.add(b.id);
    let names: Record<string, string> = {};
    if (carried && seen?.blocked_names) { try { names = JSON.parse(seen.blocked_names) as Record<string, string>; } catch { names = {}; } }
    for (const b of issue.blockedBy) names[b.id] = b.identifier ?? names[b.id] ?? b.id;
    // A verdict is evidence for the list state it was read in, and is carried only while the id stays in it (see `verdicts`).
    const live = new Set(issue.blockedBy.map((b) => b.id));
    const only = (v: string | null | undefined) => { const all = verdicts(v), kept = Object.fromEntries(held(all, live).map((id) => [id, all[id]])); return Object.keys(kept).length ? JSON.stringify(kept) : null; };
    return { blocked: [...ids].join(",") || null, names: Object.keys(names).length ? JSON.stringify(names) : null, deleted: carried ? only(seen?.blocked_deleted) : null, exists: carried ? only(seen?.blocked_exists) : null };
  };

  /**
   * What changed on a task since its facts last said, as facts. Their versions come from Paperclip, so the event
   * path and the poll that see one change record it once. A task with no task.created fact gets one (also one seen before the
   * log had it), with the status and assignee it has (from what its facts last said). `actor`: who Paperclip says did it, else
   * unknown. The holder is the agent, `"owner"` (a user assignee: every admin is the owner) or none. Status, holder and the chat
   * flag are read against the facts themselves, so a fact never written heals on the next look.
   * A chat flag the created fact lacks or that changed later is a `task.labeled` fact, dated at the created one (a flag, never
   * activity). The facts and that cursor move in one transaction.
   */
  const TASK_FACTS = ["task.created", "task.labeled", "task.status_changed", "task.assignee_changed", "task.blocked_changed"];
/** The statuses the pinned recovery sweep scans (idle.ts holds a settled wait out of all of them). */
const SCANNED = new Set(["todo", "in_progress", "in_review"]);
  const lastFacts = (task: string) => facts?.latest(`task:${task}`, TASK_FACTS) ?? new Map<string, FactRow>();
  /** A task's chat flag: its newest task.labeled, else its created fact's (undefined for a created fact older than the flag). */
  const chatOf = (last: Map<string, FactRow>) => { const c = last.get("task.labeled")?.data.chat ?? last.get("task.created")?.data.chat; return typeof c === "boolean" ? c : undefined; };
  /** A chat: the `chat` label when the read has labels, else the chat flag its facts recorded. */
  const isChat = (issue: Issue) => (Array.isArray(issue.labels) ? issue.labels.some((l) => l.name === "chat") : chatOf(lastFacts(issue.id)) === true);
  /**
   * The owner's own word on a task: a person's comment, never an agent's or any kernel-written tag (a kernel notice, a wake
   * notice, a bridge's relay: all posted under the owner's key but not said by them).
   */
  const ownerWord = (c: Comment) => !c.authorAgentId && Boolean(c.authorUserId) && !String(c.body ?? "").includes("<!-- aidenhq");
  /**
   * The issue as its facts need it: a list row may lack the description a first fact reads (a module's markers) or the labels a
   * chat flag reads, so a task with no created fact, or one whose chat flag nobody recorded, is read once whole.
   */
  const whole = async (issue: Issue): Promise<Issue> => {
    if (!facts) return issue;
    const last = lastFacts(issue.id);
    const need = last.has("task.created") ? chatOf(last) === undefined && !Array.isArray(issue.labels) : issue.description === undefined || !Array.isArray(issue.labels);
    if (!need) return issue;
    const r = await owner("GET", `/api/issues/${encodeURIComponent(issue.id)}`);
    return r.status === 200 ? (r.json as Issue) : issue;
  };
  /**
   * An observation older than the mirror's (a list read before an event's newer read was recorded) changes nothing: neither
   * the facts nor the mirror go back to what it saw. Equal is the same state, recorded again harmlessly.
   */
  const stale = (issue: Issue) => {
    const at = (q("SELECT updated_at FROM task_facts_seen WHERE task = ?").get(issue.id) as { updated_at: string | null } | undefined)?.updated_at;
    return Boolean(at && issue.updatedAt && ms(issue.updatedAt) < ms(at));
  };
  const taskFacts = (issue: Issue, source: "live" | "poll", actor: string) => inTx(db, "task_facts", () => { if (!stale(issue)) recordTaskFacts(issue, source, actor); });
  /** One ID-only fact per update stamp Paperclip reports (a title or description edit makes no other fact): what task search follows to know a task changed. */
  const touched = (issue: Issue, source: "live" | "poll", actor: string) => {
    const at = ms(issue.updatedAt);
    if (at) fact({ type: "task.updated", subject: `task:${issue.id}`, task: issue.id, version: iso(at), at: iso(at), actor, source });
  };
  function recordTaskFacts(issue: Issue, source: "live" | "poll", actor: string) {
    const last = lastFacts(issue.id);
    const base = { subject: `task:${issue.id}`, task: issue.id, actor, source };
    const changed = ms(issue.updatedAt) || now();
    // A task a module filed (modtasks.ts: its marker and source, no agent made it) has the module as origin and its source as marker.
    const module = issue.createdByAgentId ? undefined : /<!-- aidenhq-module:([\w-]+) -->/.exec(issue.description ?? "")?.[1];
    const marker = module ? /<!-- source:(\S{1,200}) -->/.exec(issue.description ?? "")?.[1] : undefined;
    const chat = Array.isArray(issue.labels) ? issue.labels.some((l) => l.name === "chat") : undefined;
    const created = last.get("task.created");
    if (!created) fact({ ...base, type: "task.created", version: "created", at: iso(ms(issue.createdAt) || changed), data: { parent: issue.parentId ?? null, identifier: issue.identifier ?? null, chat: Boolean(chat), origin: issue.originKind ?? (module ? `module:${module}` : null), source_marker: issue.originId ?? marker ?? null } });
    else if (chat !== undefined && chatOf(last) !== chat) fact({ ...base, type: "task.labeled", version: `chat:${chat}@${issue.updatedAt ?? changed}`, at: created.at, data: { chat } });
    const status = String(issue.status ?? "");
    const was = str(last.get("task.status_changed")?.data.to);
    // A close is dated by Paperclip's own close time, not the last edit: a task first seen long after it closed is no recent closure.
    const closedAt = ms((status === "done" ? issue.completedAt : status === "cancelled" ? issue.cancelledAt : null) ?? "");
    if (status && was !== status) fact({ ...base, type: "task.status_changed", version: String(issue.statusVersion ?? issue.updatedAt ?? changed), at: iso(closedAt || changed), data: { from: was, to: status } });
    const holder = issue.assigneeAgentId ? `agent:${issue.assigneeAgentId}` : issue.assigneeUserId ? "owner" : null;
    const to = holder ? (holder === "owner" ? holder : keyOf(holder.slice(6))) : null;
    const from = str(last.get("task.assignee_changed")?.data.to);
    if (from !== to) fact({ ...base, type: "task.assignee_changed", version: String(issue.updatedAt ?? changed), at: iso(changed), data: { from, to } });
    const blocked = blockedKey(issue);
    const lastBlocked = last.get("task.blocked_changed")?.data.blocked_by;
    const wasBlocked = Array.isArray(lastBlocked) ? lastBlocked.map(String).sort().join(",") : "";
    if (blocked !== null && blocked !== wasBlocked) fact({ ...base, type: "task.blocked_changed", version: `${blocked}@${issue.updatedAt ?? changed}`, at: iso(changed), data: { blocked_by: blocked ? blocked.split(",") : [] } });
    touched(issue, source, actor);
    mirror(issue, holder, blocked);
  }
  /** The mirror's row (see above), written with the facts (and alone for an old closed task with no facts: its title only). */
  function mirror(issue: Issue, holder = issue.assigneeAgentId ? `agent:${issue.assigneeAgentId}` : issue.assigneeUserId ? "owner" : null, blocked: string | null = null) {
    const row = { id: issue.id, identifier: issue.identifier, title: issue.title, parentId: issue.parentId, status: issue.status, assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
      labels: Array.isArray(issue.labels) ? issue.labels.map((l) => ({ name: l.name })) : undefined, updatedAt: issue.updatedAt, lastActivityAt: issue.lastActivityAt, createdAt: issue.createdAt,
      statusVersion: issue.statusVersion, completedAt: issue.completedAt, cancelledAt: issue.cancelledAt, originKind: issue.originKind, originId: issue.originId, companyId: issue.companyId, createdByAgentId: issue.createdByAgentId };
    q(`INSERT INTO task_facts_seen (task, holder, status, blocked, at, identifier, title, parent, updated_at, issue) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task) DO UPDATE SET holder = excluded.holder, status = excluded.status, blocked = COALESCE(excluded.blocked, blocked), at = excluded.at,
      identifier = COALESCE(excluded.identifier, identifier), title = COALESCE(excluded.title, title), parent = CASE WHEN ? THEN excluded.parent ELSE parent END, updated_at = COALESCE(excluded.updated_at, updated_at), issue = excluded.issue`)
      // A parent the read leaves out is kept; one it reports as null (the task was detached) is cleared.
      .run(issue.id, holder, String(issue.status ?? ""), blocked, now(), issue.identifier ?? null, issue.title ?? null, issue.parentId ?? null, issue.updatedAt ?? null, JSON.stringify(row), issue.parentId !== undefined ? 1 : 0);
  }
  /** The polled agents, each with when its dispatcher joined. */
  const polled = () => {
    const out = new Map<string, number>();
    for (const r of q("SELECT module, since FROM wake_dispatchers ORDER BY since").all() as { module: string; since: number }[]) for (const a of dispatches.agents(r.module)) if (!out.has(a)) out.set(a, r.since);
    return out;
  };
  /** When the inbox took an agent over (dispatch_since): kept from the first time it was polled. */
  const since = (agent: string, joined: number) => {
    q("INSERT OR IGNORE INTO dispatch_since (agent, at) VALUES (?, ?)").run(agent, joined);
    return (q("SELECT at FROM dispatch_since WHERE agent = ?").get(agent) as { at: number }).at;
  };
  // A job with `at`: what it covers, the claim of the wake that started it (its spawn time for a job no claimed wake started).
  const liveJob = (task: string) => q(`SELECT j.id, j.profile, j.agent, COALESCE(w.claimed_at, j.at) AS at FROM jobs j LEFT JOIN wakes w ON w.job = j.id WHERE j.task = ? AND j.state IN ${LIVE} ORDER BY j.at DESC LIMIT 1`).get(task) as { id: string; profile: string | null; agent: string; at: number } | undefined;
  const lastJob = (task: string) => q("SELECT j.id, COALESCE(w.claimed_at, j.at) AS at, w.cause FROM jobs j LEFT JOIN wakes w ON w.job = j.id WHERE j.task = ? ORDER BY j.at DESC LIMIT 1").get(task) as { id: string; at: number; cause: string | null } | undefined;

  /**
   * Ends the open waits of every agent but `keep` (all of them for a task the owner has taken back: `null`): a wait is its
   * agent's. Its park row (idle.ts) goes with it, recorded as resumed, so the next reconcile doesn't restore the status the
   * wait moved the task out of.
   */
  const endOtherWaits = (issue: Issue, keep: string | null) => {
    const rows = (keep
      ? q("SELECT key, task FROM wakes WHERE task = ? AND state = 'open' AND key LIKE 'wait:%' AND agent <> ?").all(issue.id, keep)
      : q("SELECT key, task FROM wakes WHERE task = ? AND state = 'open' AND key LIKE 'wait:%'").all(issue.id)) as { key: string; task: string }[];
    for (const w of rows) {
      q("UPDATE wakes SET state = 'dropped', until = NULL WHERE key = ?").run(w.key);
      dropped(w, "the task changed hands");
      // Its park (idle.ts: the status the wait moved the task out of) goes too, or the next reconcile would put that status back. The
      // table is idle.ts's, made after this inbox.
      try { if (keep) q("DELETE FROM wait_parks WHERE task = ? AND agent <> ?").run(issue.id, keep); else q("DELETE FROM wait_parks WHERE task = ?").run(issue.id); } catch { /* ignore: idle.ts not made yet */ }
      fact({ type: "work.resumed", subject: `wait:${issue.id}`, version: `resumed@${now()}`, at: iso(now()), actor: "kernel", task: issue.id, data: { reason: "reassigned" } });
    }
  };
  /** One task's wakes: new comments past its cursor, and a move to todo (or a first sight of an unstarted todo task). */
  /**
   * `joined`: the polled agents, read once by the caller (a poll's whole pass); `fresh`: read the comments whatever the stamp says
   * (a retry of a reply that needs reading again).
   */
  async function scan(issue: Issue, { reopened = false, source = "live", actor = "unknown", rehome = true, joined: members, fresh = false }: { reopened?: boolean; source?: "live" | "poll"; actor?: string; rehome?: boolean; joined?: Map<string, number>; fresh?: boolean } = {}) {
    const seen = q("SELECT agent, status, comment, blocked, blocked_names, blocked_deleted, blocked_exists, polled, seen_stamp, read_at FROM wake_tasks WHERE task = ?").get(issue.id) as { agent: string | null; status: string | null; comment: string | null; blocked: string | null; blocked_names: string | null; blocked_deleted: string | null; blocked_exists: string | null; polled: number; seen_stamp: string | null; read_at: number | null } | undefined;
    // The task's facts first: a task nobody polls (unassigned, or an agent no dispatcher claims) is recorded too.
    issue = await whole(issue);
    taskFacts(issue, source, actor);
    const box = containers();
    const agent = box.has(issue.id) || (issue.identifier && box.has(issue.identifier)) ? null : issue.assigneeAgentId;
    const joined = agent ? (members ?? polled()).get(agent) : undefined;
    if (!agent || joined === undefined || grants()[agent]?.team) {
      // A task the owner has taken back has no agent to scan, but the outgoing agent's wait is still the outgoing agent's: it
      // ends here as on a transfer between agents, so the owner never inherits its unanswered question (with its park row).
      if (!agent && !issue.assigneeAgentId) endOtherWaits(issue, null);
      const st = String(issue.status ?? ""), mem = memory(seen, st, issue);
      q("INSERT INTO wake_tasks (task, agent, status, blocked, blocked_names, blocked_deleted, blocked_exists, polled) VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(task) DO UPDATE SET agent = excluded.agent, status = excluded.status, blocked = excluded.blocked, blocked_names = excluded.blocked_names, blocked_deleted = excluded.blocked_deleted, blocked_exists = excluded.blocked_exists, polled = 0").run(issue.id, agent ?? null, st, mem.blocked, mem.names, mem.deleted, mem.exists);
      if (agent && joined !== undefined) return serial(() => place(issue, agent));
      return;
    }
    if (grants()[agent]?.member_of) {
      // Re-placed (and scanned under its new member) when it never started on a busy member; the scan that follows a placement
      // runs inside the lock, so it never asks (`rehome`).
      if (rehome && mayMove(issue.id, agent) && await serial(() => move(issue, agent))) return;
      // Its first record names its repos from its text: a mirror row carries no description, so that one is read whole.
      if (issue.description === undefined && !q("SELECT 1 FROM team_routes WHERE task = ?").get(issue.id)) {
        const r = await owner("GET", `/api/issues/${encodeURIComponent(issue.id)}`);
        if (r.status !== 200 || typeof r.json?.id !== "string") throw new Error(`control plane GET issue → ${r.status}`);
        named({ ...issue, description: (r.json as Issue).description ?? null, title: (r.json as Issue).title ?? issue.title }, agent);
      } else named(issue, agent);
    }
    const prev = seen?.polled ? { agent: seen.agent, status: seen.status, comment: seen.comment } : undefined;
    // The comments are read when the task changed since they were last read whole (its updatedAt or lastActivityAt moved: a
    // comment moves both), on first sight, and at least every READ_EVERY_MS; otherwise the cursor's last read stands and
    // everything below that needs no comment (a deferred move, a routine re-arm, a wait) still runs.
    const stamp = stampOf(issue);
    const read = fresh || !prev || seen?.seen_stamp !== stamp || now() - (seen?.read_at ?? 0) >= READ_EVERY_MS + jitter(issue.id);
    let all: Comment[] = [];
    if (read) {
      const path = `/api/issues/${encodeURIComponent(issue.id)}/comments?${prev?.comment ? `order=asc&limit=500&after=${encodeURIComponent(prev.comment)}` : "order=desc&limit=500"}`;
      const r = await owner("GET", path);
      if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`control plane GET comments → ${r.status}`);
      all = (r.json as Comment[]).slice().sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
    }
    // A full page past the cursor may have more behind it: the cursor moves, but the stamp isn't marked read, so the next scan
    // goes on from there at once.
    const drained = read && !(prev?.comment && all.length >= 500);
    // First sight: only what came after the dispatcher joined or the agent's last word on the task.
    const boundary = prev ? 0 : maxOf(all.filter((c) => c.authorAgentId === agent || SELF_TAG.test(c.body ?? "")).map((c) => ms(c.createdAt)), since(agent, joined));
    // Every untagged comment read is a fact (version = its id): the owner's say, an agent's. A comment the kernel wrote carries a
    // tag and is recorded by its writer (cp.ts, outcomes.ts, the owner paths), whose fact names the job: scan never races it. A
    // kernel notice (notices.ts) is posted with the owner's key but is never the owner's word, so it is no task.commented at all
    // (it would end an owner wait).
    for (const c of all) {
      // A comment the owner key posted with a marker (another person's relayed words, FOR_OTHERS; a module's notice) is no account's
    // word: it never answers an owner wait (the same test as a chat reopen, `ownerWord`).
    // A session's timer or wait notice (dispatch's `w-<sha1>` wake id) is the module's, never the owner's word either.
      if (c.deletedAt || /<!-- aidenhq(:(job|op)=|-kernel-notice:|-wake-id:w-[0-9a-f]{40}@)/.test(c.body ?? "")) continue;
      fact({ type: "task.commented", subject: `task:${issue.id}`, version: String(c.id), at: iso(ms(c.createdAt) || now()), actor: c.authorAgentId ? `agent:${keyOf(c.authorAgentId)}` : ownerWord(c) ? `account:${c.authorUserId}` : "unknown", task: issue.id, source, data: { kind: "comment" } });
    }
    // An owner's word on a finished chat reopens it before its wake is filed: admission refuses a wake on a done task, and a
    // comment through any route but the board's chat composer or a channel never reopened it. Only a word said after the close
    // counts (so an unrelated event on a long-done chat reopens nothing), and a cancelled chat stays closed.
    const chat = isChat(issue);
    const closed = (status: unknown) => status === "done" || status === "cancelled";
    /** An owner's own word said after `from` (ms): the only comment that can reopen a finished chat. */
    const ownerWordAfter = (from: number) => all.some((c) => !c.deletedAt && ownerWord(c) && ms(c.createdAt) > from);
    // A chat can close between the read this scan started from and the comment read: the poll listed it open, its job finished it,
    // then the owner replied. A comment at or after that snapshot's own `updatedAt` may not be reflected in its status, so the
    // task is read again before anything is filed from it: consuming the reply on the old open status would file a wake admission
    // then refuses for a done task. A re-read that fails proves nothing either way, so the reply is not consumed on the snapshot:
    // the task goes on the durable retry list and this scan files nothing, leaving the reply for the next read (a poll's window or
    // the retry row below) to judge against a status it actually saw. Filing it on the snapshot's open status is exactly the
    // wake admission then refuses `task-closed`.
    const snapshotAt = ms(issue.updatedAt);
    if (chat && !closed(issue.status) && all.some((c) => !c.deletedAt && ownerWord(c) && ms(c.createdAt) >= snapshotAt)) {
      const r2 = await owner("GET", `/api/issues/${encodeURIComponent(issue.id)}`);
      if (r2.status === 200 && r2.json && typeof r2.json === "object") issue = { ...issue, ...(r2.json as Issue) };
      else {
        q("INSERT INTO chat_reopen (task, at) VALUES (?, ?) ON CONFLICT(task) DO UPDATE SET at = excluded.at").run(issue.id, now());
        log("wake chat status re-read failed", { task: issue.id, status: r2.status });
        return;
      }
    }
    // A comment written after the task's last status change, as the facts saw it: a done status fact the fresh read still
    // reports was recorded when that close was seen, so a reply said after it is newer than the close, whatever clock wrote it.
    const lastStatus = lastFacts(issue.id).get("task.status_changed");
    const changedAt = ms(lastStatus?.at);
    const finishedAt = String(issue.status ?? "") === "done" ? Math.max(ms(issue.completedAt ?? undefined), lastStatus?.data.to === "done" ? changedAt : 0) : 0;
    let reopenedHere = false;
    // What a finished chat's pending reopen (chat_reopen) needs: a word still there to act on.
    const chatWord = String(issue.status ?? "") === "done" && chat && ownerWordAfter(finishedAt);
    // A finished chat with no owner word left to act on (the read found none, or the owner reopened or cancelled it himself) has
    // nothing to retry, so its row goes rather than being re-scanned every poll.
    if (read && !chatWord && q("SELECT 1 FROM chat_reopen WHERE task = ?").get(issue.id)) q("DELETE FROM chat_reopen WHERE task = ?").run(issue.id);
    if (chatWord) {
      // Said before the move: the comment read is a snapshot, and the owner may have cancelled the chat since. Only a task still
      // `done` is reopened (a cancelled chat stays closed), and a read that fails writes nothing.
      const fresh = await owner("GET", `/api/issues/${encodeURIComponent(issue.id)}`);
      if (fresh.status !== 200) {
        // A read that failed says nothing either way: keep the task on the retry list so a transient failure can't strand it.
        q("INSERT INTO chat_reopen (task, at) VALUES (?, ?) ON CONFLICT(task) DO UPDATE SET at = excluded.at").run(issue.id, now());
        log("wake chat reopen read failed", { task: issue.id, status: fresh.status });
        return;
      }
      if (String(fresh.json?.status) !== "done") { issue = { ...issue, ...(fresh.json as Issue) }; q("DELETE FROM chat_reopen WHERE task = ?").run(issue.id); }
      else if (!ownerWordAfter(Math.max(finishedAt, ms((fresh.json as Issue).completedAt ?? undefined), lastStatus?.data.to === "done" ? changedAt : 0))) {
        // The chat closed again after this word: the read is from before that, and the word it carries was already answered by
        // the newer turn. Reopening on it would put the chat in todo with nothing to run, so it stays closed.
        issue = { ...issue, ...(fresh.json as Issue) };
        q("DELETE FROM chat_reopen WHERE task = ?").run(issue.id);
        log("wake chat reopen skipped: a newer close than the reply", { task: issue.id });
      }
      else {
        const p = await owner("PATCH", `/api/issues/${encodeURIComponent(issue.id)}`, { status: "todo" });
        // A failed reopen leaves this scan's cursor where it was and the task on the poll's retry list, so the next scan reads
        // the same comment and tries the move again; filing its wake on the closed task would only be refused.
        if (p.status >= 300) {
          q("INSERT INTO chat_reopen (task, at) VALUES (?, ?) ON CONFLICT(task) DO UPDATE SET at = excluded.at").run(issue.id, now());
          log("wake chat reopen failed", { task: issue.id, status: p.status });
          return;
        }
        // The control plane's PATCH takes no expected status or version (no If-Match; `expectedStatusVersion` only promotes a
        // backlog task), so a close that landed between the read above and this write cannot be refused where it is applied.
        // What is checked is its outcome: a task that is closed again right after the write is not reopened, and nothing is
        // filed for it. A read that fails says nothing and the write's own answer stands.
        const after = await owner("GET", `/api/issues/${encodeURIComponent(issue.id)}`);
        if (after.status === 200 && closed(after.json?.status)) {
          issue = { ...issue, ...(after.json as Issue) };
          if (String(after.json?.status) === "done" && ownerWordAfter(finishedAt)) q("INSERT INTO chat_reopen (task, at) VALUES (?, ?) ON CONFLICT(task) DO UPDATE SET at = excluded.at").run(issue.id, now());
          else q("DELETE FROM chat_reopen WHERE task = ?").run(issue.id);
          log("wake chat reopen lost a race with a close", { task: issue.id, status: after.json?.status });
          return;
        }
        q("DELETE FROM chat_reopen WHERE task = ?").run(issue.id);
        // The issue is the reopened task from here on: its row below records `todo`, so the next scan files no status wake for the
        // move. Its facts are written before the wake it lets start, so task state reads the chat open when its run begins.
        issue = { ...issue, ...(p.json && typeof p.json === "object" ? p.json : {}), status: "todo", updatedAt: typeof p.json?.updatedAt === "string" ? p.json.updatedAt : iso(now()) };
        taskFacts(issue, source, actor);
        reopenedHere = true;
      }
    }
    // The fresh read or the reopen's answer may name another assignee than the one this scan is for (the owner moved the chat
    // while its reply was read, or reopened it under another agent). A wake filed for the old one is refused
    // `task-not-assigned`, and the comment cursor below would pass the reply for nobody: leave the row as it was, and the new
    // assignee's own event or the next poll scans it.
    if (chat && (issue.assigneeAgentId ?? null) !== agent) {
      log("wake scan deferred: the chat moved to another agent", { task: issue.id, from: agent, to: issue.assigneeAgentId ?? null });
      return;
    }
    // A chat reopened here also files the owner's word that reopened it, even when first sight put the comment cursor past
    // it: without that wake the chat would sit open with nothing to run it. A comment the cursor has not passed is filed as on
    // any task, whether or not it reopens the chat: on one that stays closed admission refuses the wake, and dispatch tells the
    // owner rather than passing the words silently. On a closed task only the owner's own word is filed: an agent's or a
    // module's comment there (a grader's verdict on the task it just closed) needs no run and must not reach the owner.
    const stillClosed = closed(issue.status);
    const status = String(issue.status ?? "");
    // A task in `blocked` with an open dependency runs when that closes (the unblock path files its own wake). The owner's own
    // word, such as a hand-off note, stays on the task without a wake now: the unblock's run reads it as their newest words. A
    // notice (a sub-task's question relayed by the kernel) still wakes: it is what tells the delegator the sub-task is stuck.
    // Only a `blocked` task is held: a todo (or in-progress) task with an open blocker is the owner's or an agent's move, which
    // the unblock path never releases (`unblock` returns for a task that is not blocked), so holding it would strand it.
    const held = status === "blocked" && (issue.blockedBy ?? []).some((b) => b.status !== "done" && b.status !== "cancelled");
    let commentFiled = false;
    // An armed wait of the agent's brings it back on its own, and a comment wake would only end it for the agent to arm it again
    // (nearly every "Still running" wake did just that); the notice stays in the thread for the run the wait starts.
    const waiting = () => Boolean(q("SELECT 1 FROM wakes WHERE task = ? AND agent = ? AND (state = 'open' OR (state = 'claimed' AND job IS NULL)) AND key LIKE 'wait:%'").get(issue.id, agent));
    for (const c of all) {
      if (c.deletedAt || c.authorAgentId === agent || SELF_TAG.test(c.body ?? "") || String(c.body ?? "").includes(SYSTEM_NOTE)) continue;
      // A hold is the task's one run to come: a comment wakes nobody until its release (or the held agent's own comment, above).
      if (onHold(issue.id)) continue;
      // A live job of the agent's (a session, or a run still going) reads only its input, never the thread again: the progress
      // notice is passed to it as input. With no live job the due wait's run re-reads the thread, so the notice can wait there.
      if (WAIT_FOOTER.test(String(c.body ?? "")) && waiting() && !liveJob(issue.id)) continue;
      if (stillClosed && !ownerWord(c)) continue;
      if (held && ownerWord(c)) continue;
      if (ms(c.createdAt) <= boundary && !(reopenedHere && ownerWord(c) && ms(c.createdAt) > finishedAt)) continue;
      commentFiled = insert(`comment:${c.id}`, issue.id, agent, "comment", ms(c.createdAt) || now(), null, c.authorAgentId ? `agent:${keyOf(c.authorAgentId)}` : c.authorUserId ? `account:${c.authorUserId}` : "unknown") || commentFiled;
    }
    // Handed to this agent since the scan last saw the task (from the owner, say, while nobody polled it): a wake, even if an
    // earlier job ran on it, and also on a task already in progress.
    const handed = seen !== undefined && (seen.agent ?? null) !== agent;
    const moved = prev ? prev.status !== status || prev.agent !== agent : handed || !lastJob(issue.id);
    // A task whose own wait is armed is the kernel's to settle (idle.ts): its park and restore move the status too, and a
    // status wake filed for one of those moves would start a second job beside the one the wait's wake starts. The wait's own
    // wake is the only thing that dispatches it, also once a dispatcher claimed it and its job is not yet bound (a wait made due
    // by the owner's move to todo: that move must not file a second job beside it).
    // A wait is its agent's: once the task is another agent's (the owner reassigned it) the old wait is over, so it neither holds
    // the new holder's "handed to you" wake back nor wakes the old agent, whom admission would refuse.
    // A Fleet Steward's hold on the task (idle.ts) is not its agent's wait, and the owner's reassignment is theirs: it ends nothing,
    // but the release starts the new holder's run, so the hold's wake follows the task to them.
    if (onHold(issue.id)) rehomeHold(issue.id, agent); else endOtherWaits(issue, agent);
    const armedWait = Boolean(q("SELECT 1 FROM wakes WHERE task = ? AND (state = 'open' OR (state = 'claimed' AND job IS NULL)) AND (key LIKE 'wait:%' OR key LIKE 'hold:%')").get(issue.id));
    // The reopen above files the owner's comment's wake: no second status wake for the move itself. A chat whose comment wake
    // this scan filed is the same case seen from another scan (a concurrent one reopened it): the comment carries the run.
    // A reply already has a wake (another scan filed it while this one read an older cursor): its run is that comment's, not a
    // second status wake for the same move. A chat that went done -> todo is exactly the reopen that reply caused.
    const replyWake = chat && prev?.status === "done" && status === "todo" && Boolean(q("SELECT 1 FROM wakes WHERE task = ? AND key LIKE 'comment:%' AND state IN ('open', 'claimed')").get(issue.id));
    const fileable = !armedWait && !reopenedHere && !(chat && commentFiled) && !replyWake && (status === "todo" || (handed && status === "in_progress")) && (reopened || moved);
    // A move made while a job runs is filed once that job ends: until then the cursor keeps what it last saw (`deferred`).
    const deferred = fileable && Boolean(liveJob(issue.id));
    if (fileable && !deferred) {
      const at = ms(issue.updatedAt) || now();
      if (reopened) insert(`reopen:${issue.id}:${issue.statusVersion ?? issue.updatedAt}`, issue.id, agent, "reopen", at, null, actor);
      else if (!prev && issue.originKind === "routine_execution") {
        const key = routineKey(String(issue.originId ?? ""));
        insert(`routine-run:${issue.id}`, issue.id, agent, key ? `routine:${key}` : "routine", at, null, actor);
      }
      else insert(`issue:${issue.id}:${issue.updatedAt}`, issue.id, agent, prev?.agent === agent ? "status" : "assigned", at, null, actor);
    }
    // A routine run's first sight files its wake above; a wake a dispatcher then drops is re-armed here on the next scan, where
    // without this it waited for an external status write. Only a dropped row moves: open, claimed, delivered and done rows are
    // left alone, so one run still gets exactly one job.
    if (status === "todo" && !reopened && issue.originKind === "routine_execution" && !liveJob(issue.id) && !lastJob(issue.id)) {
      const key = routineKey(String(issue.originId ?? ""));
      rearmRoutine(`routine-run:${issue.id}`, issue.id, agent, key ? `routine:${key}` : "routine", actor);
    }
    const newest = prev?.comment && !all.length ? prev.comment : all.at(-1)?.id ?? null;
    const rowStatus = deferred ? String(prev?.status ?? seen?.status ?? "") : status, mem = memory(seen, rowStatus, issue);
    q("INSERT INTO wake_tasks (task, agent, status, comment, blocked, blocked_names, blocked_deleted, blocked_exists, polled, seen_stamp, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT(task) DO UPDATE SET agent = excluded.agent, status = excluded.status, comment = excluded.comment, blocked = excluded.blocked, blocked_names = excluded.blocked_names, blocked_deleted = excluded.blocked_deleted, blocked_exists = excluded.blocked_exists, polled = 1, seen_stamp = COALESCE(excluded.seen_stamp, seen_stamp), read_at = COALESCE(excluded.read_at, read_at)")
      .run(issue.id, deferred ? (prev?.agent ?? seen?.agent ?? null) : agent, rowStatus, newest, mem.blocked, mem.names, mem.deleted, mem.exists, read ? (drained ? stamp : "") : null, read ? now() : null);
  }

  /**
   * A blocked task whose blockers (first-class, read from the single issue: a list row may leave them out) are all done or
   * cancelled leaves `blocked` for `todo` with one notice naming what closed (the PATCH carries it, tagged: it wakes nobody),
   * and its assignee is woken. Stateless: a task still blocked is simply retried next poll, and the wake key (the closure) files
   * once. Paperclip counts a cancelled blocker as unresolved for a status write, so those relations are cleared first; a 409 is
   * retried once with them all cleared.
   * A blocker that was deleted is gone for good, and a task it held must not stay blocked on it. Paperclip reports that either
   * by dropping the relation or by keeping it with a stale status, and neither proves the blocker went: every id the task had
   * is read once in each list state and the verdict cached against that state. 404: deleted, and the notice names it. 200: the
   * issue exists, so a relation it is missing from was removed on purpose and the task stays blocked; an id that stays listed
   * at 200 is still a real blocker. A verdict is evidence only for the state it was read in, so an id that moves in or out of
   * the live list is judged afresh. The steady-state poll therefore issues no reads. The single-issue read is the authority:
   * if it omits `blockedBy`, nothing is concluded this poll. The ids it had are also the record that tells a task blocked from
   * outside from a task a team route parked with no blockers of its own: only the former is released when its list is empty.
   */
  async function unblock(issue: Issue, agent: string) {
    // A held task is released by its hold's own wake, never a dependency closing while it stands.
    if (onHold(issue.id)) return;
    const r = await owner("GET", `/api/issues/${encodeURIComponent(issue.id)}`);
    if (r.status !== 200) throw new Error(`control plane GET issue → ${r.status}`);
    const task = r.json as Issue;
    // An unblock whose relations were cleared but whose move failed is finished from what it recorded, never stranded.
    const half = q("SELECT closure, line FROM unblocking WHERE task = ?").get(task.id) as { closure: string; line: string } | undefined;
    if (task.status !== "blocked") { if (half) q("DELETE FROM unblocking WHERE task = ?").run(task.id); return; }
    // An omitted relation is not "no blockers": the list row left it out and this read agrees, so nothing is known yet.
    if (!half && !Array.isArray(task.blockedBy)) return;
    const blockers = task.blockedBy ?? [];
    const resolved = (b: { status: string }) => b.status === "done" || b.status === "cancelled";
    const row = q("SELECT blocked, blocked_names, blocked_deleted, blocked_exists FROM wake_tasks WHERE task = ?").get(task.id) as { blocked: string | null; blocked_names: string | null; blocked_deleted: string | null; blocked_exists: string | null } | undefined;
    const parse = <T>(v: string | null | undefined, fallback: T): T => { try { return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } };
    const remembered = (row?.blocked ?? "").split(",").filter(Boolean);
    let names = parse<Record<string, string>>(row?.blocked_names, {});
    const live = new Set(blockers.map((b) => b.id));
    // A read's verdict is evidence only for the list state it was read in (see `verdicts`): a 404 held while the id stays
    // where it was read, a 200 likewise. A verdict for the other state is stale and its id is read afresh.
    const gone = verdicts(row?.blocked_deleted);
    const here = verdicts(row?.blocked_exists);
    const deleted = new Set(held(gone, live));
    const existing = new Set(held(here, live));
    const had = [...new Set([...live, ...remembered, ...Object.keys(gone), ...Object.keys(here)])];
    for (const b of blockers) names[b.id] = b.identifier ?? names[b.id] ?? b.id;
    let failed = false;
    for (const id of had) {
      const b = blockers.find((x) => x.id === id);
      if (b && resolved(b)) continue; // done or cancelled: closed, not deleted
      if (deleted.has(id) || existing.has(id)) continue; // this state's verdict is cached: no read
      const state = live.has(id) ? "listed" as const : "absent" as const;
      const g = await owner("GET", `/api/issues/${encodeURIComponent(id)}`);
      if (g.status === 404) { gone[id] = state; delete here[id]; deleted.add(id); existing.delete(id); }
      else if (g.status === 200) { here[id] = state; delete gone[id]; existing.add(id); deleted.delete(id); }
      else { failed = true; log("wake unblock blocker read failed", { task: task.id, blocker: id, status: g.status }); }
    }
    // A blocker known to exist whose relation went was removed on purpose: forget it, and leave the task blocked.
    const removed = new Set([...existing].filter((id) => !live.has(id)));
    // Kept for the next poll: the ids it had, their names, and each read's verdict. An id whose relation went while the
    // issue still exists is forgotten, verdict included: only a 404 releases a task.
    const settledIds = had.filter((id) => !removed.has(id));
    const settledNames = Object.fromEntries(Object.entries(names).filter(([id]) => settledIds.includes(id)));
    const keptVerdict = (v: Verdicts) => { const kept = Object.fromEntries(settledIds.filter((id) => v[id]).map((id) => [id, v[id]])); return Object.keys(kept).length ? JSON.stringify(kept) : null; };
    const save = () => q("UPDATE wake_tasks SET blocked = ?, blocked_names = ?, blocked_deleted = ?, blocked_exists = ? WHERE task = ?")
      .run(settledIds.join(",") || null, Object.keys(settledNames).length ? JSON.stringify(settledNames) : null, keptVerdict(gone), keptVerdict(here), task.id);
    // A read that failed leaves this poll's conclusion open: memory stays exactly as it was, the read is retried next poll, nothing is released.
    if (failed) return;
    const settled = blockers.every((b) => resolved(b) || deleted.has(b.id));
    if (!half && (!settled || (!blockers.length && !deleted.size))) { save(); return; }
    // An unblock left half done whose task got a new open blocker since: that blocker stands (never cleared by a 409 retry below),
    // and the unblock is over.
    if (half && !settled) { q("DELETE FROM unblocking WHERE task = ?").run(task.id); save(); return; }
    const nameOf = (id: string) => names[id] ?? id;
    const closed = blockers.filter((b) => resolved(b));
    const deletedIds = [...deleted].sort();
    const closure = half?.closure ?? [...closed.map((b) => `${b.id}:${b.status}`), ...deletedIds.map((id) => `${id}:deleted`)].sort().join(",");
    const line = half?.line ?? [...closed.map((b) => `${b.identifier ?? b.id} closed (${b.status})`), ...deletedIds.map((id) => `${nameOf(id)} (deleted)`)].join(", ") + ".";
    if (!half) q("INSERT OR REPLACE INTO unblocking (task, closure, line) VALUES (?, ?, ?)").run(task.id, closure, line);
    const patch = (b: object) => owner("PATCH", `/api/issues/${encodeURIComponent(task.id)}`, b);
    const ok = (res: { status: number }) => { if (res.status >= 300) throw new Error(`control plane PATCH issue → ${res.status}`); return res; };
    // A cancelled blocker still refuses a status write, and a deleted one no longer has a relation to keep.
    const keep = blockers.filter((b) => b.status !== "cancelled" && !deleted.has(b.id)).map((b) => b.id);
    if (keep.length !== blockers.length) ok(await patch({ blockedByIssueIds: keep }));
    const move = { status: "todo", comment: `Unblocked: ${line}\n\n<!-- aidenhq:job=kernel kind=unblocked -->` };
    let res = await patch(move);
    if (res.status === 409) { ok(await patch({ blockedByIssueIds: [] })); res = await patch(move); }
    ok(res);
    insert(`unblocked:${task.id}:${closure}`, task.id, agent, "unblocked", now(), null, "kernel");
    q("DELETE FROM unblocking WHERE task = ?").run(task.id);
    q("UPDATE wake_tasks SET blocked = NULL, blocked_names = NULL, blocked_deleted = NULL, blocked_exists = NULL WHERE task = ?").run(task.id);
  }

  // ---- Team routing (team-routing.ts picks; this gathers, records and places) ----
  // One decision row per task in team_routes: `placing` (picked, the reassignment not yet confirmed: a retry re-applies the
  // same pick, never re-scores), `placed`, `named` (assigned straight to a member: its delegator's structured choice), or
  // `blocked`. Selection is serialized in this process (`lock`), and a pending placement counts as its member's load.
  // A `placed` task that never had a job, whose member is busy (its max_parallel of live jobs, admission's own test) while
  // another member has a free slot, is scored again when its member's scan sees it (`move`): it goes to another member only if
  // that one scores strictly higher, the task itself counted against nobody. A task that ran a job keeps its member (its
  // session is there), and a `named` one is never moved.
  const OPEN_SET = new Set(OPEN.split(","));
  const tag = `\n\n<!-- aidenhq:job=kernel kind=routed -->`;
  // Only repos a code host has: a branch (fix/x), a path (modules/x) or a library (x/net) shaped like owner/name is no repo.
  const repoText = (i: Issue) => mentionedRepos(`${i.title ?? ""}\n${i.description ?? ""}`).map((r) => r.toLowerCase()).filter((r) => knownRepo(r));
  const keyId = (key: string) => Object.entries(grants()).find(([, g]) => g?.key === key)?.[0];
  /** A task given straight to a member: recorded, so its load and continuity count; a placement it confirms is placed. */
  function named(issue: Issue, member: string) {
    const team = grants()[member]!.member_of!;
    q("INSERT OR IGNORE INTO team_routes (task, team, member, repos, at, state) VALUES (?, ?, ?, ?, ?, 'named')").run(issue.id, team, member, JSON.stringify(repoText(issue)), now());
    q("UPDATE team_routes SET state = 'placed' WHERE task = ? AND member = ? AND state = 'placing'").run(issue.id, member);
  }
  let lock: Promise<unknown> = Promise.resolve();
  // ignore: the lock's tail ignores a failed step; its own caller gets the error
  const serial = <T>(fn: () => Promise<T>) => { const run = lock.then(fn); lock = run.catch(() => {}); return run; };
  const busy = (agent: string) => (q(`SELECT COUNT(*) AS n FROM jobs WHERE agent = ? AND state IN ${LIVE}`).get(agent) as { n: number }).n >= (grants()[agent]?.max_parallel ?? 1);
  /** The members' snapshot (paused, open tasks, whether each finished a task in the repo), read before the decision. */
  async function snapshot(team: TeamGrant, task: string, repos: string[]) {
    const out: { id: string; key: string; g: TeamGrant; paused: boolean; open: Set<string>; done: number }[] = [];
    const since = now() - CONTINUITY_MS;
    for (const key of team.team!.members) {
      const id = keyId(key);
      if (!id) continue;
      const a = await owner("GET", `/api/agents/${encodeURIComponent(id)}`);
      if (a.status !== 200) throw new Error(`control plane GET agent → ${a.status}`);
      // Only the ids are read: the compact view, which Paperclip may answer from its short request cache.
      const l = await owner("GET", `/api/companies/${encodeURIComponent(String(a.json.companyId))}/issues?status=${OPEN}&limit=500&view=compact&assigneeAgentId=${encodeURIComponent(id)}`);
      if (l.status !== 200 || !Array.isArray(l.json)) throw new Error(`control plane GET issues → ${l.status}`);
      // Continuity: whether this member finished a task in one of the task's repos within the window (task status done).
      let done = 0;
      if (repos.length) for (const r of q("SELECT task, repos, done FROM team_routes WHERE member = ? AND at > ? AND task != ? AND state != 'blocked' ORDER BY done DESC").all(id, since, task) as { task: string; repos: string; done: number }[]) {
        if (!(JSON.parse(r.repos) as string[]).some((x) => repos.includes(x))) continue;
        if (!r.done) {
          // Its status as the issue mirror last recorded it (the poll's change list keeps it current).
          if ((q("SELECT status FROM task_facts_seen WHERE task = ?").get(r.task) as { status: string | null } | undefined)?.status === "done") q("UPDATE team_routes SET done = 1 WHERE task = ?").run(r.task);
          else continue;
        }
        done = 1;
        break;
      }
      out.push({ id, key, g: grants()[id] ?? {}, paused: agentPaused(a.json), open: new Set((l.json as Issue[]).map((i) => i.id)), done });
    }
    return out;
  }
  async function place(seen: Issue, teamId: string) {
    // Read again inside the lock: a duplicated event or the poll may have placed it already (and a list row may lack the description).
    const fresh = await owner("GET", `/api/issues/${encodeURIComponent(seen.id)}`);
    if (fresh.status !== 200) throw new Error(`control plane GET issue → ${fresh.status}`);
    const issue = fresh.json as Issue;
    if (issue.assigneeAgentId !== teamId || !OPEN_SET.has(String(issue.status)) || liveJob(issue.id)) return; // a job of the record from before the team finishes first
    const team = grants()[teamId]!;
    let row = q("SELECT member, state FROM team_routes WHERE task = ?").get(issue.id) as { member: string | null; state: string } | undefined;
    // Back on the team after a placement or a block (the delegator re-routed it): decided afresh.
    if (row && row.state !== "placing") { q("DELETE FROM team_routes WHERE task = ?").run(issue.id); row = undefined; }
    if (!row) {
      const repos = repoText(issue);
      const decide = await gather(team, issue.id, repos);
      db.exec("BEGIN IMMEDIATE");
      try {
        const { decision, record, snapshot } = decide();
        q("INSERT INTO team_routes (task, team, member, repos, at, state, record, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(issue.id, String(team.key), decision.pick?.id ?? null, JSON.stringify(repos), now(), decision.pick ? "placing" : "blocked", record, JSON.stringify(snapshot));
        db.exec("COMMIT");
        log("team routed", { task: issue.id, team: team.team!.name, pick: decision.pick?.key ?? null });
        if (!decision.pick) {
          const r = await owner("PATCH", `/api/issues/${encodeURIComponent(issue.id)}`, { status: "blocked", comment: record + tag });
          if (r.status >= 300) throw new Error(`control plane PATCH issue → ${r.status}`);
          await tellBlocked(issue, `**${issue.identifier ?? issue.id} is blocked:** no member of team ${team.team!.name} can take it.\n\n${record}\n\nUnpause a member, or re-route it.`);
          return;
        }
        row = { member: decision.pick.id, state: "placing" };
      } catch (e) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw e;
      }
    }
    const record = (q("SELECT record FROM team_routes WHERE task = ?").get(issue.id) as { record: string }).record;
    const r = await owner("PATCH", `/api/issues/${encodeURIComponent(issue.id)}`, { assigneeAgentId: row.member, comment: record + tag });
    if (r.status >= 300) throw new Error(`control plane PATCH issue → ${r.status}`);
    q("UPDATE team_routes SET state = 'placed' WHERE task = ? AND state = 'placing'").run(issue.id);
    const now2 = await owner("GET", `/api/issues/${encodeURIComponent(issue.id)}`);
    if (now2.status === 200 && now2.json?.assigneeAgentId === row.member) await scan(now2.json as Issue, { rehome: false });
  }
  /**
   * The members' snapshot for a decision on `task`, awaited; the decision itself (synchronous, so it can sit in a transaction)
   * is the returned function. The task counts as nobody's load: it is the one being placed.
   */
  async function gather(team: TeamGrant, task: string, repos: string[], from?: string) {
    const snap = await snapshot(team, task, repos);
    const weights = weightsOf(team.team);
    const revision = sha256(JSON.stringify([team.team, snap.map((m) => [m.key, m.g.repos ?? [], m.g.max_parallel ?? 1])])).slice(0, 12);
    return () => {
      const candidates: Candidate[] = snap.map((m) => {
        const live = new Set((q(`SELECT task FROM jobs WHERE agent = ? AND state IN ${LIVE}`).all(m.id) as { task: string }[]).map((r) => r.task));
        const waiting = new Set([...m.open, ...(q("SELECT task FROM team_routes WHERE member = ? AND state = 'placing'").all(m.id) as { task: string }[]).map((r) => r.task)]);
        for (const t of live) waiting.delete(t);
        waiting.delete(task);
        return { id: m.id, key: m.key, repos: m.g.repos ?? [], maxParallel: m.g.max_parallel ?? 1, paused: m.paused, running: live.size, queued: waiting.size, done: m.done };
      });
      const decision = pickMember({ repos, candidates, weights });
      const record = decisionText({ team: team.team!.name, revision, repos, weights, decision, from });
      const snapshot: RouteSnapshot = { weights, candidates };
      return { decision, record, snapshot };
    };
  }
  /** Whether a member's task is one `move` would score again: placed on it by the router, never run, its member busy, another member free. */
  function mayMove(task: string, member: string) {
    const row = q("SELECT member, state FROM team_routes WHERE task = ?").get(task) as { member: string | null; state: string } | undefined;
    if (row?.state !== "placed" || row.member !== member || lastJob(task) || !busy(member)) return false;
    const team = grants()[member]!.member_of!;
    return Object.entries(grants()).some(([id, g]) => id !== member && g?.member_of === team && !busy(id));
  }
  /** A never-started task on a busy member, scored again (see the state comment above): true when it moved. */
  async function move(seen: Issue, member: string) {
    const fresh = await owner("GET", `/api/issues/${encodeURIComponent(seen.id)}`);
    if (fresh.status !== 200) throw new Error(`control plane GET issue → ${fresh.status}`);
    const issue = fresh.json as Issue;
    if (issue.assigneeAgentId !== member || !OPEN_SET.has(String(issue.status)) || !mayMove(issue.id, member)) return false;
    const teamId = keyId(grants()[member]!.member_of!);
    const team = teamId ? grants()[teamId] : undefined;
    if (!team?.team) return false;
    const repos = repoText(issue);
    const decide = await gather(team, issue.id, repos, String(grants()[member]!.key ?? member));
    if (!mayMove(issue.id, member)) return false; // a job started, or a slot freed, while the snapshot was read
    const { decision, record, snapshot } = decide();
    const here = decision.scored.find((s) => s.id === member);
    if (!decision.pick || !here || decision.pick.id === member || decision.pick.score <= here.score) return false;
    const to = decision.pick.id;
    const r = await owner("PATCH", `/api/issues/${encodeURIComponent(issue.id)}`, { assigneeAgentId: to, comment: record + tag });
    if (r.status >= 300) throw new Error(`control plane PATCH issue → ${r.status}`);
    inTx(db, "team_move", () => {
      q("UPDATE team_routes SET member = ?, repos = ?, at = ?, record = ?, snapshot = ? WHERE task = ?").run(to, JSON.stringify(repos), now(), record, JSON.stringify(snapshot), issue.id);
      // The old member's wakes for it would only be refused at admission (not its task any more).
      for (const w of q("SELECT key, task FROM wakes WHERE task = ? AND agent = ? AND (state = 'open' OR (state = 'claimed' AND job IS NULL))").all(issue.id, member) as { key: string; task: string }[]) {
        q("UPDATE wakes SET state = 'dropped', until = NULL WHERE key = ?").run(w.key);
        dropped(w, "the task was re-routed to another member");
      }
    });
    log("team re-routed", { task: issue.id, team: team.team.name, from: member, to });
    const now2 = await owner("GET", `/api/issues/${encodeURIComponent(issue.id)}`);
    if (now2.status === 200 && now2.json?.assigneeAgentId === to) await scan(now2.json as Issue, { rehome: false });
    return true;
  }

  /** Each polled agent's company (read once: an agent never changes company). */
  const companies = new Map<string, string>();
  /** The wait-park reconcile, once idle.ts has it (it is made after this inbox): a task's own event re-parks a restored wait at
   *  once, so the recovery sweep's tick never gets to see a settled wait in a status it scans. */
  let settleOn: ((issue: Issue) => Promise<unknown>) | undefined;
  /** The reconcile's own pass (idle.ts settle), run after each poll: a wait that just ended is restored at this cadence. */
  let settleEach: (() => Promise<unknown>) | undefined;
  /** The most tasks a poll re-reads one by one (tasks the facts call open that the full listing didn't return), and how long that may take. */
  const RECONCILE_MAX = 100;
  const RECONCILE_MS = 30_000;
  /** A task Paperclip says is gone is cancelled only once it is missing on two passes this far apart (first miss: in memory). */
  const MISSING_MS = 10 * 60_000;
  const missing = new Map<string, number>();

  // ---- Scans of one task never overlap: the poll's, an event's, a retry's. ----
  const lanes = new Map<string, Promise<unknown>>();
  /** `fn` once every earlier scan of `task` has finished (taken at the entry points: a scan re-enters itself through place/move). */
  const lane = <T>(task: string, fn: () => Promise<T>): Promise<T> => {
    const run = (lanes.get(task) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(() => {}, () => {});
    lanes.set(task, tail);
    void tail.then(() => { if (lanes.get(task) === tail) lanes.delete(task); });
    return run;
  };

  // ---- The reconcile: one paged list of each company's changes since its cursor (wake_cursor). ----
  /**
   * `since`: the next pass reads rows updated after it (Paperclip's `updatedSince` is strictly after). It starts at the epoch, so
   * the first pass fills the mirror with every task. `floor`: a finished chat is scanned for a reply only if it changed after
   * it (set once: a first pass over old chats files nothing for words long answered). `full_at`: the last full listing. `after`:
   * where a by-id pass (see changes) cut short resumes ('' from the start), null when the pass goes by time; `after_at`: when
   * that by-id pass began, which its completion moves `since` to (a row it had passed may have changed since).
   */
  const legacyFloor = (() => { try { return (q("SELECT MIN(at) AS at FROM chat_cursor").get() as { at: number | null } | undefined)?.at ?? null; } catch { return null; } })();
  const cursorOf = (company: string) => {
    const row = q("SELECT since, floor, full_at, after, after_at FROM wake_cursor WHERE company = ?").get(company) as { since: string; floor: number; full_at: number; after: string | null; after_at: number | null } | undefined;
    if (row) return row;
    const fresh = { since: iso(0), floor: legacyFloor ?? now() - 10 * 60_000, full_at: 0, after: null as string | null, after_at: null as number | null };
    q("INSERT INTO wake_cursor (company, since, floor, full_at) VALUES (?, ?, ?, 0)").run(company, fresh.since, fresh.floor);
    db.exec("DROP TABLE IF EXISTS chat_cursor"); // its window is the floor now
    return fresh;
  };
  /**
   * One changed row: its facts and mirror row. A finished chat of a polled agent is scanned (an owner's reply on it reopens it); a
   * scan that fails puts it on the retry list (chat_reopen). An old closed task with no facts gets its mirror row only: its title
   * for the board, no history invented for it. Open rows are scanned after the list, from the mirror. False: not recorded.
   */
  async function changed(row: Issue, joined: Map<string, number>, floor: number): Promise<boolean> {
    try {
      const st = String(row.status ?? "");
      if (st === "done" || st === "cancelled") {
        // A closure older than what the mirror holds (a reopen the event path already recorded) changes nothing, the wake cursor included.
        if (stale(row)) return true;
        const holder = row.assigneeAgentId;
        if (st === "done" && holder && joined.has(holder) && ms(row.updatedAt) > floor && isChat(row)) {
          await lane(row.id, () => scan(row, { source: "poll", joined })).catch((e: Error) => {
            q("INSERT INTO chat_reopen (task, at) VALUES (?, ?) ON CONFLICT(task) DO UPDATE SET at = excluded.at").run(row.id, now());
            log("wake scan failed", { task: row.id, err: e.message });
          });
          return true;
        }
        if (facts && !lastFacts(row.id).has("task.created")) { inTx(db, "task_mirror", () => { touched(row, "poll", "unknown"); mirror(row); }); return true; }
        taskFacts(row, "poll", "unknown");
        // A closed task is before `blocked`: its blocker history must not outlive the period it was recorded for.
        q("UPDATE wake_tasks SET status = ?, blocked = NULL, blocked_names = NULL, blocked_deleted = NULL, blocked_exists = NULL WHERE task = ? AND status IS NOT ?").run(st, row.id, st);
        return true;
      }
      taskFacts(await whole(row), "poll", "unknown");
      return true;
    } catch (e) {
      log("wake reconcile failed", { task: row.id, err: (e as Error).message });
      return false;
    }
  }
  /** Rows changed since a pass this far back are read again: a write commits after the time it is stamped with. */
  const OVERLAP_MS = 2 * 60_000;
  const PAGE = 500, PAGES = 25;
  /**
   * Every company's changes since its cursor, paged by id over `updatedSince` (Paperclip sorts `sortField=updated` by last
   * activity, not by the updatedAt it filters on, so only the id order is a stable cursor: a row updated during the pass keeps
   * its place, a deleted one shifts nothing). A pass the page budget cuts short resumes from its last page on the next poll
   * (`after`), its start (`after_at`) held: a complete pass moves `since` to that start, with the overlap, never past a row
   * whose record failed and never backwards.
   */
  async function changes(company: string, joined: Map<string, number>, signal?: AbortSignal) {
    const cur = cursorOf(company), began = cur.after_at ?? now();
    let afterId = cur.after ?? "", complete = false, failedAt: number | undefined;
    for (let page = 0; page < PAGES && !signal?.aborted; page++) {
      const query = new URLSearchParams({ updatedSince: cur.since, sortField: "id", sortDir: "asc", limit: String(PAGE), ...(afterId ? { afterId } : {}) });
      const l = await owner("GET", `/api/companies/${encodeURIComponent(company)}/issues?${query}`);
      if (l.status !== 200 || !Array.isArray(l.json)) { log("wake changes failed", { company, status: l.status }); break; }
      const rows = l.json as Issue[];
      let cut = false;
      for (const row of rows) {
        if (signal?.aborted) { cut = true; break; }
        if (!(await changed(row, joined, cur.floor))) failedAt = Math.min(failedAt ?? Infinity, ms(row.updatedAt));
      }
      if (cut) break;
      if (rows.length < PAGE) { complete = true; break; }
      afterId = rows.at(-1)!.id;
    }
    if (complete) {
      let to = began - OVERLAP_MS;
      if (failedAt !== undefined) to = Math.min(to, failedAt - 1);
      q("UPDATE wake_cursor SET since = ?, after = NULL, after_at = NULL WHERE company = ?").run(iso(Math.max(to, ms(cur.since))), company);
      return;
    }
    // Cut short: resume past the finished pages, or from the start when a row failed (so it is read again).
    q("UPDATE wake_cursor SET after = ?, after_at = ? WHERE company = ?").run(failedAt === undefined ? afterId : "", began, company);
    log("wake changes cut short", { company, after: afterId || null });
  }

  /** How often every open task is listed whole: the backstop for a change the cursor missed, and what "gone" is judged against. */
  const FULL_MS = 10 * 60_000;
  /** Every open, blocked and parked task of a company (paged by id): their facts and mirror rows, and the ids, or undefined when the listing failed. */
  async function listing(company: string, signal?: AbortSignal): Promise<Set<string> | undefined> {
    const ids = new Set<string>();
    let afterId: string | undefined;
    // To the end: the open, blocked and parked tasks are a bounded set, and "gone" needs all of them.
    for (;;) {
      if (signal?.aborted) return undefined;
      const query = new URLSearchParams({ status: `${OPEN},blocked,backlog`, limit: String(PAGE), sortField: "id", sortDir: "asc", ...(afterId ? { afterId } : {}) });
      const l = await owner("GET", `/api/companies/${encodeURIComponent(company)}/issues?${query}`);
      if (l.status !== 200 || !Array.isArray(l.json)) { log("wake reconcile failed", { company, status: l.status }); return undefined; }
      const rows = l.json as Issue[];
      for (const row of rows) {
        ids.add(row.id);
        try { taskFacts(await whole(row), "poll", "unknown"); } catch (e) { log("wake reconcile failed", { task: row.id, err: (e as Error).message }); }
      }
      if (rows.length < PAGE) { q("UPDATE wake_cursor SET full_at = ? WHERE company = ?").run(now(), company); return ids; }
      afterId = rows.at(-1)!.id;
    }
  }
  /** The mirror's row for a task, as the poll scans it. */
  const mirrored = (raw: string | null) => { try { const i = raw ? (JSON.parse(raw) as Issue) : undefined; return i?.id ? i : undefined; } catch { return undefined; } };

  // ---- Events: merged per task for `debounceMs`, then one scan (in the task's lane). ----
  type Pending = { reopened: boolean; actor: string; updatedAt?: string; waiters: ((v: { scanned: boolean }) => void)[]; timer?: ReturnType<typeof setTimeout> };
  const pending = new Map<string, Pending>();
  async function fire(id: string, p: Pending) {
    const out = await lane(id, async () => {
      // Events that came while this one waited for the lane are in it; any that come from here on are the trailing scan's.
      if (pending.get(id) === p) pending.delete(id);
      // A proven duplicate (a redelivery, an echo the scan already saw): this task's comments were read whole at a state at least
      // as new as the event's, so a scan now would find nothing it hasn't.
      if (p.updatedAt && !p.reopened) {
        const at = (q("SELECT seen_stamp FROM wake_tasks WHERE task = ?").get(id) as { seen_stamp: string | null } | undefined)?.seen_stamp?.split("|")[0];
        if (at && ms(at) >= ms(p.updatedAt)) return { scanned: false };
      }
      const r = await owner("GET", `/api/issues/${encodeURIComponent(id)}`);
      if (r.status !== 200 || typeof r.json?.id !== "string") return { scanned: false };
      const issue = r.json as Issue;
      await scan(issue, { reopened: p.reopened, actor: p.actor });
      // A task put back into a status the recovery sweep scans while its own wait is armed is parked again here rather than at
      // the next settle tick: the sweep's tick is 60–90 s and so is the poll, so the poll alone would leave a window in which
      // it can act first (idle.ts).
      if (settleOn && SCANNED.has(String(issue.status))) await settleOn(issue).catch((e: Error) => log("wait settle on event failed", { task: issue.id, err: e.message }));
      return { scanned: true };
    }).catch((e: Error) => { log("wake event scan failed", { task: id, err: e.message }); return { scanned: false }; });
    for (const w of p.waiters) w(out);
  }

  return {
    scan,
    /** Hand the task reconcile to the inbox (idle.ts settleOne): called on a task's own event, before the next settle tick. */
    settleOn: (f: (issue: Issue) => Promise<unknown>) => { settleOn = f; },
    /** Hand the reconcile's whole pass to the inbox (idle.ts settle): run once per poll, after the tasks are scanned. */
    settleEach: (f: () => Promise<unknown>) => { settleEach = f; },
    /**
     * A change the kernel just made through the control plane (cp.ts, the owner proxy): the task's facts at once, from the issue the
     * write returned. No wake: the event and the poll file those, from their own cursor.
     */
    async observe(issue: Issue, actor: string) { taskFacts(issue, "live", actor); },
    /** What the mirror last recorded of a task (its Paperclip status and row), or undefined for a task it has never seen. */
    mirror(task: string): { status: string | null; issue: Issue | undefined; at: number } | undefined {
      const r = q("SELECT status, issue, at FROM task_facts_seen WHERE task = ?").get(task) as { status: string | null; issue: string | null; at: number } | undefined;
      return r ? { status: r.status || null, issue: mirrored(r.issue), at: r.at } : undefined;
    },
    /**
     * The reconcile poll: each company's changes since its cursor into the mirror (and every open task listed whole every
     * FULL_MS); then every open or blocked task of a polled agent, and every task with an armed wait, is scanned from the mirror
     * (a blocked one is released once its blockers closed); wakes whose jobs ended are done; finished chats whose reply needs a
     * retry are read again; and, after a full listing, the tasks the facts call open that it didn't return are read one by one.
     * `signal` (a drain) stops it between tasks.
     */
    async poll(signal?: AbortSignal) {
      try { q(`UPDATE wakes SET state = 'done' WHERE state = 'claimed' AND job IS NOT NULL AND job NOT IN (SELECT id FROM jobs WHERE state IN ${LIVE})`).run(); } catch (e) { log("wake poll failed", { step: "close ended wakes", err: (e as Error).message }); }
      const joined = polled();
      // Every agent's company, polled or not: the mirror serves the board on an install with no dispatcher yet too.
      for (const agent of new Set([...Object.keys(grants()), ...joined.keys()])) {
        if (companies.has(agent) || signal?.aborted) continue;
        try {
          const a = await owner("GET", `/api/agents/${encodeURIComponent(agent)}`);
          if (a.status !== 200 || !a.json?.companyId) throw new Error(`control plane GET agent → ${a.status}`);
          companies.set(agent, String(a.json.companyId));
        } catch (e) { log("wake poll failed", { agent, err: (e as Error).message }); }
      }
      let listed: Set<string> | undefined = new Set<string>();
      const all = [...new Set(companies.values())];
      for (const company of all) {
        if (signal?.aborted) return;
        try { await changes(company, joined, signal); } catch (e) { log("wake changes failed", { company, err: (e as Error).message }); }
      }
      // Every company is listed whole together, so "gone" is judged against all of them at once (the fact log names no company).
      const fullPass = all.some((c) => now() - cursorOf(c).full_at >= FULL_MS);
      if (fullPass) for (const company of all) {
        if (signal?.aborted) return;
        const ids = await listing(company, signal).catch((e: Error) => (log("wake reconcile failed", { company, err: e.message }), undefined));
        if (ids && listed) for (const id of ids) listed.add(id);
        else listed = undefined;
      }
      // Every open or blocked task of a polled agent, and every task whose own wait is armed (parked in backlog: a lost comment
      // event would leave an answer unread until the timed wake), from the mirror the lists just refreshed.
      const waits = new Set((q("SELECT DISTINCT task FROM wakes WHERE state = 'open' AND (key LIKE 'wait:%' OR key LIKE 'hold:%')").all() as { task: string }[]).map((r) => r.task));
      const rows = q(`SELECT task, issue FROM task_facts_seen WHERE issue IS NOT NULL AND (status IN ('todo', 'in_progress', 'in_review', 'blocked')${waits.size ? ` OR task IN (${[...waits].map(() => "?").join(",")})` : ""})`).all(...waits) as { task: string; issue: string }[];
      for (const r of rows) {
        if (signal?.aborted) return;
        const issue = mirrored(r.issue);
        if (!issue) continue;
        const agent = issue.assigneeAgentId;
        const mine = Boolean(agent && joined.has(agent));
        if (!mine && !waits.has(issue.id)) continue;
        await lane(issue.id, async () => {
          // Read again inside the lane: an event scanned while this poll waited may have moved the task on (another assignee, closed).
          const now2 = mirrored((q("SELECT issue FROM task_facts_seen WHERE task = ?").get(issue.id) as { issue: string | null } | undefined)?.issue ?? null);
          if (!now2) return;
          const holder = now2.assigneeAgentId, still = Boolean(holder && joined.has(holder)) && ["todo", "in_progress", "in_review", "blocked"].includes(String(now2.status));
          if (!still && !waits.has(now2.id)) return;
          await scan(now2, { source: "poll", joined }).catch((e: Error) => log("wake scan failed", { task: now2.id, err: e.message }));
          // A blocked task hears its comments too (a sub-task's question to its delegator, which it is blocked on), then is released.
          if (still && now2.status === "blocked") await unblock(now2, holder!).catch((e: Error) => log("wake unblock failed", { task: now2.id, err: e.message }));
        });
      }
      // A reopen the control plane refused, or a finished chat's comment read that failed, waits here until it succeeds: the scan
      // reads its comments again and retries (no wake was filed for it).
      for (const { task } of q("SELECT task FROM chat_reopen ORDER BY at").all() as { task: string }[]) {
        if (signal?.aborted) return;
        await lane(task, async () => {
          const r = await owner("GET", `/api/issues/${encodeURIComponent(task)}`);
          // Gone, or no longer a done chat (the owner cancelled or reopened it himself): there is nothing left to retry.
          if (r.status === 404 || (r.status === 200 && (String(r.json?.status) !== "done" || !isChat(r.json as Issue)))) q("DELETE FROM chat_reopen WHERE task = ?").run(task);
          else if (r.status === 200) await scan(r.json as Issue, { source: "poll", joined, fresh: true });
        }).catch((e: Error) => log("wake scan failed", { task, err: e.message }));
      }
      if (settleEach) await settleEach().catch((e: Error) => log("task wait settle failed", { err: e.message }));
      // A task the facts call open that the full listing didn't return was closed or deleted with its change missed: each is read
      // once, least recently seen first. Gone from Paperclip (404 on two passes ≥ 10 minutes apart) is cancelled, by the kernel.
      if (!facts || !fullPass || !listed) return;
      const until = Date.now() + RECONCILE_MS;
      const seenAt = new Map((q("SELECT task, at FROM task_facts_seen").all() as { task: string; at: number }[]).map((r) => [r.task, r.at]));
      const gone = facts.openTasks().filter((t) => !listed!.has(t)).sort((a, b) => (seenAt.get(a) ?? 0) - (seenAt.get(b) ?? 0) || a.localeCompare(b)).slice(0, RECONCILE_MAX);
      const seen = (task: string) => q("INSERT INTO task_facts_seen (task, at) VALUES (?, ?) ON CONFLICT(task) DO UPDATE SET at = excluded.at").run(task, now());
      for (const task of gone) {
        if (Date.now() > until || signal?.aborted) break;
        try {
          const r = await owner("GET", `/api/issues/${encodeURIComponent(task)}`);
          if (r.status === 404) {
            const first = missing.get(task) ?? (missing.set(task, now()), now());
            if (now() - first < MISSING_MS) { seen(task); continue; }
            missing.delete(task);
            inTx(db, "task_gone", () => {
              fact({ type: "task.status_changed", subject: `task:${task}`, task, version: "missing", at: iso(now()), actor: "kernel", source: "poll", data: { from: str(lastFacts(task).get("task.status_changed")?.data.to), to: "cancelled" } });
              // Gone, not just cancelled: no longer a ref the board can resolve (its facts keep the history).
              q("UPDATE task_facts_seen SET status = 'cancelled', identifier = NULL, title = NULL, issue = NULL WHERE task = ?").run(task);
              // A closed task is before `blocked`: its blocker history must not outlive the period it was recorded for.
              q("UPDATE wake_tasks SET status = 'cancelled', blocked = NULL, blocked_names = NULL, blocked_deleted = NULL, blocked_exists = NULL WHERE task = ?").run(task);
              seen(task);
            });
            continue;
          }
          missing.delete(task);
          if (r.status !== 200) { seen(task); log("wake reconcile failed", { task, err: `control plane GET issue → ${r.status}` }); continue; }
          const issue = r.json as Issue;
          // An older read than the mirror's changes nothing, the wake cursor included (see `changed`).
          if (stale(issue)) continue;
          taskFacts(issue, "poll", "unknown");
          if (issue.status === "done" || issue.status === "cancelled") q("UPDATE wake_tasks SET status = ?, blocked = NULL, blocked_names = NULL, blocked_deleted = NULL, blocked_exists = NULL WHERE task = ?").run(issue.status, task);
        } catch (e) { log("wake reconcile failed", { task, err: (e as Error).message }); }
      }
    },
    /**
     * A Paperclip event (ids only, untrusted): its task is scanned once `debounceMs` has passed with no newer event for it (a burst,
     * duplicates and the echoes of the kernel's own writes merge into one scan; a `reopened` hint from any of them is kept). One
     * scan per task runs at a time, plus one trailing scan for what came during it. Resolves when the scan that covers it ends.
     */
    event(b: { issueId?: unknown; reopened?: unknown; actorType?: unknown; actorId?: unknown; updatedAt?: unknown }): Promise<{ scanned: boolean }> {
      if (typeof b.issueId !== "string" || !/^[\w-]{1,100}$/.test(b.issueId)) return Promise.resolve({ scanned: false });
      const id = b.issueId;
      // Who Paperclip says did it (the event's actor), as a fact's actor.
      const who = typeof b.actorId === "string" && /^[\w-]{1,100}$/.test(b.actorId) ? b.actorId : "";
      const actor = who && b.actorType === "agent" ? `agent:${keyOf(who)}` : who && b.actorType === "user" ? `account:${who}` : "unknown";
      const at = typeof b.updatedAt === "string" && Number.isFinite(Date.parse(b.updatedAt)) ? b.updatedAt : undefined;
      let p = pending.get(id);
      if (!p) {
        const fresh: Pending = { reopened: false, actor: "unknown", updatedAt: at, waiters: [] };
        p = fresh;
        pending.set(id, fresh);
        fresh.timer = setTimeout(() => void fire(id, fresh), debounceMs);
        fresh.timer.unref?.();
      } else if (at && (!p.updatedAt || ms(at) > ms(p.updatedAt))) p.updatedAt = at;
      // An event without a time proves nothing about what was seen: the merged scan always runs.
      if (!at) p.updatedAt = undefined;
      if (b.reopened === true) p.reopened = true;
      if (actor !== "unknown") p.actor = actor;
      const mine = p;
      return new Promise((res) => mine.waiters.push(res));
    },
    /** A drain: events still gathering are let go (the next kernel's poll reads their tasks). */
    close() {
      for (const [id, p] of pending) { clearTimeout(p.timer); pending.delete(id); for (const w of p.waiters) w({ scanned: false }); }
    },
    /** A module's scheduled wake (role kernel.wake) for the task's assignee, due at `at`. */
    async schedule(module: string, b: { task?: unknown; agent?: unknown; at?: unknown; cause?: unknown; id?: unknown }) {
      const task = typeof b.task === "string" ? b.task.slice(0, 100) : "";
      const at = typeof b.at === "number" && Number.isFinite(b.at) ? b.at : now();
      const id = typeof b.id === "string" && /^[\w.-]{1,80}$/.test(b.id) ? b.id : randomBytes(8).toString("hex");
      if (!task) return { error: "send {task, agent?, at?, cause?, id?}" };
      const r = await owner("GET", `/api/issues/${encodeURIComponent(task)}`);
      const issue = r.json as Issue;
      // A read that failed says nothing about the task: the module's retry (a 503) must not read as "no assigned task".
      if (r.status !== 200) return { error: `the control plane answered ${r.status} reading task ${task}`, upstream: true };
      if (!issue.assigneeAgentId) return { error: `no assigned task ${task}` };
      if (b.agent !== undefined && b.agent !== issue.assigneeAgentId) return { error: "the agent isn't the task's assignee" };
      const key = `wake_at:${module}.${id}`;
      insert(key, issue.id, issue.assigneeAgentId, typeof b.cause === "string" ? `scheduled: ${b.cause.slice(0, 1000)}` : "scheduled", at, at, `module:${module}`);
      return { key };
    },
    /**
     * A wake the kernel itself opens for a task's agent (idle.ts: an agent's own wait, an idle nudge), due at `at`; once per
     * key. Open rows of the task under `replaces` (a key prefix) are dropped first: a new wait replaces the earlier one.
     */
    open(b: { key: string; task: string; agent: string; cause: string; at?: number; replaces?: string; author?: string }) {
      const t = now(), at = b.at ?? t;
      inTx(db, "wake_replace", () => {
        if (b.replaces) for (const w of q("SELECT key, task FROM wakes WHERE task = ? AND state = 'open' AND key LIKE ? AND key != ?").all(b.task, `${b.replaces}%`, b.key) as { key: string; task: string }[]) {
          q("UPDATE wakes SET state = 'dropped', until = NULL WHERE key = ?").run(w.key);
          dropped(w, "replaced by a newer wait");
        }
        insert(b.key, b.task, b.agent, b.cause, at, at > t ? at : null, b.author ?? "kernel");
      });
    },
    /**
     * Rows for the module to run, claimed at once (one transaction) and leased for LEASE_MS. Per task: with a live job, its
     * comments newer than the job (to deliver as input, `live_job`), the rest waiting for the next job; without one, one row that
     * starts the next job, the others waiting for it. Rows a job already covered (older than the claim that started it) are
     * dropped, or done for comments: a wake is consumed only by a job whose prompt had its cause. Open rows come before
     * re-leased ones, so wakes that keep failing can never fill every slot and starve a new one.
     */
    claim(module: string, limit = 20): (Wake & { live_job?: string })[] {
      return this.claimPass(module, limit).claimed;
    },
    /**
     * `claim`'s one implementation, with the startable rows it did not take and why (`undispatched`: this module runs no agent of
     * that name; `task-started`: another starter holds the task; `batch-full`: the pass's limit was already reached). `/v1/work`
     * counts its waiting set from the same rule (`polls` plus one starter per task), and dispatch records the leftovers beside the
     * pass.
     */
    claimPass(module: string, limit = 20): { claimed: (Wake & { live_job?: string })[]; left: { key: string; task: string; agent: string; cause: string; reason: "undispatched" | "task-started" | "batch-full" }[] } {
      const t = now();
      db.exec("BEGIN IMMEDIATE");
      try {
        q("INSERT OR IGNORE INTO wake_dispatchers (module, since) VALUES (?, ?)").run(module, t);
        // A re-leased row is one this module claimed before its lease ran out; another module's live lease is not this pass's.
        const summon = new Set((q("SELECT task FROM wake_first WHERE at > ?").all(t - 86_400_000) as { task: string }[]).map((r) => r.task));
        const rows = startableWakes(db, t)
          .filter((w) => w.state === "open" || w.claimed_by === module)
          .sort((a, b) => Number(a.state === "claimed") - Number(b.state === "claimed") || Number(summon.has(b.task)) - Number(summon.has(a.task)) || a.at - b.at || a.key.localeCompare(b.key));
        // Every end has its fact (else task state reads the wake as still pending or held): dropped, or done by the job that consumed it.
        const set = (w: Wake, end: { dropped: string } | { done: string; job: string }) => {
          const state = "job" in end ? "done" : "dropped";
          q("UPDATE wakes SET state = ?, until = NULL WHERE key = ?").run(state, w.key);
          log(`wake ${state}`, { key: w.key, why: "job" in end ? end.done : end.dropped });
          if ("job" in end) covered(w, end.job); else dropped(w, end.dropped);
        };
        const take = { run: (module: string, until: number, key: string) => q("UPDATE wakes SET state = 'claimed', claimed_by = ?, until = ?, claimed_at = ? WHERE key = ?").run(module, until, t, key) };
        const out: (Wake & { live_job?: string })[] = [];
        const left: { key: string; task: string; agent: string; cause: string; reason: "undispatched" | "task-started" | "batch-full" }[] = [];
        const started = new Set<string>();
        for (const w of rows) {
          // Every row is classified before the batch limit is applied, so a full pass names what it left and why, never reading
          // as "nothing left" just because the batch filled, and never mislabelling a row another rule would skip.
          const full = () => out.length >= limit;
          const hold = () => left.push({ key: w.key, task: w.task, agent: w.agent, cause: w.cause, reason: "task-started" });
          if (!dispatches.may(module, w.agent)) { left.push({ key: w.key, task: w.task, agent: w.agent, cause: w.cause, reason: "undispatched" }); continue; }
          if (grants()[w.agent]?.team) { set(w, { dropped: "a team record never runs: its tasks go to a member" }); continue; }
          const live = liveJob(w.task);
          const comment = w.cause === "comment";
          if (live) {
            // A wake is consumed only by a job whose prompt had its cause: any other waits for the next job (still open). A
            // session's job never ends to make way for one, so its timers and waits are claimed for it too (dispatch delivers
            // them as wake notices), whenever they fell due: a session's prompt carries only the wake that started it.
            // Only the task's own agent's wake: a timer set for another agent waits (admission's assignee check), never read as this job's.
            const session = live.profile === "session" && live.agent === w.agent;
            if (!comment && !session) { hold(); continue; }
            if (full()) { left.push({ key: w.key, task: w.task, agent: w.agent, cause: w.cause, reason: "batch-full" }); continue; }
            if (comment && w.at < live.at) set(w, { done: `before the live job ${live.id} was claimed`, job: live.id });
            else { take.run(module, t + LEASE_MS, w.key); out.push({ ...w, state: "claimed", claimed_by: module, until: t + LEASE_MS, live_job: live.id }); }
            continue;
          }
          const last = lastJob(w.task);
          // A module's timer with its own note (`scheduled: <note>`) that the job's prompt didn't carry is not covered by it: it
          // starts the next job, so its note reaches the agent.
          const ownNote = /^scheduled: /.test(w.cause) && w.cause !== "scheduled: retry" && w.cause !== last?.cause;
          if (last && w.at < last.at && !ownNote) { const why = `before the job ${last.id} was claimed`; set(w, comment ? { done: why, job: last.id } : { dropped: why }); continue; }
          // One starter per task: a pending one (claimed, no job yet, still leased) or the first here.
          const pending = q("SELECT key FROM wakes WHERE task = ? AND state = 'claimed' AND job IS NULL AND until > ? AND key != ?").get(w.task, t, w.key) as { key: string } | undefined;
          // Others stay open: the job the starter brings consumes them (older than its claim); a starter dropped without a job doesn't.
          if (started.has(w.task) || pending) { hold(); continue; }
          // Past the limit, this row is runnable work the next pass takes: the one reason a full batch leaves behind.
          if (full()) { left.push({ key: w.key, task: w.task, agent: w.agent, cause: w.cause, reason: "batch-full" }); continue; }
          started.add(w.task);
          take.run(module, t + LEASE_MS, w.key);
          out.push({ ...w, state: "claimed", claimed_by: module, until: t + LEASE_MS });
        }
        db.exec("COMMIT");
        return { claimed: out, left };
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    /** A live job ended: rows that waited for it can start the next one. */
    ring,
    /**
     * `claim`, held up to `waitMs` until it has rows: it runs again when a wake opens or a job ends, and when the next row's
     * `until` (a timer, a lease) passes. Gives up with none at `waitMs`, or when `signal` aborts (the caller hung up).
     */
    async claimWait(module: string, limit: number, waitMs: number, signal?: AbortSignal) {
      const end = now() + waitMs;
      for (;;) {
        if (signal?.aborted) return { claimed: [], left: [] };
        const pass = this.claimPass(module, limit);
        const t = now();
        if (pass.claimed.length || t >= end) return pass;
        const next = (q("SELECT MIN(until) AS u FROM wakes WHERE until > ? AND state IN ('open', 'claimed')").get(t) as { u: number | null }).u;
        await new Promise<void>((res) => {
          const done = () => { clearTimeout(timer); bells.delete(done); signal?.removeEventListener("abort", done); res(); };
          const timer = setTimeout(done, Math.min(end, next ?? end) - t);
          bells.add(done);
          signal?.addEventListener("abort", done);
        });
      }
    },
    /** The claimer gives a row up for good. */
    drop(module: string, key: string, why: string) {
      const n = inTx(db, "wake_drop", () => {
        const r = q("UPDATE wakes SET state = 'dropped', until = NULL WHERE key = ? AND state = 'claimed' AND claimed_by = ? AND job IS NULL").run(key, module);
        if (r.changes) dropped({ key, task: (q("SELECT task FROM wakes WHERE key = ?").get(key) as { task: string }).task }, why);
        return r.changes;
      });
      if (n) log("wake dropped", { key, module, why: why.slice(0, 200) });
      return { dropped: n > 0 };
    },
    /**
     * A note on a claimed wake's task that no job will answer (a redirect, a task with no request), posted as the task's agent
     * with the kernel's tag (SELF_TAG: it wakes nobody), once per wake. The task and agent are the wake's, never the caller's.
     */
    async note(module: string, key: string, body: unknown) {
      const w = q("SELECT task, agent FROM wakes WHERE key = ? AND state = 'claimed' AND claimed_by = ? AND job IS NULL").get(key, module) as { task: string; agent: string } | undefined;
      if (!w) return { status: 409, error: `wake ${key} isn't one this module claimed, or a job already answers it` };
      if (typeof body !== "string" || !body.trim()) return { status: 400, error: "send {body}" };
      const id = `w-${sha256(key).slice(0, 24)}`;
      return post({ id, agent: w.agent, task: w.task }, { kind: "note", body: body.slice(0, 20_000) });
    },
    /**
     * Whether a task has a wake still waiting to start a job: an open row (not yet due, or due and unclaimed) or one a
     * dispatcher claimed with no job yet. A task with a live job is asked about its job instead (`GET /v1/jobs?task=`): the
     * two together are a task in flight. Dispatch reads this before folding a routine run into an earlier one (routines.ts):
     * a run whose job ended and left no wake is idle work, not something a new run belongs to. `retry`: only a wake that
     * restarts a run that stopped (dispatch's `retry.<job>`: only that run's own retry), which is what holds a parent's batch
     * summary; `except`: one key the caller is dropping itself, which no longer holds anything.
     */
    pending(module: string, task: string, o: { retry?: string; except?: string } = {}) {
      // Same rule as claim(): only rows for an agent this dispatcher runs count, each read on its own (a task's wakes can name
      // different agents across a reassignment). A pending row of another agent is never readable through this module.
      // A retry's key is exactly `wake_at:<module>.retry.<job>` (schedule's `wake_at:${module}.${id}` and dispatch's `retry.<job>`).
      const rows = q(`SELECT agent FROM wakes WHERE task = ? AND (state = 'open' OR (state = 'claimed' AND job IS NULL)) AND key != ?${o.retry ? " AND key = ?" : ""}`)
        .all(task, o.except ?? "", ...(o.retry ? [`wake_at:${module}.retry.${o.retry}`] : [])) as { agent: string }[];
      return rows.some((r) => dispatches.may(module, r.agent));
      // (`until` doesn't matter: a scheduled row is a wake still to come, and one whose lease ran out is claimable again.)
    },
    /**
     * A dispatcher's cancel of a routine run's task, posted as the task's agent (once per task and reason): folded into an
     * earlier run of its routine (`coalesced`), or overtaken by a later one that finished (`stale`). Dispatch judges which; the
     * kernel only lets it cancel an open or blocked routine run of an agent it dispatches, never any other task.
     */
    async cancelRoutineRun(module: string, b: { task?: unknown; why?: unknown; body?: unknown }) {
      if (typeof b.task !== "string" || (b.why !== "coalesced" && b.why !== "stale") || typeof b.body !== "string" || !b.body.trim()) return { status: 400, code: "bad_request", error: "send {task, why: coalesced|stale, body}" };
      const r = await owner("GET", `/api/issues/${encodeURIComponent(b.task)}`);
      // A read that failed says nothing about the task: retried (502), never refused as not a routine run.
      if (r.status !== 200 && r.status !== 404) return { status: 502, code: "upstream", error: `the control plane answered ${r.status} reading ${b.task}` };
      const t = r.json as Issue;
      if (r.status !== 200 || t.originKind !== "routine_execution" || !t.assigneeAgentId || !`${OPEN},blocked`.split(",").includes(String(t.status)) || !dispatches.may(module, t.assigneeAgentId))
        return { status: 409, code: "conflict", error: `${b.task} isn't an open routine run of an agent ${module} dispatches` };
      return post({ id: t.id, agent: t.assigneeAgentId, task: t.id }, { kind: b.why, status: "cancelled", body: b.body.slice(0, 2000) });
    },
    /** A claimed comment delivered into the live job that took it (the input's ack): bound to that job. */
    delivered(module: string, key: string, job: string) {
      return inTx(db, "wake_delivered", () => {
        const w = q("SELECT key, task, agent FROM wakes WHERE key = ? AND state = 'claimed' AND claimed_by = ?").get(key, module) as { key: string; task: string; agent: string } | undefined;
        if (!w) return false;
        q("UPDATE wakes SET state = 'delivered', until = NULL WHERE key = ?").run(key);
        covered(w, job);
        // A comment the live job took answers the agent's own waits on the task, as a comment that starts a job ends them (admission
        // endWaits): their timeouts must not fire for a question already answered. Other timers stay.
        if (key.startsWith("comment:")) for (const x of q("SELECT key FROM wakes WHERE task = ? AND agent = ? AND state = 'open' AND key LIKE 'wait:%'").all(w.task, w.agent) as { key: string }[]) {
          q("UPDATE wakes SET state = 'dropped', until = NULL WHERE key = ?").run(x.key);
          fact({ type: "wake.dropped", subject: `wake:${x.key}`, version: "dropped", at: iso(now()), actor: "kernel", task: w.task, data: { why: "the live session took the answer" } });
        }
        return true;
      });
    },
    /**
     * A task's queued wakes with no job yet (open, or claimed and unbound) are dropped with their facts: `why` names who does what
     * they don't. `after` keeps the ones that cannot end a hold early: a timer due past it (a reminder, whose ticker would not arm it
     * again once its row was dropped), and `except`, the hold's own wake.
     */
    parked(task: string, why: string, o: { after?: number; except?: string } = {}) {
      return inTx(db, "wakes_parked", () => {
        const rows = q("SELECT key, task, until FROM wakes WHERE task = ? AND state IN ('open', 'claimed') AND job IS NULL").all(task) as { key: string; task: string; until: number | null }[];
        const keep = rows.filter((w) => w.key === o.except || (o.after !== undefined && w.key.startsWith("wake_at:") && w.until !== null && w.until > o.after));
        const drop = rows.filter((w) => !keep.includes(w));
        for (const w of drop) {
          q("UPDATE wakes SET state = 'dropped', until = NULL WHERE key = ? AND job IS NULL").run(w.key);
          dropped(w, why);
        }
        return drop.map((w) => w.key);
      });
    },
    /**
     * A person moved a held task out of backlog, so its hold is over: the hold's own wake (open, or claimed with no job) goes with
     * its fact, or the next settle would read it as an armed wait and park the task again (idle.ts).
     */
    release(task: string, why: string) {
      return inTx(db, "wake_release", () => {
        const rows = q("SELECT key, task FROM wakes WHERE task = ? AND state IN ('open', 'claimed') AND job IS NULL AND key LIKE 'hold:%'").all(task) as { key: string; task: string }[];
        for (const w of rows) {
          q("UPDATE wakes SET state = 'dropped', until = NULL WHERE key = ? AND job IS NULL").run(w.key);
          dropped(w, why);
        }
        return rows.map((w) => w.key);
      });
    },
    /** The owner is waiting on this task (a summons, summon.ts): its wakes are claimed ahead of background work for a day. */
    first(task: string) {
      q("INSERT INTO wake_first (task, at) VALUES (?, ?) ON CONFLICT (task) DO UPDATE SET at = excluded.at").run(task, now());
      q("DELETE FROM wake_first WHERE at < ?").run(now() - 86_400_000);
    },
    get: (key: string) => q("SELECT * FROM wakes WHERE key = ?").get(key) as unknown as Wake | undefined,
    /** Whether a dispatcher that has joined runs this agent's wakes (`claim`, pending, `/v1/work`'s waiting set). */
    polls: (agent: string) => polled().has(agent),
  };
}
export type Wakes = ReturnType<typeof createWakes>;
