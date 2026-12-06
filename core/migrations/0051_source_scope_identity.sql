-- A scope's dispositions name it by its own key, (workspace, source, account, scope), never by joined text: two accounts
-- reading one scope, or names holding a slash, can no longer find each other's uncovered ranges.
alter table core.dispositions add column source text, add column account text, add column scope text;
drop index core.dispositions_open;
create index dispositions_open on core.dispositions (workspace_id, source, account, scope) where outcome = 'window_expired' and resolved_at is null;

-- Cursor status, read from the scope rows themselves (one per account and scope), replacing the per-schema `scope` copy.
create view src_meta.scopes as
  select workspace_id, source, account, scope, state, live as cursor, live_since, high_committed, polled_at, history is not null as history_pending, next_at, last_error
  from core.source_scopes;
comment on view src_meta.scopes is 'Each source scope''s cursor and state, one row per account and scope.';
grant select on src_meta.scopes to aidenhq_app, agents_open;
