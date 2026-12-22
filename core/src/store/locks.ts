// Every transaction-scoped advisory lock the kernel takes, one function per lock and the key spelled here and nowhere else.
// A key is a name plus its scope; two callers that name the same key exclude each other, so a changed spelling silently loses
// the exclusion: the flow `locks.test.ts` pins each function to the key text the callers used.
//
// Lock order. There is no single hierarchy: these are the orders the paths that take two or more of these locks use, and a new
// caller follows the path it joins (or takes one lock only):
//   - filing a task: the task's row lock (a batch's in id order), then `lockPart` (joining a part), then `lockNumbering`, then the event
//     head (events `lockHead`), then the pending row, because most pending transitions emit an event;
//   - an owner reply that creates a part: `lockPart`, the filer's task row, then `lockNumbering`;
//   - routing: `lockNumbering`, then `lockTeam`; the sign-in page lock (`lockSigninPage`) comes after the task-number lock;
//   - an install spend-limit page: the event head (an attempt's end already holds it; the dispatch path takes it there),
//     then `lockSpendPage`;
//   - a settings save: `lockRevisions` (a keyed retry), then `lockDeclarations` (when it touches declarations), then
//     `lockHostRevisions`, with `lockAutonomy` (exclusive) last; a claim reads autonomy (shared) after its row locks;
//   - a routine's event delivery: `tryLockRoutine` (from an unlocked read of its subscription; a slot or batch working
//     the routine defers the delivery), then its standing task row, then the subscription row, then the filing
//     (`lockNumbering`, then the head): a task before its subscription, the order a module refresh takes them, so the
//     two never deadlock (a task it would adopt is locked `skip locked` and the delivery defers when held);
//   - a module effect that enqueues to a routine's standing task: the task row, then `tryLockRoutine`, then the
//     subscription row, then the filing: a task before its subscription, the order a module refresh and a routine
//     delivery take them, so they never deadlock; one that enqueues to a plain standing subscription: its row, then
//     the task row, the order delivery takes; a routine's slot: `tryLockRoutine` (so a delivery or batch working the
//     routine defers the slot, not the scheduler lane), then the filing of its run (`lockNumbering`, then the head);
//   - a module's publish or settle: `lockDeclarations`, then `lockRoutines` (its routines' locks, so a delivery or batch
//     defers, then their schedule rows, then their tasks in id order), and only then the event head; a refusal or a module
//     turned off starts at `lockRoutines`;
//   - an incident: `lockIncident`, then the filing of its task (`lockNumbering`).
// The others (`lockBlockers`, `lockAppsReconcile`, `lockVolume` ...) guard one check-then-write and are held across none of the above.
import type { AgentId, TaskId, WorkspaceId } from "../kinds/index.ts";

type Q = { query: (sql: string, params?: unknown[]) => Promise<unknown> };

// `int4` keys (`hashtext`) and `int8` keys (`hashtextextended`) are different locks even for the same text: each lock keeps the form its callers always used.
const xact = (tx: Q, key: string, params: unknown[]) => tx.query(`select pg_advisory_xact_lock(${key})`, params);
const xactExt = (tx: Q, key: string, params: unknown[]) => tx.query(`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`, params);

