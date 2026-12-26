-- Page restarts are bounded per refused page token rather than per walk: the new column stores, for each walk, every
-- page token whose refusal restarted its listing from page 1 and how many times it was refused. The older `page_restarts`
-- column stays as it was so an older process keeps working; a later release drops it.
alter table core.source_scopes add column if not exists page_refusals jsonb not null default '[]'::jsonb;

comment on column core.source_scopes.page_refusals is 'Per walk, the refused page cursors its listing already restarted from page 1 after, and how many times each was refused.';
