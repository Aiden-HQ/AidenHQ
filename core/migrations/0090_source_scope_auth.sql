-- A scope the vendor refused for authorization only (an expired or revoked sign-in, an org's SAML SSO, an OAuth app it
-- restricts, a GitHub App not installed) records why and where the owner fixes it, and the scheduler backs it off instead of
-- polling every pass: `auth` is the provider's own message with the connect/authorize link and the run of refusals behind it.
alter table core.source_scopes add column auth jsonb;
alter table core.source_scopes drop constraint source_scopes_state_check;
alter table core.source_scopes add constraint source_scopes_state_check
  check (state in ('starting', 'history', 'live', 'needs_resync', 'needs_authorization', 'retired'));
-- A scope waiting for the owner is still due at `next_at` (the backoff), so it is not left out of the scheduler's own scan.
drop index core.source_scopes_due;
create index source_scopes_due on core.source_scopes (next_at) where live_run is null and state in ('starting', 'history', 'live', 'needs_authorization');

-- The kernel's own reader gains the state: `auth` is null for a scope that is not waiting on the owner.
create or replace view src_meta.scopes as
  select workspace_id, source, account, scope, state, live as cursor, live_since, high_committed, polled_at, history is not null as history_pending, next_at, last_error, auth
  from core.source_scopes;
comment on view src_meta.scopes is 'Each source scope''s cursor and state, one row per account and scope; auth is set while it waits on the owner to authorize.';
grant select on src_meta.scopes to aidenhq_app;
