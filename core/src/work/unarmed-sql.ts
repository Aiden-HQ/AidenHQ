// Work that stays open with nothing armed to move it is a dead end. One predicate (`unarmedSql`) decides, whoever asks: the
// unarmed check (`unarmed.ts`), and a close a module asks for only while the task is still unarmed (a `close_marked` effect
// carrying `unarmed_only`: core/src/work/subscribe.ts, under the task lock). It lives apart from `unarmed.ts` because that
// file's reporting imports `subscribe.ts`, and `subscribe.ts` reads this predicate: no cycle.

/** The event a module filing the task is told through (core/src/work/subscribe.ts delivers it only to that module). */
export const UNARMED_EVENT = "task.unarmed";

const OPEN = "('open', 'waiting_owner')";
// A dependency (blocker or child) is a reachable exit while it is open, is not itself waiting on this task, and is not held by a disabled agent.
const reachable = (via: string, dep: string) => `${via}.status in ${OPEN} and (${via}.assignee_agent_id is null or ${dep}.enabled)
  and not exists (select 1 from core.task_blockers back where back.workspace_id = t.workspace_id and back.task_id = ${via}.id and back.blocker_id = t.id)`;

/**
 * Open tasks an enabled agent holds whose newest work item finished and that have nothing armed in the core's own rows: no run or owed
 * input, no timed wake, no open fact wait, no reachable blocker or child. Exempt as intentional idle: chats, standing tasks (a
 * subscription's), a task whose newest item was stopped or reassigned (`abandoned`), one that never ran (an empty request), and
 * one waiting on a reply, decision or delivery (`waiting_owner`). `claimed`: those whose episode already has its report, or those that do not.
 * Selects the task, its number, its agent and the newest item (the episode).
 */
export const unarmedSql = (ws: string, task: string | null, claimed: boolean): string => `select t.id as task, t.number, t.assignee_agent_id as agent, li.id as item
  from core.tasks t
  join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id and a.enabled
  join lateral (select i.id, i.state from core.work_items i where i.workspace_id = t.workspace_id and i.agent_id = t.assignee_agent_id and i.task_id = t.id
                order by i.ended_at desc nulls first, i.id desc limit 1) li on li.state = 'done'
  where t.workspace_id = ${ws} and ${task === null ? "true" : `t.id = ${task}`} and t.status = 'open' and t.chat_agent is null and t.merged_into is null
    and not exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id and s.task_id = t.id)
    and not exists (select 1 from core.attempts x where x.workspace_id = t.workspace_id and x.task_id = t.id and x.state = 'running')
    and not exists (select 1 from core.pending p where p.workspace_id = t.workspace_id and p.task_id = t.id and p.agent_id = t.assignee_agent_id
                    and (p.live_run is not null or (p.revision > p.acked and (p.failed_rev is null or p.revision > p.failed_rev))))
    and not exists (select 1 from core.wakes k where k.workspace_id = t.workspace_id and k.task_id = t.id)
    and not exists (select 1 from core.fact_waits f where f.workspace_id = t.workspace_id and f.task_id = t.id and f.ended_at is null and f.agent_id = t.assignee_agent_id)
    and not exists (select 1 from core.task_blockers b join core.tasks bt on bt.workspace_id = b.workspace_id and bt.id = b.blocker_id
                    left join core.agents ba on ba.workspace_id = bt.workspace_id and ba.id = bt.assignee_agent_id
                    where b.workspace_id = t.workspace_id and b.task_id = t.id and ${reachable("bt", "ba")})
    and not exists (select 1 from core.tasks c left join core.agents ca on ca.workspace_id = c.workspace_id and ca.id = c.assignee_agent_id
                    where c.workspace_id = t.workspace_id and c.parent_id = t.id and ${reachable("c", "ca")})
    and ${claimed ? "" : "not "}exists (select 1 from core.effects e where e.workspace_id = t.workspace_id and e.effect_key = 'failed:' || li.id)`;
