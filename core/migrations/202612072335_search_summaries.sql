-- Task search summaries (setting `search_summaries`): `base_hash` is the task's document without its summary, `summary_of`
-- the base_hash the stored summary was written for. A row is summarised while they differ; a failed try backs off.
alter table core.task_search
  add column base_hash text,
  add column summary_of text,
  add column summary_tries integer not null default 0,
  add column summary_after timestamptz;
-- The search rows are rebuilt (they are derived data) so no row keeps text the index now leaves out (hidden comments) or a
-- vector or summary made from it; the indexer re-creates one per task.
delete from core.task_search;