/** The workspace's task numbers: taken to create a task or part, and by anything that must see numbers in commit order. */
export const lockNumbering = (tx: Q, ws: WorkspaceId) => xact(tx, "hashtext('core.tasks.number:' || $1)", [ws]);
/** The module declarations (the routines, grants and prompts a load or a settings save rewrites) of one workspace. */
export const lockDeclarations = (tx: Q, ws: WorkspaceId) => xact(tx, "hashtext('core.declarations:' || $1)", [ws]);
/** One agent's part of one owner task. */
export const lockPart = (tx: Q, parent: TaskId, agent: AgentId) => xact(tx, "hashtext('core.part:' || $1 || ':' || $2)", [parent, agent]);
/** One agent's chat on one conversation. */
export const lockChat = (tx: Q, ws: WorkspaceId, agent: AgentId, conversation: string) => xactExt(tx, "'core.chat:' || $1 || ':' || $2 || ':' || $3", [ws, agent, conversation]);
/** The workspace's task blockers (adding one checks for a cycle). */
export const lockBlockers = (tx: Q, ws: WorkspaceId) => xact(tx, "hashtext('core.task_blockers:' || $1)", [ws]);
/** One team's routing. */
export const lockTeam = (tx: Q, ws: WorkspaceId, name: string) => xact(tx, "hashtext('core.team:' || $1 || ':' || $2)", [ws, name]);
/** One routine, across the schedule lines of it (`<key>#2` is the same routine as `<key>`); never waited on: false when taken. */
export const tryLockRoutine = async (tx: Q, ws: WorkspaceId, module: string, key: string): Promise<boolean> => {
  const out = (await tx.query("select pg_try_advisory_xact_lock(hashtext('core.routine:' || $1 || ':' || $2 || ':' || split_part($3, '#', 1))) as held", [ws, module, key])) as { rows: { held?: unknown }[] }; // as: pg's untyped row
  return out.rows[0]?.held === true;
};
/** Every routine these modules have scheduled, waited on: whoever holds one only ever tries another, so waiting here never deadlocks. */
export const lockRoutinesOf = (tx: Q, ws: WorkspaceId, modules: string[]) =>
  tx.query(
    `select pg_advisory_xact_lock(k) from (select distinct hashtext('core.routine:' || $1::text || ':' || module || ':' || split_part(key, '#', 1)) as k
       from core.schedules where workspace_id = $1::text::uuid and module = any($2::text[]) order by k) r`,
    [ws, modules],
  );
/** The workspace's app databases being reconciled with the declared apps. */
export const lockAppsReconcile = (tx: Q, ws: WorkspaceId) => xact(tx, "hashtext('core.apps.reconcile:' || $1)", [ws]);
/** One incident (a producer's marker) being filed or closed. */
export const lockIncident = (tx: Q, ws: WorkspaceId, marker: string) => xactExt(tx, "$1", [`${ws}:${marker}`]);
/** One sign-in page (`signinPageKey`): the check for an open page and the filing of one. */
export const lockSigninPage = (tx: Q, key: string) => xactExt(tx, "$1", [key]);
/** One install spend-limit page episode (`spendPageKey`): the check for a page, its key and its filing. */
export const lockSpendPage = (tx: Q, key: string) => xactExt(tx, "$1", [key]);
/** A save of the autonomy setting (exclusive), or a claim reading it (shared). */
export const lockAutonomy = (tx: Q, ws: WorkspaceId, mode: "exclusive" | "shared") =>
  tx.query(`select pg_advisory_xact_lock${mode === "shared" ? "_shared" : ""}(hashtext('core.autonomy:' || $1))`, [ws]);
