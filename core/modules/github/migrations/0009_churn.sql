-- Flow's churn pass (src/churn-pass.ts). `churn_queue`: merged PRs waiting to be counted (a failed try counts in `tries` and waits until `retry_at`).
-- `churn_prs`: the diffs of PRs merged into a default branch within the churn window, over which each merge's churn is recounted.
create table churn_queue (
  repo text not null,
  number integer not null,
  queued_at timestamptz not null default now(),
  tries integer not null default 0,
  retry_at timestamptz not null default now(),
  primary key (repo, number)
);
create table churn_prs (
  repo text not null,
  number integer not null,
  merged_at timestamptz not null,
  diff text not null,
  primary key (repo, number)
);
create index churn_prs_merged on churn_prs (repo, merged_at);
