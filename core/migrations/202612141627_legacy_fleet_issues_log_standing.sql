-- The canonical Fleet issues log predates the standing-task migration and carries
-- `source:fleet-issues-log`; mark the live ones standing so the unarmed detector leaves them alone.
update core.tasks t set created_by = coalesce(t.created_by, '{}'::jsonb) || '{"standing": true}'::jsonb
  where t.status in ('open', 'waiting_owner') and t.created_by->>'standing' is null
    and t.created_by->>'kind' = 'agent' and t.assignee_agent_id is not null
    and t.created_by->>'agent' = t.assignee_agent_id::text
    and exists (select 1 from core.task_markers m
                where m.workspace_id = t.workspace_id and m.task_id = t.id
                  and m.marker = 'source:fleet-issues-log');
