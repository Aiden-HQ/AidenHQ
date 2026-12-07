-- A one-off review of a pull request link (code_review_run): the focus its asker gave, the base branch its own read of the PR
-- found (a watched PR's row may lag a retarget), and each ask with the runs that answer it.
-- The asker's task hears one summary once every run of its ask has settled, claimed by the event position that tells it.
alter table runs add column focus text, add column base_ref text;
create table asks (
  id text primary key,
  task text,
  runs jsonb not null,
  told_position text,
  created_at timestamptz not null default now()
);
create index asks_untold on asks (created_at) where told_position is null;
