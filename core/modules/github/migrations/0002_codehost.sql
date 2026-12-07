-- The pull requests the code host opened, recorded once GitHub confirmed each (its number), with the task that opened it:
-- `codehost:facts` answers a push onto a branch from it only while every open PR on that branch is one of this task's.
create table pr_tasks (
  repo text not null,
  number integer not null,
  branch text not null,
  task_id uuid not null,
  opened_at timestamptz not null default now(),
  primary key (repo, number)
);
create index pr_tasks_branch on pr_tasks (repo, branch);
