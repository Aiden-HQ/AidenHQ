-- A work item keeps its identity (range, effect keys, origin) when a run that did not finish runs again; `exec_gen` counts those
-- executions, so each one gets a fresh box and answers anew. Every existing item is its first execution, so live boxes keep their ids.
-- A parked item (`pending.failed_rev` set, item kept) already reads as parked under the new rules: nothing to convert.
alter table core.work_items add column exec_gen integer not null default 0;

-- Close and reassignment now delete a task's timed wakes; the ones already left on closed or moved tasks go once. A chat's wakes
-- follow the agent's chat as it is now, so they stay.
delete from core.wakes w using core.tasks t
where t.workspace_id = w.workspace_id and t.id = w.task_id and not w.chat
  and (t.status in ('done', 'cancelled') or t.assignee_agent_id is distinct from w.agent_id);

-- The body's own retry wake is gone (a run the machinery lost resumes its kept item); one still armed fires once as a reminder.
update core.wakes set kind = 'reminder', note = 'Your last run on this task ended before finishing. Carry on from where it stands.' where kind = 'retry';

-- A parked item is reported once per episode (`failed:<item>`, claimed before routing). Items already parked were reported under
-- their attempt's key: their episode is claimed here, so an upgrade never tells anyone (the owner included) again.
insert into core.effects (workspace_id, effect_key, work_item, kind)
select p.workspace_id, 'failed:' || p.item, p.item, 'episode' from core.pending p
where p.failed_rev is not null and p.item is not null
on conflict do nothing;
