-- Where a module's subscriptions stood when the module was refused at load. A refused module keeps no subscription (its
-- routines and schedules are retracted), so without this its checkpoint is lost and the next load starts at the head:
-- everything logged while it was refused is never delivered. The subscription made again resumes from here (never further
-- back than the replay window), and a module turned off keeps nothing.
create table core.parked_cursors (
  workspace_id uuid not null references core.workspaces,
  -- `module:<module>:<handler>` for a module's subscriber, `routine:<module>.<routine>` for an event routine's agent.
  key text not null,
  position bigint not null,
  parked_at timestamptz not null default now(),
  primary key (workspace_id, key)
);
