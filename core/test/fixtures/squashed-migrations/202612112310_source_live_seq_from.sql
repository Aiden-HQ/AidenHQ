-- Where a scope's live page sequence under way began, committed with its paged cursor: a pass that resumes the sequence
-- after a crash still moves coverage when it finishes (an engine run's journal used to carry it).
alter table core.source_scopes add column live_seq_from timestamptz;
