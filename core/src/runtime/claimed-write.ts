import { z } from "zod";
import { AgentId, AttemptId, TaskId, WorkspaceId, type AttemptRef } from "../kinds/index.ts";
import { holds } from "../policy/index.ts";
import type { Tx } from "../store/index.ts";

const WriteRow = z.object({ workspace_id: z.string(), agent_id: AgentId.nullable(), attempt_id: z.string().nullable(), claimed_by: z.string().nullable() });
const Claimant = z.object({ agent_id: AgentId, task_id: TaskId, fence: z.number(), authority: z.enum(["owner", "external"]) });

type ClaimedWrite = { ws: WorkspaceId; agent: AgentId; attempt: AttemptId };

// The attempt that filed a core write, checked again in the transaction that acts: it still holds its task and the tool.
export async function claimedWrite(tx: Tx, writeId: string, tool: string): Promise<ClaimedWrite | { failed: string }> {
  const row = WriteRow.parse((await tx.query("select workspace_id, agent_id, attempt_id, claimed_by from core.writes where id = $1", [writeId])).rows[0]);
  const ws = WorkspaceId.parse(row.workspace_id);
  const attempt = row.claimed_by ?? row.attempt_id;
  const c = Claimant.safeParse(attempt ? (await tx.query("select agent_id, task_id, fence, authority from core.attempts where workspace_id = $1 and id = $2", [ws, attempt])).rows[0] : undefined);
  if (!attempt || !c.success) return { failed: "stale_authority: no attempt claims this write" };
  const ref: AttemptRef = { ws, agent: c.data.agent_id, task: c.data.task_id, attempt: AttemptId.parse(attempt), fence: c.data.fence, authority: c.data.authority };
  if (!(await holds(tx, ref))) return { failed: "stale_authority: the attempt no longer holds its task" };
  const g = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core' and tool = $3 for share", [ws, ref.agent, tool]);
  if (!g.rowCount) return { failed: `not_granted: the agent no longer holds core.${tool}` };
  return { ws, agent: ref.agent, attempt: ref.attempt };
}
