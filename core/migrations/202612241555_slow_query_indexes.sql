-- The Connections page reads each source scope's newest retirement; without this, one scan of dispositions per scope.
create index dispositions_retired on core.dispositions (workspace_id, source, account, scope, at desc) where outcome = 'retired';
-- The summary pass reads the rows it owes a summary.
create index task_search_unsummarised on core.task_search (workspace_id) where base_hash is null or base_hash is distinct from summary_of;
