-- Timed wakes (`core__remind_at`): at `due_at` the agent runs again on its task with the note as that run's input. A wake
-- for a task that is closed or no longer the agent's by then is dropped. One set on the agent's chat follows the chat:
-- it wakes whichever task is the agent's chat when it falls due, so a chat rollover never loses it.
create table core.wakes (
  workspace_id uuid not null references core.workspaces,
  key text not null,
  agent_id uuid not null,
  task_id uuid not null,
  due_at timestamptz not null,
  sender jsonb not null,
  authority text not null,
  note text not null,
  -- The tool scope of the run that set it, kept so the wake's input never widens it (null: unscoped).
  tools text[],
  chat boolean not null default false,
  primary key (workspace_id, key),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);
create index wakes_due on core.wakes (due_at);

grant select, insert, delete on core.wakes to aidenhq_app;
