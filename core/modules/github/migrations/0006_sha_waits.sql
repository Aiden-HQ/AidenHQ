-- A task waiting on a commit to land on its repository's default branch (`github_wait` with `sha`).
create table task_sha_waits (
  task text not null,
  repo text not null,
  sha text not null,
  armed_at timestamptz not null default now(),
  primary key (task, repo, sha)
);
create index task_sha_waits_repo on task_sha_waits (repo);
