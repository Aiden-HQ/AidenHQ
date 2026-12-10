-- A scope's dispositions name it by its own key, (workspace, source, account, scope), never by joined text: two accounts
-- reading one scope, or names holding a slash, can no longer find each other's uncovered ranges. Rows written before this
-- take their key from the one scope their subject names; a subject two scopes share stays unkeyed (it was ambiguous).
alter table core.dispositions add column source text, add column account text, add column scope text;
update core.dispositions d set source = s.source, account = s.account, scope = s.scope
  from core.source_scopes s
  where d.subject_kind = 'source' and s.workspace_id = d.workspace_id and d.subject = s.source || '/' || s.account || '/' || s.scope
    and (select count(*) from core.source_scopes x where x.workspace_id = d.workspace_id and d.subject = x.source || '/' || x.account || '/' || x.scope) = 1;
create index dispositions_open_scope on core.dispositions (workspace_id, source, account, scope) where outcome = 'window_expired' and resolved_at is null;

-- Cursor status, read from the scope rows themselves (one per account and scope), replacing the per-schema `scope` copy.
-- The kernel's own reader only: it holds raw vendor cursors and errors.
create view src_meta.scopes as
  select workspace_id, source, account, scope, state, live as cursor, live_since, high_committed, polled_at, history is not null as history_pending, next_at, last_error
  from core.source_scopes;
comment on view src_meta.scopes is 'Each source scope''s cursor and state, one row per account and scope.';
grant select on src_meta.scopes to aidenhq_app;

-- The per-schema copies go: nothing writes them any more. One a module's view still reads stays until that view moves.
do $$
declare s text;
begin
  for s in select schemaname from pg_tables where tablename = 'scope' and schemaname like 'src\_%' and schemaname <> 'src_meta' loop
    begin
      execute format('drop table %I.scope', s);
    exception when dependent_objects_still_exist then
      raise notice 'kept %.scope: a view reads it', s;
    end;
  end loop;
end $$;
