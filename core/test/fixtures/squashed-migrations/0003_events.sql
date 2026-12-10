-- Positions come from this per-workspace head, locked inside the append transaction, never from a sequence.
create table events.heads (
  workspace_id uuid primary key references core.workspaces,
  position bigint not null default 0,
  pruned_through bigint not null default 0
);

create table events.log (
  workspace_id uuid not null references core.workspaces,
  position bigint not null,
  source text not null,
  source_id text not null,
  kind text not null,
  actor jsonb not null,
  task_id uuid,
  body jsonb not null,
  at timestamptz not null default now(),
  primary key (workspace_id, position),
  unique (workspace_id, source, source_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);
create index log_at on events.log (workspace_id, at);

create view core.owner_disruptions as
  select workspace_id, date_trunc('week', at, 'UTC') as week, kind, task_id
  from events.log
  where kind in ('task.waiting_owner', 'decision.opened', 'notice.owner');

grant usage on schema core, events, auth to aidenhq_app;
grant select, insert, update, delete on all tables in schema core, events, auth to aidenhq_app;
alter default privileges in schema core, events, auth grant select, insert, update, delete on tables to aidenhq_app;
alter default privileges in schema core, events, auth grant usage, select on sequences to aidenhq_app;
