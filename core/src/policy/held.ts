import { z } from "zod";
import { AgentId, Authority, type AttemptRef } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

const Held = z.object({ agent_id: AgentId, task_id: z.string(), work_item: z.string(), state: z.string(), fence: z.number(), authority: Authority, status: z.string(), assignee_agent_id: AgentId.nullable(), enabled: z.boolean() });

const read = async (tx: Tx, ref: AttemptRef, lock: string) => {
  const { rows } = await tx.query(
    `select a.agent_id, a.task_id, a.work_item, a.state, a.fence, a.authority, t.status, t.assignee_agent_id, ag.enabled
     from core.attempts a
     join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id
     join core.agents ag on ag.workspace_id = a.workspace_id and ag.id = a.agent_id
     where a.workspace_id = $1 and a.id = $2 ${lock}`,
    [ref.ws, ref.attempt],
  );
  const r = rows[0] ? Held.parse(rows[0]) : undefined;
  return r && r.agent_id === ref.agent && r.task_id === ref.task && (await boxHolds(tx, ref)) ? r : undefined;
};

// The attempt, its task and its agent, share-locked so a reassignment, close or disable waits for the caller to commit.
export const held = (tx: Tx, ref: AttemptRef) => read(tx, ref, "for share of a, t, ag");

// A box's call holds only while its box is at the generation that made it ([R:core.box-token]): a relaunch retires it.
export async function boxHolds(tx: Tx, ref: AttemptRef): Promise<boolean> {
  if (!ref.box) return true;
  const { rowCount } = await tx.query("select 1 from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 and state in ('launching', 'running') for share", [ref.ws, ref.box.sandbox, ref.box.gen]);
  return Boolean(rowCount);
}

/** What AUTH(run) decides on; `attempt` and `task` are absent only for a module's own call made outside any attempt (its `calls.as` agent). */
export type Run = { attempt?: { state: string; fence: number; storedFence: number }; task?: { status: string; assignee: AgentId | null }; agent: AgentId; enabled: boolean };

/**
 * AUTH(run), the one predicate: why the run may no longer act (its attempt ended or moved past this fence, the task is another's or
 * closed, its agent is off), else undefined while the attempt still runs at its fence and its agent is the enabled assignee of an open task.
 */
export function staleWhy(r: Run): "ended" | "reassigned" | "closed" | "off" | undefined {
  if (r.attempt && (r.attempt.state !== "running" || r.attempt.fence !== r.attempt.storedFence)) return "ended";
  if (r.task && r.task.assignee !== r.agent) return "reassigned";
  if (r.task && (r.task.status === "done" || r.task.status === "cancelled")) return "closed";
  if (!r.enabled) return "off";
  return undefined;
}

/** AUTH(run) over the row `held` read. */
export const runOf = (r: z.infer<typeof Held>, ref: AttemptRef): Run => ({ attempt: { state: r.state, fence: ref.fence, storedFence: r.fence }, task: { status: r.status, assignee: r.assignee_agent_id }, agent: r.agent_id, enabled: r.enabled });

// AUTH(run) for work that is not a tool call (a model call, a wait).
export async function holds(tx: Tx, ref: AttemptRef): Promise<boolean> {
  const r = await held(tx, ref);
  return r !== undefined && staleWhy(runOf(r, ref)) === undefined;
}

/**
 * AUTH(run) for a step that already holds its task's lock, which a reassignment and a close wait on: a plain read, so no agent row
 * is locked ahead of the event head (a chat's creation takes them the other way).
 */
export async function holdsUnderTaskLock(tx: Tx, ref: AttemptRef): Promise<boolean> {
  const r = await read(tx, ref, "");
  return r !== undefined && staleWhy(runOf(r, ref)) === undefined;
}

