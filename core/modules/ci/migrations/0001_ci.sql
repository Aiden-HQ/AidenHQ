-- Which orgs' runners this module has asked a registration token for. Only the org, never a token: a token goes to the
-- updater, and a module row would be a second copy of a credential.
create table runners (
  org text primary key,
  state text not null check (state in ('requested', 'removed')),
  requested_at timestamptz,
  changed_at timestamptz not null default now()
);
