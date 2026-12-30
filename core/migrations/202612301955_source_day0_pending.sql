-- A first listing can be incomplete: connect still succeeds and keeps existing scopes, and the scopes it could not list are
-- declared by a later reconcile. Until a full listing succeeds, those later scopes still owe the account's Day-0 history
-- window like every other scope declared on first connect. Existing accounts keep the old behavior.
alter table core.source_accounts add column if not exists day0_pending boolean not null default false;

comment on column core.source_accounts.day0_pending is 'The account''s initial scope listing was incomplete; a scope first declared later still owes its Day-0 history window.';
