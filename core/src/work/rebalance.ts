import { z } from "zod";
import { AgentId, Authority, TaskId, WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { applyTask, notice, type W, type WorkDeps } from "./tasks.ts";
import { rank, recordOf } from "./teams.ts";

// A never-started task on a busy team member goes to a free one (legacy `move`, wakes.ts). The router placed it (core.team_routes:
// never one assigned straight to a member), its member holds as many slots as its max_parallel while another member of the team
// has a free one, and no attempt ever ran it (a task that ran keeps its member: its session is there). The task is scored again
// with itself counted as nobody's load, and moves only to a member that scores strictly higher than the one it is on.

const LIMIT = 100;
// Slots a member holds: runs spawned and not yet started, or running (a run parked on a wait holds none), as admission counts them.
const SLOTS = (m: string) => `(select count(*) from core.pending q join core.engine_runs er on er.run = q.live_run where q.workspace_id = ${m}.workspace_id and q.agent_id = ${m}.id and er.holds_slot)`;
// The task is still the router's, never run, and waiting on its member's cap while a member of the same team has room.
const MOVABLE = `
  t.status = 'open' and t.assignee_agent_id = r.member
  and not exists (select 1 from core.attempts a where a.workspace_id = r.workspace_id and a.task_id = r.task_id)
  and exists (select 1 from core.pending p where p.workspace_id = r.workspace_id and p.agent_id = r.member and p.task_id = r.task_id and p.live_run is null and p.revision > p.acked)
  and ${SLOTS("m")} >= m.max_parallel
  and exists (select 1 from core.agents o where o.workspace_id = m.workspace_id and o.template = m.template and o.module = m.module and o.id <> m.id and o.enabled and ${SLOTS("o")} < o.max_parallel)`;
const FROM = `from core.team_routes r
  join core.tasks t on t.workspace_id = r.workspace_id and t.id = r.task_id
  join core.agents m on m.workspace_id = r.workspace_id and m.id = r.member and m.enabled and m.template is not null`;

const Row = z.object({ workspace_id: WorkspaceId, task_id: TaskId });
const Task = z.object({ title: z.string(), body: z.string(), parent_id: TaskId.nullable(), authority: Authority, member: AgentId, member_key: z.string(), template_id: AgentId });

/** Moves each task that qualifies; returns how many moved. */
export async function rebalance(store: Store, deps: WorkDeps): Promise<number> {
  const { rows } = await store.pool.query(`select r.workspace_id, r.task_id ${FROM} where ${MOVABLE} order by r.at limit ${LIMIT}`);
  let moved = 0;
  for (const r of rows.map((x) => Row.parse(x))) {
    const did = await store.tx((tx) => moveOne({ ...deps, tx, ws: r.workspace_id }, r.task_id));
    if (did) moved++;
  }
  return moved;
}

async function moveOne(w: W, task: TaskId): Promise<boolean> {
  const { rows } = await w.tx.query(
    `select t.title, t.body, t.parent_id, t.created_authority as authority, r.member, m.key as member_key,
            (select id from core.agents g where g.workspace_id = m.workspace_id and g.key = m.template and g.module = m.module and g.template is null) as template_id
     ${FROM} where r.workspace_id = $1 and r.task_id = $2 and ${MOVABLE}`,
    [w.ws, task],
  );
  if (!rows[0]) return false;
  const t = Task.parse(rows[0]);
  const ranked = await rank(w.tx, w.ws, t.template_id, { title: t.title, body: t.body, parent: t.parent_id, task });
  if (!ranked) return false;
  // The scoring took the team's lock; a job that started or a slot that filled while it waited is read again.
  const still = await w.tx.query(`select 1 ${FROM} where r.workspace_id = $1 and r.task_id = $2 and ${MOVABLE} for no key update of r, t`, [w.ws, task]);
  if (!still.rowCount) return false;
  const pick = ranked.scored[0];
  const here = ranked.scored.find((s) => s.id === t.member);
  if (!pick || !here || pick.id === t.member || pick.score <= here.score) return false;
  await applyTask(w, task, { kind: "assign", to: { agent: pick.id }, by: { kind: "system" }, authority: t.authority }, { kind: "system" });
  await w.tx.query("update core.team_routes set member = $3, at = now() where workspace_id = $1 and task_id = $2", [w.ws, task, pick.id]);
  await notice(w, task, { body: recordOf(ranked, t.member_key), by: { kind: "system" }, effectKey: `rerouted:${task}:${pick.id}` });
  return true;
}
