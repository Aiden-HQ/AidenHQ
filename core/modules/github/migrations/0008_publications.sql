-- The pull requests the kernel opens for the owner's own app code (`code.publish_app`), by the branch it opens each from. The branch is
-- recorded first (`codehost:published`), with no number: a PR from it is the install's own the moment it exists, whatever reaches Ship first.
-- Once GitHub confirmed the open the number is kept, and only that PR is the install's own: a later PR from the same branch name is not.
create table pr_publications (
  repo text not null,
  branch text not null,
  number integer,
  at timestamptz not null default now(),
  primary key (repo, branch)
);
