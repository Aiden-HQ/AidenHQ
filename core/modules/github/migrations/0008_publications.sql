-- The branches the kernel opened pull requests from for the owner's own app code (`code.publish_app`), recorded before the PR opens
-- (`codehost:published`): `pr_state` tells Ship such a PR is the install's own, as it does a task's.
create table pr_publications (
  repo text not null,
  branch text not null,
  at timestamptz not null default now(),
  primary key (repo, branch)
);
