-- A routine's standing task (filed for its event feed, with no run slot of its own) is marked `standing` in its
-- `created_by`, so a release that starts it again can find it, and a retracted routine's task is found here to close,
-- without a run the routine filed ever being mistaken for one. Tasks filed before this release carry the marker too.
-- Only a task certain to be a standing one is marked: one a subscription holds, or one whose creator schedule still
-- exists (a run of a live schedule always carries its schedule_id, so a run is never marked).
update core.tasks t set created_by = created_by || '{"standing": true}'::jsonb
  where t.status in ('open', 'waiting_owner') and t.schedule_id is null and t.chat_agent is null
    and t.created_by->>'kind' = 'schedule' and t.created_by->>'standing' is null
    and (exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id and s.task_id = t.id)
      or exists (select 1 from core.schedules sc where sc.workspace_id = t.workspace_id and sc.id::text = t.created_by->>'schedule'));

create index tasks_standing_open on core.tasks (workspace_id, assignee_agent_id)
  where status in ('open', 'waiting_owner') and schedule_id is null and (created_by->>'kind') = 'schedule';
