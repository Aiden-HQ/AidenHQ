-- A module that reports its own work failing while it stays up (`module.health` degraded: e.g. Ship's every PR pass failing
-- for 15 minutes), one row while it does; the fleet's settler reads it in fleet_status. Reporting ok removes the row.
create table core.module_health (
  workspace_id uuid not null,
  module text not null,
  detail text not null,
  since timestamptz not null default now(),
  primary key (workspace_id, module),
  foreign key (workspace_id, module) references core.modules (workspace_id, name) on delete cascade
);
