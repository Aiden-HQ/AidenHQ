-- A task waits on a fact a module (or the write record) will report: the waiting task, the source, a correlation key. The row ends
-- when the source reports the fact (one wake, in the same transaction) or when the task closes.
create table core.fact_waits (
  workspace_id uuid not null references core.workspaces(id),
  task_id uuid not null,
  source text not null,
  key text not null,
  label text not null,
  -- The agent that held the task and the recipe scope of the run that armed it: the end wakes that agent with that scope, or nobody.
  agent_id uuid,
  tools text[],
  armed_at timestamptz not null default now(),
  ended_at timestamptz,
  outcome text,
  primary key (workspace_id, task_id, source, key),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);
-- The source's end looks a key up among the open rows.
create index fact_waits_open on core.fact_waits (workspace_id, source, key) where ended_at is null;
grant select, insert, update, delete on core.fact_waits to aidenhq_app;

-- When the kernel last tried to prove an unknown write at its vendor (null: never): the proof pass tries each once, then
-- again only while a task waits on it.
alter table core.writes add column proved_at timestamptz;