/** The retries of one keyed settings save. */
export const lockRevisions = (tx: Q, effectKey: string) => xact(tx, "hashtext('core.revisions:' || $1)", [effectKey]);
/** A settings save that touches host settings. */
export const lockHostRevisions = (tx: Q, ws: WorkspaceId) => xact(tx, "hashtext('core.revisions.host:' || $1)", [ws]);
/** One notice's dedupe key. */
export const lockNotice = (tx: Q, ws: WorkspaceId, key: string) => xactExt(tx, "$1", [`core.notices:${ws}:${key}`]);
/** One task's owner notices (the per-task brake, across agents). */
export const lockNotifyBrake = (tx: Q, ws: WorkspaceId, task: TaskId) => xactExt(tx, "$1", [`core.notify_brake:${ws}:${task}`]);
/** One spend key (a task's or agent's ledger row). */
export const lockSpendKey = (tx: Q, ws: WorkspaceId, key: string) => xactExt(tx, "'core.spend.key:' || $1 || ':' || $2", [ws, key]);
/** Every admission of outsider work in the workspace (its senders' and conversations' rolling counts). Held alone. */
export const lockOutsideAdmit = (tx: Q, ws: WorkspaceId) => xact(tx, "hashtext('core.outside.admit:' || $1)", [ws]);
/** Every reservation of outsider spend, install-wide. Taken last in a reservation: after the spend key's lock, held to the transaction's end. */
export const lockOutsideSpend = (tx: Q) => tx.query("select pg_advisory_xact_lock(hashtext('core.outside.spend'))");
/** The start of a bound attempt (its install-wide and per-principal concurrency count). Held alone. */
export const lockBoundStart = (tx: Q) => tx.query("select pg_advisory_xact_lock(hashtext('core.outside.start'))");
/** One agent's memory. */
export const lockMemory = (tx: Q, ws: WorkspaceId, agent: AgentId) => xactExt(tx, "'memory:' || $1 || ':' || $2", [ws, agent]);
/** The grants the agents' read roles are made from. */
export const lockAgentsRead = (tx: Q) => tx.query("select pg_advisory_xact_lock(hashtext('core.agents-read'))");
/** One person's role on one app. */
export const lockAppRole = (tx: Q, ws: WorkspaceId, app: string, subject: string) => xactExt(tx, "$1", [`app-role:${ws}:${app}:${subject}`]);
/** One app's route: the kernel checks a generation's deploy ask and routes it under it; the apps platform's push recording takes the
 *  same key (module SQL, no workspace: one install per schema) before it replaces an ask. */
export const lockAppRoute = (tx: Q, app: string) => xact(tx, "hashtext($1)", [`apps-route:${app}`]);
/** One app's request thread. */
export const lockAppThread = (tx: Q, ws: WorkspaceId, app: string) => xact(tx, "hashtext($1)", [`app-thread:${ws}:${app}`]);
/** One chat conversation's summons. */
export const lockSummon = (tx: Q, ws: WorkspaceId, connection: string, conversation: string) => xact(tx, "hashtext($1)", [`summon:${ws}:${connection}:${conversation}`]);
/** The vault's key wraps. */
export const lockKeyWraps = (tx: Q) => tx.query("select pg_advisory_xact_lock(hashtext('aidenhq.key_wraps'))");
/** The workspace's one setup link. */
export const lockSetupLink = (tx: Q, ws: WorkspaceId) => xactExt(tx, "$1", [`setup-link:${ws}`]);
/** One release proof's task (the marker prefix names it). */
export const lockProof = (tx: Q, ws: WorkspaceId, prefix: string) => xactExt(tx, "$1", [`${ws}:${prefix}`]);
/** One app's database schema being created or changed. */
export const lockAppSchema = (tx: Q, schema: string) => xact(tx, "hashtext($1)", [schema]);
/** One system filing, named by its marker and workspace (the launcher-outage task). */
export const lockFiling = (tx: Q, key: string) => xact(tx, "hashtext($1)", [key]);
/** One agent box's volume: launching a box on it, trimming it and reclaiming it exclude each other. */
export const lockVolume = (tx: Q, volume: string) => xactExt(tx, "$1", [volume]);
/** The same lock, taken only if it is free now (the reclaim leaves a volume a launch or a trim holds for the next pass). */
export const tryLockVolume = async (tx: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }, volume: string): Promise<boolean> =>
  (await tx.query("select pg_try_advisory_xact_lock(hashtextextended($1, 0)) as ok", [volume])).rows[0]?.ok === true;
/** One connection's (or one account's) credential refresh and sign-in writes. */
export const lockCredentials = (tx: Q, ws: WorkspaceId, ...parts: string[]) => xactExt(tx, "$1", [`core.credentials:${ws}:${parts.join("/")}`]);
/** The migrations: one process applies them at a time. */
const MIGRATE_LOCK = 7_204_118_001;
export const lockMigrations = (tx: Q) => tx.query("select pg_advisory_xact_lock($1)", [MIGRATE_LOCK]);
