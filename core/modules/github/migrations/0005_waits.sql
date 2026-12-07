-- A task waiting on a pull request or issue to close or merge (`github_wait`), and the effects each feed event owed it
-- (a re-delivered event returns the first delivery's).
create table task_waits (
  task text not null,
  repo text not null,
  number integer not null,
  armed_at timestamptz not null default now(),
  primary key (task, repo, number)
);
create index task_waits_ref on task_waits (repo, number);
create table wait_deliveries (
  position text primary key,
  effects jsonb not null
);
