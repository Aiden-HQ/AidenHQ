import { z } from "zod";
import { AgentId, Authority, OPEN_TASK, TaskId, type WriteId } from "../kinds/index.ts";
import { scopeOf } from "../policy/index.ts";
import { enqueue, type W } from "./tasks.ts";

/**
 * A write whose automatic checks ended goes to the agent holding its open task, once: one `write.unresolved` input it settles
 * with `core.write_settle`. The obligation is found by the input's body (kind and write), never its key, so input carried
 * to another task or assignee still counts. A task with no agent, or closed, gets nothing: the write waits in Needs You.
 * A write of a tool the owner grants directly is checked with that same connection's reads, so its input keeps the authority the write had, and its run's scope.
 */
export async function tellUnresolved(w: W, write: WriteId): Promise<void> {
  const { rows } = await w.tx.query(
    `select x.task_id, x.connection, x.tool, t.assignee_agent_id, case when x.rules ->> 'ownerGranted' = 'true' then x.authority else 'external' end as authority,
       case when x.rules ->> 'ownerGranted' = 'true' then a.work_item end as item
     from core.writes x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id left join core.attempts a on a.workspace_id = x.workspace_id and a.id = x.attempt_id
     where x.workspace_id = $1 and x.id = $2 and t.assignee_agent_id is not null and ${OPEN_TASK("t")}`,
    [w.ws, write],
  );
  const r = rows[0];
  if (!r) return;
  const scope = r.item ? await scopeOf(w.tx, w.ws, z.string().parse(r.item)) : null;
  await enqueue(w, {
    agent: AgentId.parse(r.assignee_agent_id),
    task: TaskId.parse(r.task_id),
    key: `write-unresolved:${write}`,
    ...(scope ? { tools: [...scope, "core.write_settle"] } : {}),
    input: { sender: { kind: "system" }, authority: Authority.parse(r.authority), body: { kind: "write.unresolved", write, connection: z.string().parse(r.connection), tool: z.string().parse(r.tool) } },
  });
}
