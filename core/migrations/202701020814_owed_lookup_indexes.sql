-- Delivery looks up a subscription's open refusal on every pass that has one.
create index dispositions_refused on core.dispositions (workspace_id, subject) where outcome = 'refused' and resolved_at is null;

-- The summary pass's owed rows (src/search/search.ts summaryDue), oldest first. The planner took the old partial index's
-- `is distinct from` for nearly every row and never read it; an indexed expression gets statistics of its own, which `analyze`
-- fills now.
create index task_search_summary_owed on core.task_search ((coalesce(base_hash = summary_of, false)), updated_at);
drop index core.task_search_unsummarised;
analyze core.task_search;
