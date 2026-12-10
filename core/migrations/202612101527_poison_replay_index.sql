-- Every consumer pass checks a module subscription for an unresolved poison to replay, oldest first: the lookup was a
-- scan of the workspace's dispositions.
create index dispositions_poison_open on core.dispositions (workspace_id, subject, "position") where outcome = 'poison' and resolved_at is null;
