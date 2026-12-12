// The SQL vocabulary for a task's status, a pending row's state and an agent's slots. Each takes the table alias its query uses
// (none for a bare column), so a predicate is written once and every query that asks it agrees. Here, in `kinds`, because
// `policy` reads the pending states and does not import `work`.

const col = (alias: string | undefined, name: string): string => (alias ? `${alias}.${name}` : name);

/** An open task: open, or waiting on the owner (every status that is not closed). */
export const OPEN_TASK = (t?: string): string => `${col(t, "status")} in ('open', 'waiting_owner')`;
/** A closed task: done or cancelled. */
export const CLOSED_TASK = (t?: string): string => `${col(t, "status")} in ('done', 'cancelled')`;

/** A pending row whose agent holds a run (spawned, started or parked). */
export const LIVE = (p?: string): string => `${col(p, "live_run")} is not null`;
/** A pending row with input the agent has not answered (a failed revision counts as answered). */
export const OWED = (p?: string): string => `(${col(p, "revision")} > ${col(p, "acked")} and (${col(p, "failed_rev")} is null or ${col(p, "revision")} > ${col(p, "failed_rev")}))`;
/** A pending row whose run failed for good and has been left: no run, and nothing newer than the failure. */
export const PARKED = (p?: string): string => `(${col(p, "live_run")} is null and ${col(p, "failed_rev")} is not null and ${col(p, "revision")} <= ${col(p, "failed_rev")})`;
/** A pending row with a run or owed input: something is armed. */
export const ARMED = (p?: string): string => `(${LIVE(p)} or ${OWED(p)})`;
/** A pending row the scheduler may spawn now (its cap, the agent and the task are checked beside it): owed, no run, due by `now`. */
export const ELIGIBLE_SQL = (p: string | undefined, now: string): string => `${col(p, "live_run")} is null and ${OWED(p)} and ${col(p, "due_at")} <= ${now}`;

/** The slots an agent (a `core.agents` alias) holds: runs spawned and not yet started, or running; a run parked on a wait holds none.
 *  `other` narrows the pending rows counted (the caller's own task left out). */
export const SLOTS = (agent: string, other?: string): string =>
  `(select count(*) from core.pending q join core.engine_runs er on er.run = q.live_run where q.workspace_id = ${agent}.workspace_id and q.agent_id = ${agent}.id and er.holds_slot${other ? ` and ${other}` : ""})`;
