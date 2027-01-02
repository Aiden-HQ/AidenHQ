-- A run's launch reads its task's latest boxes, and a box's inbox reads the earlier boxes of its run, every few seconds.
create index sandboxes_task on core.sandboxes (workspace_id, task_id, created_at) where task_id is not null;

-- The embedding pass's owed rows (src/search/search.ts embedDue), oldest first: as for summaries, the planner took the old partial
-- index's `is distinct from` for nearly every row, and an indexed expression gets statistics of its own.
create index task_search_embed_owed on core.task_search ((coalesce(embedded_hash = doc_hash, false)), updated_at);
drop index core.task_search_stale_doc;
analyze core.task_search;
