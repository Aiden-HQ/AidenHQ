-- An agent's persistent log task is standing: it stays open by design between runs, and its agent appends to it with a
-- `note` that wakes no one. The product markers name the log tasks an agent files for itself; mark the live ones so they
-- leave the unarmed detector as this release lands.
update core.tasks t set created_by = coalesce(t.created_by, '{}'::jsonb) || '{"standing": true}'::jsonb
  where t.status in ('open', 'waiting_owner') and t.created_by->>'standing' is null
    and t.created_by->>'kind' = 'agent' and t.assignee_agent_id is not null
    and t.created_by->>'agent' = t.assignee_agent_id::text
    and exists (select 1 from core.task_markers m
                where m.workspace_id = t.workspace_id and m.task_id = t.id
                  and m.marker in ('red-team:log', 'source:red-team:log', 'fleet-steward:log', 'source:fleet-steward:log'));
