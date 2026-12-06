-- The apps modules declare (phase 3b Task 9). A row is written at the module's publish and kept when the module or the
-- app goes (enabled false), so its name, schema `app_<name>` and login stay claimed by the module that first declared it.
-- The app task (Ask threads, the app's writes' home) arrives with the app runtime; until then task_id stays null.
create table core.apps (
  workspace_id uuid not null references core.workspaces,
  name text not null,
  module text not null,
  owner text not null,
  decl jsonb not null,
  enabled boolean not null default true,
  task_id uuid,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, name)
);
-- Role and schema names are cluster-wide: one workspace claims an app name for good.
create unique index apps_name on core.apps (name);

-- An app's one caller credential (`ahqa_…`): only its hash. Gone when the app is disabled or drops its `calls`.
create table core.app_tokens (
  workspace_id uuid not null,
  app text not null,
  hash text not null unique,
  minted_at timestamptz not null default now(),
  primary key (workspace_id, app),
  foreign key (workspace_id, app) references core.apps (workspace_id, name) on delete cascade
);

-- An app reads the status of its own writes only.
create index writes_app on core.writes (workspace_id, (origin->>'app')) where origin->>'app' is not null;
