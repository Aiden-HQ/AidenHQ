-- One scan round: the pass over every target (the product or instance repo with the host and images, then each other repo and app).
-- Each target is one check; the round is recorded once, as one pass, when every check has ended.
create table rounds (
  id bigserial primary key,
  started_at timestamptz not null default now(),
  recorded_at timestamptz
);
create table scans (
  id bigserial primary key,
  round bigint not null references rounds (id),
  target text not null,
  repo text not null,
  sha text not null,
  -- The first target's check also inventories the host and every running image.
  anchor boolean not null default false,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  check_id text,
  check_hash text,
  -- The other targets that name this same tree: its scan answers for them too.
  also text[] not null default '{}',
  why text,
  started_at timestamptz,
  unique (round, target)
);
-- Where the legacy findings stand in being carried into this store (the cutover's import, or the source's own copy of an
-- install that was cut over before it): no scan starts until `done`, so the first pass settles against what legacy knew.
create table seeded (
  id integer primary key default 1 check (id = 1),
  after text not null default '',
  rows integer not null default 0,
  done boolean not null default false
);
-- Legacy's verdicts (src_security.verdict, imported at the cutover), applied to the findings as `seedRows` carries them in.
create table legacy_verdicts (
  finding_id text primary key, verdict text not null, reason text not null, by_agent text not null, decided_at timestamptz not null,
  at_severity text, at_fixed_version text, at_fix_state text, at_present boolean
);
-- The fix tasks a day has filed, so one pass never floods the fleet.
create table task_days (
  day date primary key,
  n integer not null default 0
);
-- A source package at a version whose fix task was decided, so another vulnerability's or target's copy of it files nothing.
create table task_groups (
  grp text primary key,
  at timestamptz not null default now()
);
