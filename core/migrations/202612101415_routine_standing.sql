-- A routine's standing task (filed for its event feed, with no run slot of its own): starting a release again finds it by
-- this shape, and a retracted routine's task is found here to close.
create index tasks_standing_open on core.tasks (workspace_id, assignee_agent_id)
  where status in ('open', 'waiting_owner') and schedule_id is null and (created_by->>'kind') = 'schedule';
