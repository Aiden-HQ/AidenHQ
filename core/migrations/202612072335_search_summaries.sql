-- Task search summaries (setting `search_summaries`): `base_hash` is the task's document without its summary, `summary_of`
-- the base_hash the stored summary was written for. A row is summarised while they differ; a failed try backs off.
alter table core.task_search
  add column base_hash text,
  add column summary_of text,
  add column summary_tries integer not null default 0,
  add column summary_after timestamptz;
