-- A silent baseline that a disconnect interrupts keeps its last page here while the scope is retired, so a reconnect
-- resumes the walk where it stopped instead of reading only the live gap and losing the records it had not reached.
alter table core.source_scopes add column baseline_cursor jsonb;

comment on column core.source_scopes.baseline_cursor is 'A silent baseline''s last page, kept while its scope is retired so a reconnect resumes it.';
