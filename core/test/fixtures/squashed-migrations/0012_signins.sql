-- The accounts a connection holds credentials for (the tokens themselves are vault files), at most one the default.
create table core.connection_accounts (
  workspace_id uuid not null references core.workspaces,
  connection text not null,
  account text not null check (account ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'),
  is_default boolean not null default false,
  connected_at timestamptz not null default now(),
  primary key (workspace_id, connection, account),
  foreign key (workspace_id, connection) references core.connections (workspace_id, name) on delete cascade
);
create unique index connection_accounts_one_default on core.connection_accounts (workspace_id, connection) where is_default;

-- A browser sign-in in flight: redeemed once, by its callback path, within ten minutes. Only the state's hash is kept.
create table core.signin_states (
  workspace_id uuid not null references core.workspaces,
  state_hash text primary key,
  connection text not null,
  account text not null,
  callback_path text not null,
  redirect_uri text not null,
  verifier text not null,
  client_id text not null,
  token_endpoint text not null,
  issuer text not null,
  -- The destination the grant is for (MCP address or API base, resource, tenant), as at start.
  binding text not null,
  return_to text,
  -- Set when its callback arrives; the row goes when the grant is saved, or when the account is disconnected.
  used_at timestamptz,
  expires_at timestamptz not null,
  foreign key (workspace_id, connection) references core.connections (workspace_id, name) on delete cascade
);

-- The redirect origin each sign-in client last landed with: a hand-made client keeps the list it was made with.
create table core.signin_redirects (
  workspace_id uuid not null references core.workspaces,
  connection text not null,
  client_id text not null,
  origin text not null,
  landed_at timestamptz not null default now(),
  primary key (workspace_id, connection, client_id),
  foreign key (workspace_id, connection) references core.connections (workspace_id, name) on delete cascade
);
