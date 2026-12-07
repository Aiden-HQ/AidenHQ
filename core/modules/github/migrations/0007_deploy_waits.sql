-- The live deploy the kernel's `deploy.settled` event last named (one row per product repository), and the tasks waiting for a
-- deploy to carry a commit or a merged pull request (`github_wait` with `until: "deployed"`). `ref` is the commit (as typed,
-- lower case) or `#<number>` for a pull request. `ready`: the commit is on the default branch or the pull request merged (or
-- the change feed does not watch the repo and cannot say), so the next settled deploy is worth asking about.
create table live_deploy (
  repo text primary key,
  release text not null,
  product text not null,
  at timestamptz not null default now()
);
create table task_deploy_waits (
  task text not null,
  repo text not null,
  ref text not null,
  ready boolean not null,
  armed_at timestamptz not null default now(),
  primary key (task, repo, ref)
);
create index task_deploy_waits_repo on task_deploy_waits (repo);
