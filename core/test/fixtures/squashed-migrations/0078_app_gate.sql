-- The apps gate (phase 3b Task 9). Who may open an app beyond the owner: an app's shared host (with its Access or front-door
-- audience) and the role anyone else gets by default, then roles by email. Edited on the Board's apps page; the gate only reads.
create table core.app_access (
  workspace_id uuid not null,
  app text not null,
  host text unique check (host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
  aud text,
  default_role text not null default 'blocked' check (default_role ~ '^[a-z][a-z0-9-]{1,30}$' and default_role <> 'admin'),
  primary key (workspace_id, app),
  foreign key (workspace_id, app) references core.apps (workspace_id, name) on delete cascade
);
create table core.app_roles (
  workspace_id uuid not null,
  app text not null,
  email text not null check (email = lower(email) and email like '%@%'),
  role text not null check (role ~ '^[a-z][a-z0-9-]{1,30}$'),
  primary key (workspace_id, app, email),
  foreign key (workspace_id, app) references core.apps (workspace_id, name) on delete cascade
);

-- A session on one app host, handed over from the Board: a one-time code (bound to the browser's state nonce), then the
-- session token the gate keeps in its own host-only cookie. Only hashes are stored. Both end with the Board session that
-- handed them out (sign-out, a revoked browser, a new password, a disabled account).
create table core.gate_handoffs (
  code_hash text primary key,
  workspace_id uuid not null,
  user_id uuid not null references core.users (id) on delete cascade,
  board_session uuid not null references auth.session (id) on delete cascade,
  host text not null,
  state text not null,
  expires_at timestamptz not null
);
create table core.gate_sessions (
  token_hash text primary key,
  workspace_id uuid not null,
  user_id uuid not null references core.users (id) on delete cascade,
  board_session uuid not null references auth.session (id) on delete cascade,
  host text not null,
  expires_at timestamptz not null
);
create index gate_sessions_expiry on core.gate_sessions (expires_at);
