// The SQL vocabulary for a task's status, a pending row's state and an agent's slots. Each takes the table alias its query uses
// (none for a bare column), so a predicate is written once and every query that asks it agrees. Here, in `kinds`, because
// `policy` reads the pending states and does not import `work`.

import type { RunEndCode } from "./telemetry.ts";

const col = (alias: string | undefined, name: string): string => (alias ? `${alias}.${name}` : name);

/** An open task: open, or waiting on the owner (every status that is not closed). */
export const OPEN_TASK = (t?: string): string => `${col(t, "status")} in ('open', 'waiting_owner')`;
/** A closed task: done or cancelled. */
export const CLOSED_TASK = (t?: string): string => `${col(t, "status")} in ('done', 'cancelled')`;

/** A task that stays open by design: an agent's chat, a task a subscription feeds, or one its agent marked `standing` (a log). The
 *  mark is the agent's own; a schedule's same-named mark on its feed task is the routine's, not a self-filed log. */
export const STANDING = (t?: string): string =>
  `(${col(t, "chat_agent")} is not null or coalesce(${col(t, "created_by")}->>'kind' = 'agent' and ${col(t, "created_by")}->>'standing' = 'true', false) or exists (select 1 from core.subscriptions s where s.workspace_id = ${col(t, "workspace_id")} and s.task_id = ${col(t, "id")}))`;

/** A routine's feed task: it stays open, and every run on its events adds to it. */
export const FEED_TASK = (t?: string): string => `coalesce(${col(t, "created_by")}->>'kind' = 'schedule' and ${col(t, "created_by")}->>'standing' = 'true', false)`;

/** A pending row whose agent holds a run (spawned, started or parked). */
const LIVE = (p?: string): string => `${col(p, "live_run")} is not null`;
/** A pending row with input the agent has not answered (a failed revision counts as answered). */
export const OWED = (p?: string): string => `(${col(p, "revision")} > ${col(p, "acked")} and (${col(p, "failed_rev")} is null or ${col(p, "revision")} > ${col(p, "failed_rev")}))`;
/** A pending row whose last run failed for good and holds no run now (input newer than the failure may be owed again). */
export const FAILED = (p?: string): string => `(${col(p, "failed_rev")} is not null and ${col(p, "live_run")} is null)`;
/** A pending row left after a failure, with nothing newer than it: it waits for a Retry or new input. */
export const PARKED = (p?: string): string => `(${FAILED(p)} and ${col(p, "revision")} <= ${col(p, "failed_rev")})`;
/** A pending row with a run or owed input: something is armed. */
export const ARMED = (p?: string): string => `(${LIVE(p)} or ${OWED(p)})`;
/** A pending row the scheduler may spawn now (its cap, the agent and the task are checked beside it): owed, no run, due by `now`. The
 *  same rule as `eligible` in work/decide.ts. */
export const ELIGIBLE_SQL = (p: string | undefined, now: string): string => `${col(p, "live_run")} is null and ${OWED(p)} and ${col(p, "due_at")} <= ${now}`;

/** The slots an agent (a `core.agents` alias) holds: runs spawned and not yet started, or running; a run parked on a wait holds none.
 *  `other` narrows the pending rows counted (the caller's own task left out). */
export const SLOTS = (agent: string, other?: string): string =>
  `(select count(*) from core.pending q join core.engine_runs er on er.run = q.live_run where q.workspace_id = ${agent}.workspace_id and q.agent_id = ${agent}.id and er.holds_slot${other ? ` and ${other}` : ""})`;

/** The ends the machinery made, never the agent (`core.attempts.outcome->>'code'`): the run's computer was lost or killed for memory,
 *  or the kernel proved it could not go on. Such an attempt keeps its row, its code and its reason, but is no failure of the agent's. */
const INFRA_ENDS: readonly RunEndCode[] = ["lost", "fault"];
/** An attempt (a `core.attempts` alias) that failed and whose work went on by itself (work/retries.ts): only the last try is the work's failure. */
export const RETRIED = (x?: string): string => `(${col(x, "outcome")}->>'retried' is not null)`;
/** An attempt (a `core.attempts` alias) that failed through the agent's own run, not through the machinery (`INFRA_ENDS`), with no retry of its own to come. */
export const AGENT_FAILED = (x?: string): string => `(${col(x, "state")} = 'failed' and coalesce(${col(x, "outcome")}->>'code', '') not in (${INFRA_ENDS.map((c) => `'${c}'`).join(", ")}) and not ${RETRIED(x)})`;
/** An attempt that ended through the agent's own run: done, or failed through the agent (`AGENT_FAILED`). */
export const AGENT_ENDED = (x?: string): string => `(${col(x, "state")} = 'done' or ${AGENT_FAILED(x)})`;
