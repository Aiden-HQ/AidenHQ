-- Ship's own state in mod_ship. Each delivered event is processed once, by its position; every effect it owes is returned
-- with it, so a re-delivery returns exactly what the first one did.
create table deliveries (
  position text primary key,
  effects jsonb not null default '[]'
);

-- One row per PR Ship works. `state`: active (rounds run), stopped (a draft or the stop label), held (a cap was reached or a
-- person is needed), closed (merged or closed, nothing left to do).
create table adoptions (
  repo text not null,
  number integer not null,
  state text not null check (state in ('active', 'stopped', 'held', 'closed')),
  via text not null check (via in ('label', 'comment', 'task', 'dependabot')),
  head text not null,
  head_ref text,
  generation integer not null default 1,
  handed_by text,
  held_why text,
  merge_asked text,
  merge_asked_at timestamptz,
  -- How many merge tasks Ship has filed for this PR: each one's marker is its own.
  merge_tries integer not null default 0,
  fork boolean not null default false,
  -- The task that opened the PR (the code host's record), for a fleet task PR: it keeps pushing to its own PR once adopted.
  task text,
  wakes integer not null default 0,
  rounds integer not null default 0,
  at timestamptz not null default now(),
  primary key (repo, number)
);

-- The fixes asked of the Engineer, once per head and kind: the marker the filed task carries.
create table fixes (
  marker text primary key,
  repo text not null,
  number integer not null,
  head text not null,
  generation integer not null default 1,
  -- The core task filed under this marker, learned from its `task.created` event: the only tasks that may push to the PR.
  task text,
  at timestamptz not null default now()
);

-- Open pull requests by people, for the quiet-PR duty: when their author last did anything, and the one nudge sent.
create table watched (
  repo text not null,
  number integer not null,
  author text not null,
  draft boolean not null default false,
  activity timestamptz not null,
  nudged_at timestamptz,
  primary key (repo, number)
);
