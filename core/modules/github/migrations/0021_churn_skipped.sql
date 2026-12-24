-- PRs whose diff is over the churn caps keep only their touched paths, so later recounts forget ownership of those files
-- in merge order without storing the oversized diff.
create table churn_skipped (
  repo text not null,
  number integer not null,
  merged_at timestamptz not null,
  paths text[] not null,
  primary key (repo, number)
);
create index churn_skipped_merged on churn_skipped (repo, merged_at);
