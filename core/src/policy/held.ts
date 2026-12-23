import { z } from "zod";
import { AgentId, Authority, type AttemptRef } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { staleWhy, type Run } from "./decide.ts";

const Held = z.object({ agent_id: AgentId, task_id: z.string(), work_item: z.string(), state: z.string(), fence: z.number(), authority: Authority, status: z.string(), assignee_agent_id: AgentId.nullable(), enabled: z.boolean(), policy_id: z.uuid().nullable(), ask_id: z.uuid().nullable(), read_only: z.boolean() });

const read = async (tx: Tx, ref: AttemptRef, lock: string) => {
  const { rows } = await tx.query(
    `select a.agent_id, a.task_id, a.work_item, a.state, a.fence, a.authority, a.policy_id, a.ask_id, t.read_only, t.status, t.assignee_agent_id, ag.enabled
     from core.attempts a
     join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id
     join core.agents ag on ag.workspace_id = a.workspace_id and ag.id = a.agent_id
     where a.workspace_id = $1 and a.id = $2 ${lock}`,
    [ref.ws, ref.attempt],
  );
  const r = rows[0] ? Held.parse(rows[0]) : undefined;
  return r && r.agent_id === ref.agent && r.task_id === ref.task && (await boxHolds(tx, ref)) ? r : undefined;
};

// The attempt, its task and its agent, share-locked so a reassignment, close or disable waits for the caller to commit. The task
// is locked first, on its own: a reassignment, close or Stop locks the task and then supersedes the attempt, and one statement
// locking both would take the attempt first.
export async function held(tx: Tx, ref: AttemptRef) {
  await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for share", [ref.ws, ref.task]);
  return read(tx, ref, "for share of a, t, ag");
}

// A box's call holds only while its box is at the generation that made it ([R:core.box-token]): a relaunch retires it.
export async function boxHolds(tx: Tx, ref: AttemptRef): Promise<boolean> {
  if (!ref.box) return true;
  const { rowCount } = await tx.query("select 1 from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 and state in ('launching', 'running') for share", [ref.ws, ref.box.sandbox, ref.box.gen]);
  return Boolean(rowCount);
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

