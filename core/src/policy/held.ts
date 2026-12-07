import { z } from "zod";
import { AgentId, Authority, type AttemptRef } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

const Held = z.object({ agent_id: AgentId, task_id: z.string(), work_item: z.string(), state: z.string(), fence: z.number(), authority: Authority, status: z.string(), assignee_agent_id: AgentId.nullable(), enabled: z.boolean() });

// The attempt, its task and its agent, share-locked so a reassignment, close or disable waits for the caller to commit.
export async function held(tx: Tx, ref: AttemptRef) {
  const { rows } = await tx.query(
    `select a.agent_id, a.task_id, a.work_item, a.state, a.fence, a.authority, t.status, t.assignee_agent_id, ag.enabled
     from core.attempts a
     join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id
     join core.agents ag on ag.workspace_id = a.workspace_id and ag.id = a.agent_id
     where a.workspace_id = $1 and a.id = $2
     for share of a, t, ag`,
    [ref.ws, ref.attempt],
  );
  const r = rows[0] ? Held.parse(rows[0]) : undefined;
  return r && r.agent_id === ref.agent && r.task_id === ref.task && (await boxHolds(tx, ref)) ? r : undefined;
}

// A box's call holds only while its box is at the generation that made it ([R:core.box-token]): a relaunch retires it.
export async function boxHolds(tx: Tx, ref: AttemptRef): Promise<boolean> {
  if (!ref.box) return true;
  const { rowCount } = await tx.query("select 1 from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 and state in ('launching', 'running') for share", [ref.ws, ref.box.sandbox, ref.box.gen]);
  return Boolean(rowCount);
}

// AUTH(run) for work that is not a tool call (a model call, a wait): the attempt still runs at this fence and its agent
// is still the enabled assignee of an open task.
export async function holds(tx: Tx, ref: AttemptRef): Promise<boolean> {
  const r = await held(tx, ref);
  return Boolean(r && r.state === "running" && r.fence === ref.fence && r.assignee_agent_id === r.agent_id && r.enabled && r.status !== "done" && r.status !== "cancelled");
}

