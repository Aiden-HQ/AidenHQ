-- The Get started steps a user skipped (the model step can't be), and the owner's corrections: "not right" on a task,
-- tied to the agent reply it corrects when one is named, which the evals read as an override of what the agent did.
create table core.get_started (
  workspace_id uuid not null references core.workspaces,
  user_id uuid not null,
  skipped text[] not null default '{}' check (skipped <@ array['teammate', 'reach']),
  primary key (workspace_id, user_id),
  foreign key (workspace_id, user_id) references core.users (workspace_id, id)
);

create table core.corrections (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  task_id uuid not null,
  reply_id uuid,
  comment_id uuid not null,
  body text not null check (char_length(body) between 1 and 500),
  by_user uuid not null,
  at timestamptz not null default now(),
  primary key (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, by_user) references core.users (workspace_id, id),
  foreign key (workspace_id, reply_id) references core.comments (workspace_id, id),
  foreign key (workspace_id, comment_id) references core.comments (workspace_id, id)
);
create index corrections_task on core.corrections (workspace_id, task_id);
