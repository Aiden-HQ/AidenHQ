-- Design's own state in mod_design. A run is a review an agent started or a pass filed for an app; a pass holds its app's one
-- slot (unique below) until it finishes, is stopped or runs past two hours. Evidence files are rows (the legacy service kept
-- them under a volume).
create table runs (
  id text primary key,
  target text not null,
  kind text not null check (kind in ('review', 'scan', 'pass')),
  app text,
  task text,
  agent text not null default '',
  model text not null,
  status text not null,
  started timestamptz not null default now(),
  ended timestamptz,
  cost_usd double precision,
  report jsonb,
  depth text,
  mode text,
  trigger text,
  why text,
  slot integer
);
create unique index runs_active on runs (app) where kind = 'pass' and slot = 1;
create index runs_app on runs (app, started desc);

create table evidence (
  run text not null references runs (id) on delete cascade,
  name text not null,
  data text not null, -- base64: the worker's database calls carry JSON
  primary key (run, name)
);

create table issues (
  app text not null,
  repo text not null,
  marker text not null,
  number integer not null,
  primary key (app, repo, marker)
);

-- Events already answered: a replayed batch returns the effects it returned before.
create table deliveries (
  handler text not null,
  position text not null,
  effects jsonb not null,
  primary key (handler, position)
);
