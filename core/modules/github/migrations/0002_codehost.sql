-- The pull requests the code host opened, by the branch they publish and the task that opened them: `codehost:facts`
-- answers a push onto that branch from it (the PR's owner is verified, so the push lands). One row per repo and branch:
-- a replayed or repeated open keeps the task that last opened it.
create table pr_tasks (
  repo text not null,
  branch text not null,
  task_id uuid not null,
  opened_at timestamptz not null default now(),
  primary key (repo, branch)
);
