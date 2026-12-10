-- A launched agent box's workspace volume and the task it holds. The claim outlives the box's rows (retention purges a
-- terminal session row after 62 days), so a task reassigned to another agent keeps the volume its earlier run made. The
-- reclaim reads it by volume name, beside the box rows and the task's current assignee.
create table core.volume_claims (
  workspace_id uuid not null references core.workspaces,
  volume text not null check (volume ~ '^ws-[0-9a-f]{12}$'),
  task_id uuid not null,
  agent_id uuid not null,
  at timestamp with time zone not null default now(),
  primary key (workspace_id, volume, task_id)
);
create index volume_claims_by_name on core.volume_claims (volume, workspace_id);
-- The reclaim's under-lock owners read the tasks that changed since its inventory: an ownership move (a reassignment) bumps this.
create index tasks_by_updated_at on core.tasks (updated_at);
grant select, insert, update, delete on core.volume_claims to aidenhq_app;
