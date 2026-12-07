-- First-class blockers: a task that waits on other tasks (`task_block`) and resumes by itself once the last of them is
-- done or cancelled. A row lives only while its blocker is open: the blocker's close deletes it, and the last one's
-- delete wakes the blocked task's agent.
create table core.task_blockers (
  workspace_id uuid not null references core.workspaces,
  task_id uuid not null,
  blocker_id uuid not null,
  -- The authority of the run that parked the task: the wake at release carries no more.
  authority text not null check (authority in ('owner', 'external')),
  since timestamptz not null default now(),
  primary key (workspace_id, task_id, blocker_id),
  check (task_id <> blocker_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, blocker_id) references core.tasks (workspace_id, id)
);
create index task_blockers_blocker on core.task_blockers (workspace_id, blocker_id);
