import { z } from "zod";
import type { WorkspaceId } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import type { Flow } from "../contract.ts";
import { identifier, iso, Num } from "./common.ts";

const Row = z.object({
  id: z.string(),
  number: Num,
  title: z.string(),
  status: z.enum(["open", "waiting_owner", "done", "cancelled"]),
  key: z.string().nullable(),
  name: z.string().nullable(),
  first: z.date(),
  last: z.date(),
  events: z.array(z.object({ at: z.coerce.date(), kind: z.string() })),
  attempts: Num,
  failed: Num,
});

/** Journeys: the events of each task over the window, grouped by task, newest activity first; attempts and failures are the window's too. */
export async function flow(tx: Tx, ws: WorkspaceId, o: { since: Date; limit: number }): Promise<Flow> {
  const { rows } = await tx.query(
    `select t.id, t.number, t.title, t.status, g.key, g.name, min(l.at) as first, max(l.at) as last,
       (array_agg(json_build_object('at', l.at, 'kind', l.kind) order by l.position desc))[1:12] as events,
       (select count(*) from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.started_at >= $2) as attempts,
       (select count(*) from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.started_at >= $2 and a.state = 'failed') as failed
     from events.log l join core.tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
     where l.workspace_id = $1 and l.at >= $2 group by t.id, t.number, t.title, t.status, g.key, g.name, t.workspace_id order by max(l.position) desc limit $3`,
    [ws, o.since, o.limit],
  );
  return {
    journeys: rows.map((x) => {
      const r = Row.parse(x);
      return {
        task: { id: r.id, identifier: identifier(r.number), title: r.title },
        status: r.status,
        agent: r.key && r.name ? { key: r.key, name: r.name } : null,
        startedAt: iso(r.first),
        lastAt: iso(r.last),
        events: r.events.map((e) => ({ at: iso(e.at), kind: e.kind })).reverse(),
        attempts: r.attempts,
        failed: r.failed,
      };
    }),
  };
}
