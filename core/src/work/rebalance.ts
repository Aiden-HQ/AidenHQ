import { z } from "zod";
import { AgentId, Authority, Input, TaskId, WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { applyPending, applyTask, enqueue, notice, type W, type WorkDeps } from "./tasks.ts";
import { rank, recordOf } from "./teams.ts";

// A never-started task on a busy team member goes to a free one (legacy `move`, wakes.ts). The router placed it (core.team_routes:
// never one assigned straight to a member), its member holds as many slots as its max_parallel while another member of the team
// has a free one, and no attempt ever ran it (a task that ran keeps its member: its session is there). The task is scored again
// with itself counted as nobody's load, and moves only to a member with a free slot that scores strictly higher than the one it
// is on. What was queued for the old member moves with it, each input as it came (sender, authority, tools).

const LIMIT = 100;
// A task is looked at again no sooner than this after a pass found it better where it is.
const RECHECK = "1 minute";
// Slots a member holds: runs spawned and not yet started, or running (a run parked on a wait holds none), as admission counts them.
const SLOTS = (m: string) => `(select count(*) from core.pending q join core.engine_runs er on er.run = q.live_run where q.workspace_id = ${m}.workspace_id and q.agent_id = ${m}.id and er.holds_slot)`;
// The task is still the router's, never run, and waiting on its member's cap while a member of the same team has room.
const MOVABLE = `
  not r.blocked and t.status = 'open' and t.assignee_agent_id = r.member
  and not exists (select 1 from core.attempts a where a.workspace_id = r.workspace_id and a.task_id = r.task_id)
  and exists (select 1 from core.pending p where p.workspace_id = r.workspace_id and p.agent_id = r.member and p.task_id = r.task_id and p.live_run is null and p.revision > p.acked)
  and ${SLOTS("m")} >= m.max_parallel
  and exists (select 1 from core.agents o where o.workspace_id = m.workspace_id and o.template = m.template and o.module = m.module and o.id <> m.id and o.enabled and ${SLOTS("o")} < o.max_parallel)`;
const FROM = `from core.team_routes r
  join core.tasks t on t.workspace_id = r.workspace_id and t.id = r.task_id
  join core.agents m on m.workspace_id = r.workspace_id and m.id = r.member and m.enabled and m.template is not null`;

const Row = z.object({ workspace_id: WorkspaceId, task_id: TaskId });
const Task = z.object({ title: z.string(), body: z.string(), parent_id: TaskId.nullable(), member: AgentId, member_key: z.string(), template_id: AgentId, due_at: z.date() });
const Queued = z.object({ key: z.string().nullable(), sender: z.unknown(), authority: Authority, body: z.unknown(), tools: z.array(z.string()).nullable(), comment_id: z.string().nullable() });

/** Moves each task that qualifies; returns how many moved. */
export async function rebalance(store: Store, deps: WorkDeps): Promise<number> {
  const { rows } = await store.pool.query(
    `select r.workspace_id, r.task_id ${FROM} where (r.checked is null or r.checked < now() - interval '${RECHECK}') and ${MOVABLE} order by r.checked nulls first, r.at limit ${LIMIT}`,
  );
  let moved = 0;
  for (const r of rows.map((x) => Row.parse(x))) {
    const did = await store.tx((tx) => moveOne({ ...deps, tx, ws: r.workspace_id }, r.task_id));
    if (did) moved++;
  }
  return moved;
}

async function moveOne(w: W, task: TaskId): Promise<boolean> {
  const { rows } = await w.tx.query(
    `select t.title, t.body, t.parent_id, r.member, m.key as member_key, (select p.due_at from core.pending p where p.workspace_id = r.workspace_id and p.agent_id = r.member and p.task_id = r.task_id) as due_at,
            (select id from core.agents g where g.workspace_id = m.workspace_id and g.key = m.template and g.module = m.module and g.template is null) as template_id
     ${FROM} where r.workspace_id = $1 and r.task_id = $2 and ${MOVABLE}`,
    [w.ws, task],
  );
  if (!rows[0]) return false;
  const t = Task.parse(rows[0]);
  const ranked = await rank(w.tx, w.ws, t.template_id, { title: t.title, body: t.body, parent: t.parent_id, task });
  if (!ranked) return false;
  // The scoring took the routing locks; a job that started or a slot that filled while it waited is read again, with the route row locked.
  const still = await w.tx.query(`select 1 ${FROM} where r.workspace_id = $1 and r.task_id = $2 and ${MOVABLE} for no key update of r, t`, [w.ws, task]);
  if (!still.rowCount) return false;
  // Only a member with a free slot is somewhere the task can start now.
  const free = new Set((await w.tx.query(`select o.id from core.agents o where o.workspace_id = $1 and o.template = (select template from core.agents where workspace_id = $1 and id = $2) and o.enabled and ${SLOTS("o")} < o.max_parallel`, [w.ws, t.member])).rows.map((x) => String(x.id)));
  const pick = ranked.scored.find((s) => s.id !== t.member && free.has(s.id));
  const here = ranked.scored.find((s) => s.id === t.member);
  if (!pick || !here || pick.score <= here.score) {
    await w.tx.query("update core.team_routes set checked = now() where workspace_id = $1 and task_id = $2", [w.ws, task]);
    return false;
  }
  // What the old member had queued, in order, before the assignment retires its row.
  const queued = (
    await w.tx.query(
      `select i.key, i.sender, i.authority, i.body, i.tools, i.comment_id from core.inputs i join core.pending p on p.workspace_id = i.workspace_id and p.agent_id = i.agent_id and p.task_id = i.task_id
       where i.workspace_id = $1 and i.agent_id = $2 and i.task_id = $3 and i.revision > p.acked order by i.revision`,
      [w.ws, t.member, task],
    )
  ).rows.map((x) => Queued.parse(x));
  await applyTask(w, task, { kind: "assign", to: { agent: pick.id }, by: { kind: "system" }, authority: "external", quiet: true }, { kind: "system" });
  // All of them queue before the first attempt can spawn (it would otherwise end at the first input's revision), due when they were.
  for (const [n, q] of queued.entries())
    await enqueue(w, { agent: pick.id, task, key: `moved:${task}:${q.key ?? n}`, due: t.due_at, hold: true, input: Input.parse({ sender: q.sender, authority: q.authority, body: q.body }), ...(q.comment_id ? { comment: q.comment_id } : {}), ...(q.tools ? { tools: q.tools } : {}) });
  await applyPending(w, { agent: pick.id, task }, { kind: "due", now: w.now() });
  await w.tx.query("update core.team_routes set member = $3, at = now(), checked = null where workspace_id = $1 and task_id = $2", [w.ws, task, pick.id]);
  await notice(w, task, { body: recordOf(ranked, t.member_key, pick), by: { kind: "system" }, effectKey: `rerouted:${task}:${pick.id}` });
  return true;
}
