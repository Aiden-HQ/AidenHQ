-- Flow's churn counts, held by the module (they were the kernel's `core.flow_churn`): one row per PR's added lines and per PR's rewritten
-- lines, put by key so a recount of the window overwrites the same rows. The `flow_churn_stats` read turns them into Flow's section.
create table churn_counts (
  key text primary key,
  kind text not null check (kind in ('added', 'rewritten')),
  pr text not null,
  by_pr text,
  lines integer not null check (lines >= 0),
  days integer,
  merged_at timestamptz not null
);
create index churn_counts_merged on churn_counts (merged_at);
create index churn_counts_pr on churn_counts (pr);
