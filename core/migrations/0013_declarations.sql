-- Module declarations become rows (phase 3a Task 7b, E7). The loader writes these in the same transaction as the module's
-- connections and tools, and retracts what a revision no longer declares.

-- A routine is a schedule row keyed `<module>.<routine>` (`#<n>` for each further cron line), so a reload updates its own
-- row. `needs`: the connections that must be connected for a slot to file a task (a slot passes otherwise).
-- `after_connect`: one run the first time that connection is connected; `after_setup` and `trial`: one run when the owner
-- finishes Get started, or sets the agent's teammate up; `owed` holds the one-off runs triggered and not yet filed
-- (they file once the routine is eligible). `paused` and `model` are phase 5's, with its definitions.
-- A routine with no schedule line (only an after_connect, after_setup or trial run, or phase 4's event) has no cron and
-- never comes due on its own.
alter table core.schedules
  alter column cron drop not null,
  alter column tz drop not null,
  add column module text,
  add column key text,
  add column needs text[] not null default '{}',
  add column after_connect text,
  add column after_setup boolean not null default false,
  add column trial boolean not null default false,
  add column owed text[] not null default '{}',
  add column if not exists paused boolean not null default false,
  add column if not exists model text,
  add constraint schedules_key unique (workspace_id, key),
  add constraint schedules_module_key check ((module is null) = (key is null));

-- What the loader last seeded for each (agent, connection) grant, so a revision that stops declaring a grant retracts
-- only what the loader wrote, through the same seed (an owner's saved grant is kept).
create table core.grant_seeds (
  workspace_id uuid not null references core.workspaces,
  agent_id uuid not null,
  connection text not null,
  tools text[] not null,
  primary key (workspace_id, agent_id, connection),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id)
);

-- A module's task labels (phase 5's label set reads them).
create table core.module_labels (
  workspace_id uuid not null references core.workspaces,
  name text not null,
  module text not null,
  color text not null,
  primary key (workspace_id, name),
  foreign key (workspace_id, module) references core.modules (workspace_id, name) on delete cascade
);

-- Entries other modules contribute to a module's extension point, checked against the point's schema. `contributor` is
-- stamped by the loader from the loading module, never taken from the entry.
create table core.module_contributions (
  workspace_id uuid not null references core.workspaces,
  point text not null,
  contributor text not null,
  id text not null,
  entry jsonb not null,
  primary key (workspace_id, point, id),
  foreign key (workspace_id, contributor) references core.modules (workspace_id, name) on delete cascade
);
