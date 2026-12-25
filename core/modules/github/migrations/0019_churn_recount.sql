-- Flow's churn recount (`src/churn-pass.ts`): one active recount per repository, keyed to the `churn_queue` row that
-- started it. `churn_recount_prs` is the window snapshot it replays in merge order; a pass commits one PR's cursor,
-- per-file replay state (`churn_files`) and staged counts (`churn_stage`), and publishes `churn_counts` only when the
-- whole snapshot is done.
create table churn_recount (
  repo text primary key,
  queue_number integer not null,
  cursor_seq integer not null default 0
);
create table churn_recount_prs (
  repo text not null,
  seq integer not null,
  pr_number integer not null,
  merged_at timestamptz not null,
  primary key (repo, seq)
);
create table churn_files (
  repo text not null,
  path text not null,
  part integer not null default 0,
  cells jsonb not null,
  primary key (repo, path, part)
);
create table churn_stage (
  repo text not null,
  key text not null,
  kind text not null check (kind in ('added', 'rewritten')),
  pr text not null,
  by_pr text,
  lines integer not null check (lines >= 0),
  days integer,
  merged_at timestamptz not null,
  primary key (repo, key)
);
