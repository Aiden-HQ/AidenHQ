-- Settings as live revisioned rows (phase 5). A value lives in its home table: settings here, agent fields in
-- core.agents, grants in core.grants, schedules in core.schedules, module on/off in core.modules. Every save also writes
-- one revision and one change row per subject. Defaults are never stored: no row means the declaration's default.
create table core.settings (
  workspace_id uuid not null references core.workspaces,
  key text not null,
  value jsonb not null,
  primary key (workspace_id, key)
);

-- One counter per subject, locked before any write: a save's base must equal it. `overridden`: someone saved the
-- subject, so a reloaded manifest leaves it alone. `seeded`: the manifest's value, which a reset returns to.
create table core.subject_revs (
  workspace_id uuid not null references core.workspaces,
  subject_key text not null,
  rev int not null default 0 check (rev >= 0),
  overridden boolean not null default false,
  seeded jsonb,
  primary key (workspace_id, subject_key)
);

create table core.revisions (
  workspace_id uuid not null references core.workspaces,
  id uuid not null,
  seq bigint generated always as identity,
  by jsonb not null,
  authority text not null check (authority in ('owner', 'external')),
  via text not null check (via in ('board', 'mcp', 'page', 'agent', 'module', 'import', 'updater')),
  undoes uuid,
  effect_key text,
  host_state text check (host_state in ('pending', 'applied', 'superseded', 'failed')),
  host_detail text,
  at timestamptz not null default now(),
  primary key (workspace_id, id),
  unique (workspace_id, effect_key),
  foreign key (workspace_id, undoes) references core.revisions (workspace_id, id)
);
create index revisions_host_pending on core.revisions (workspace_id, seq) where host_state = 'pending';

create table core.revision_changes (
  workspace_id uuid not null references core.workspaces,
  revision_id uuid not null,
  subject_key text not null,
  subject jsonb not null,
  before jsonb,
  before_inherited boolean not null,
  after jsonb,
  rev int not null check (rev > 0),
  primary key (workspace_id, revision_id, subject_key),
  foreign key (workspace_id, revision_id) references core.revisions (workspace_id, id)
);
create index revision_changes_subject on core.revision_changes (workspace_id, subject_key, rev);

-- Subject fields phase 3a may add first, with the same definitions.
alter table core.agents add column if not exists rules text;
alter table core.schedules
  add column if not exists paused boolean not null default false,
  add column if not exists model text;

grant select, insert, update, delete on core.settings, core.subject_revs, core.revisions, core.revision_changes to aidenhq_app;

-- A module's on/off switch and its pin (the `module` subject's home). 3a's table records the loaded tree; settings
-- records whether the owner enabled it and which marketplace or local source it came from.
alter table core.modules
  add column if not exists enabled boolean not null default false,
  add column if not exists source jsonb;
