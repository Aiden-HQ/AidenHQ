-- A module's ticks (manifest `ticks:`): the scheduler posts `<module>.tick` at each slot for the module's own subscriber,
-- with no agent and no task. Written by the module's declarations, retracted with them.
create table core.module_ticks (
  workspace_id uuid not null references core.workspaces,
  module text not null,
  name text not null,
  cron text not null,
  tz text not null,
  next_at timestamptz not null,
  primary key (workspace_id, module, name)
);
