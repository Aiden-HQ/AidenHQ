-- A routine's standing task (filed for its event feed, with no run slot of its own) is marked `standing` in its
-- `created_by`, so a release that starts it again can find it, and a retracted routine's task is found here to close,
-- without a run the routine filed ever being mistaken for one. Tasks filed before this release carry the marker too.
update core.tasks set created_by = created_by || '{"standing": true}'::jsonb
  where status in ('open', 'waiting_owner') and schedule_id is null and chat_agent is null
    and created_by->>'kind' = 'schedule' and created_by->>'standing' is null;

create index tasks_standing_open on core.tasks (workspace_id, assignee_agent_id)
  where status in ('open', 'waiting_owner') and schedule_id is null and (created_by->>'kind') = 'schedule';
