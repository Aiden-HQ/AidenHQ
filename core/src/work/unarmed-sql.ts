
// The one predicate for work left open with nothing armed (see unarmed.ts); its own file so the subscriber can recheck it under a lock.

/** The report key of an item (its unresolved episode). A requester keeps it once per item; a filing module's claim is released when
 *  the item runs again, so each execution gets its own unarmed report. */
export const episodeKey = (item: string) => `failed:${item}`;

const OPEN = "('open', 'waiting_owner')";
// A dependency (blocker or child) is a reachable exit while it is open, is not itself waiting on this task, and is not held by a disabled agent.
const reachable = (via: string, dep: string) => `${via}.status in ${OPEN} and (${via}.assignee_agent_id is null or ${dep}.enabled)
  and not exists (select 1 from core.task_blockers back where back.workspace_id = t.workspace_id and back.task_id = ${via}.id and back.blocker_id = t.id)`;

const PARKED = `li.state = 'open' and exists (select 1 from core.pending pk where pk.workspace_id = t.workspace_id and pk.task_id = t.id and pk.agent_id = t.assignee_agent_id
  and pk.item = li.id and pk.live_run is null and pk.failed_rev is not null and pk.revision <= pk.failed_rev)`;

/**
 * Open tasks an enabled agent holds whose newest work item finished and that have nothing armed in the core's own rows: no run or owed
 * input, no timed wake, no open fact wait, no reachable blocker or child. Exempt as intentional idle: chats, standing tasks (a
 * subscription's), a task whose newest item was stopped or reassigned (`abandoned`), one that never ran (an empty request), and
 * one waiting on a reply, decision or delivery (`waiting_owner`: an owner's wait, a typed fact wait and an open blocker or child all
 * arm a task, so no backstop ends it). `claimed`: those whose episode already has its report, or those that do not.
 * `parked`: instead of a finished item, the newest item is one that parked (a failure or refusal its run left owed, nothing run since):
 * the same task with nothing armed, reported when it parks (the subscriber's `unarmed_item` guard accepts either). Selects the task, its number, its agent and the newest item (the episode).
 */
export const unarmedSql = (ws: string, task: string | null, claimed: boolean, parked = false): string => `select t.id as task, t.number, t.assignee_agent_id as agent, li.id as item, li.exec_gen as gen
  from core.tasks t
  join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id and a.enabled
  join lateral (select i.id, i.state, i.exec_gen from core.work_items i where i.workspace_id = t.workspace_id and i.agent_id = t.assignee_agent_id and i.task_id = t.id
                order by i.ended_at desc nulls first, i.id desc limit 1) li on ${parked ? PARKED : "li.state = 'done'"}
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
