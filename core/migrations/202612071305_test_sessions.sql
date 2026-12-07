-- The test user's sessions (app_page_canary; legacy kernel/src/test-session.ts): one per canary run, minted for the calling
-- agent's own open task on one app the owner named (setting test_user), checked by the gate's test door on every request and
-- revoked when the run ends. A one-time handoff code (bound to its state nonce) is spent once, and only then is the session
-- token made: until the handoff there is no token at all. Only hashes are stored, and rows are kept: with the agent, task,
-- app, expiry and why it ended, the table is the audit.
create table core.test_sessions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references core.workspaces (id) on delete cascade,
  token_hash text unique,
  code_hash text unique,
  state text check (state ~ '^[0-9a-f]{64}$'),
  code_expires_at timestamptz,
  agent_id uuid not null,
  task_id uuid not null,
  app text not null,
  -- The app's shared host when the session was minted: an unshare or a new host ends the session.
  host text not null,
  email text not null check (email = lower(email) and email like '%@%'),
  mode text not null check (mode in ('read', 'test-write')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoke_reason text,
  check ((code_hash is null) = (state is null) and (code_hash is null) = (code_expires_at is null)),
  check (token_hash is null or code_hash is null),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id) on delete cascade,
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id) on delete cascade
);
create index test_sessions_live on core.test_sessions (workspace_id, app) where revoked_at is null;
