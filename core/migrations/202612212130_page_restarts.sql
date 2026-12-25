-- Walks whose listing already restarted from page 1 after a refused pagination cursor. Kept in the scope row so the
-- attempt survives a yielded pass or a pass deadline, and cleared when the listing completes or a new one starts.
alter table core.source_scopes add column if not exists page_restarts text[] not null default '{}'::text[]
  check (page_restarts <@ array['live', 'history']::text[]);

comment on column core.source_scopes.page_restarts is 'Walks whose listing restarted from page 1 after a refused pagination cursor.';
