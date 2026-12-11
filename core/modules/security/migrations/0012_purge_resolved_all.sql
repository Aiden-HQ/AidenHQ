-- An out-of-scope finding is unresolved: past the resolved window it keeps its row, with the payload dropped
-- (evidence_only), as evidence for the fix task covering it. The purge's index covers every non-present row.
alter table findings add column evidence_only boolean not null default false;
drop index findings_resolved;
create index findings_resolved on findings (resolved_at) where not present;
