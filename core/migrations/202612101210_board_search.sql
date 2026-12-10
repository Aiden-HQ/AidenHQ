-- A task's durable close time (set on close, cleared on reopen, kept by an import): search summaries cover only recently closed work.
alter table core.tasks add column closed_at timestamptz;
update core.tasks set closed_at = updated_at where status in ('done', 'cancelled');

-- Board reads: children, a schedule's tasks, an agent's latest and running attempts, a task's attempts, a task's events.
create index tasks_children on core.tasks (workspace_id, parent_id) where parent_id is not null;
create index tasks_schedule on core.tasks (workspace_id, schedule_id) where schedule_id is not null;
create index attempts_agent_started on core.attempts (workspace_id, agent_id, started_at desc);
create index attempts_task_started on core.attempts (workspace_id, task_id, started_at desc);
create index attempts_agent_running on core.attempts (workspace_id, agent_id) where state = 'running';
create index log_task on events.log (workspace_id, task_id, position) where task_id is not null;
