-- The kernel's non-bypass role. Roles are cluster-wide and other databases in the cluster may migrate at the same time.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'aidenhq_app') then
    create role aidenhq_app nologin nobypassrls;
  end if;
exception when duplicate_object or unique_violation then null;
end $$;
do $$ begin execute format('grant aidenhq_app to %I', current_user); end $$;
-- The role is shared by every database in the cluster, so only this database's own logins may connect to it.
do $$ begin execute format('revoke connect on database %I from public', current_database()); end $$;

create schema auth;

create table core.users (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid() unique,
  email text not null unique,
  name text not null,
  role text not null check (role in ('owner', 'member')),
  email_verified boolean not null default false,
  image text,
  two_factor_enabled boolean not null default false,
  disabled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, id)
);
create unique index users_one_owner on core.users (workspace_id) where role = 'owner';

-- Better Auth's own tables, generated once from its schema (see ADR 0011); keyed by user, so tenancy flows through core.users.
create table auth.session ("id" uuid default gen_random_uuid() not null primary key, "expiresAt" timestamptz not null, "token" text not null unique, "createdAt" timestamptz default current_timestamp not null, "updatedAt" timestamptz not null, "ipAddress" text, "userAgent" text, "userId" uuid not null references core.users (id) on delete cascade);
create table auth.account ("id" uuid default gen_random_uuid() not null primary key, "accountId" text not null, "providerId" text not null, "userId" uuid not null references core.users (id) on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text, "createdAt" timestamptz default current_timestamp not null, "updatedAt" timestamptz not null);
create table auth.verification ("id" uuid default gen_random_uuid() not null primary key, "identifier" text not null, "value" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default current_timestamp not null, "updatedAt" timestamptz default current_timestamp not null);
create table auth.two_factor ("id" uuid default gen_random_uuid() not null primary key, "secret" text not null, "backupCodes" text not null, "userId" uuid not null references core.users (id) on delete cascade, "verified" boolean, "failedVerificationCount" integer, "lockedUntil" timestamptz);
create index session_user_idx on auth.session ("userId");
create index account_user_idx on auth.account ("userId");
create index verification_identifier_idx on auth.verification ("identifier");
create index two_factor_user_idx on auth.two_factor ("userId");

create table core.totp_spent (
  workspace_id uuid not null references core.workspaces,
  user_id uuid not null,
  code text not null,
  until timestamptz not null,
  primary key (user_id, code),
  foreign key (workspace_id, user_id) references core.users (workspace_id, id)
);

create table core.devices (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  user_id uuid not null,
  name text not null,
  key_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  primary key (workspace_id, id),
  foreign key (workspace_id, user_id) references core.users (workspace_id, id)
);

create table core.pair_codes (
  workspace_id uuid not null references core.workspaces,
  code_hash text primary key,
  user_id uuid not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  foreign key (workspace_id, user_id) references core.users (workspace_id, id)
);

create table core.agents (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  key text not null,
  name text not null,
  model text not null,
  reports_to uuid,
  enabled boolean not null default true,
  primary key (workspace_id, id),
  unique (workspace_id, key),
  foreign key (workspace_id, reports_to) references core.agents (workspace_id, id)
);

create table core.grants (
  workspace_id uuid not null references core.workspaces,
  agent_id uuid not null,
  connection text not null,
  tool text not null,
  primary key (workspace_id, agent_id, connection, tool),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id)
);

create table core.tools (
  workspace_id uuid not null references core.workspaces,
  connection text not null,
  tool text not null,
  access text not null check (access in ('read', 'write', 'destructive')),
  signs text,
  needs_owner boolean not null default false,
  primary key (workspace_id, connection, tool)
);

create table core.projects (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  name text not null,
  repos text[] not null default '{}',
  primary key (workspace_id, id),
  unique (workspace_id, name)
);

create table core.tasks (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  number bigint not null,
  title text not null,
  body text not null default '',
  project_id uuid,
  parent_id uuid,
  assignee_agent_id uuid,
  assignee_user_id uuid,
  status text not null default 'open' check (status in ('open', 'waiting_owner', 'done', 'cancelled')),
  waiting_on jsonb,
  created_by jsonb not null,
  created_authority text not null check (created_authority in ('owner', 'external')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, id),
  unique (workspace_id, number),
  check ((assignee_agent_id is null) <> (assignee_user_id is null)),
  check ((waiting_on is not null) = (status = 'waiting_owner')),
  foreign key (workspace_id, project_id) references core.projects (workspace_id, id),
  foreign key (workspace_id, parent_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, assignee_agent_id) references core.agents (workspace_id, id),
  foreign key (workspace_id, assignee_user_id) references core.users (workspace_id, id)
);

create table core.comments (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  task_id uuid not null,
  author jsonb not null,
  authority text not null check (authority in ('owner', 'external')),
  body text not null,
  at timestamptz not null default now(),
  primary key (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);

create table core.attachments (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  task_id uuid not null,
  comment_id uuid,
  name text not null,
  mime text not null,
  bytes bytea not null check (octet_length(bytes) <= 26214400),
  sha256 text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, comment_id) references core.comments (workspace_id, id)
);

create table core.work_items (
  workspace_id uuid not null references core.workspaces,
  id text not null,
  agent_id uuid not null,
  task_id uuid not null,
  from_rev bigint not null,
  to_rev bigint not null,
  origin_key text not null,
  state text not null default 'open' check (state in ('open', 'done', 'abandoned')),
  ended_at timestamptz,
  primary key (workspace_id, id),
  check (from_rev < to_rev),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);

create table core.effects (
  workspace_id uuid not null references core.workspaces,
  effect_key text not null,
  work_item text not null,
  kind text not null,
  ref_id text,
  result jsonb,
  at timestamptz not null default now(),
  primary key (workspace_id, effect_key)
);

create table core.model_outputs (
  workspace_id uuid not null references core.workspaces,
  work_item text not null,
  step text not null,
  output jsonb not null,
  generation_id text,
  at timestamptz not null default now(),
  primary key (workspace_id, work_item, step)
);

create table core.wait_results (
  workspace_id uuid not null references core.workspaces,
  wait text not null,
  payload jsonb not null,
  at timestamptz not null default now(),
  primary key (workspace_id, wait)
);

create table core.pending (
  workspace_id uuid not null references core.workspaces,
  agent_id uuid not null,
  task_id uuid not null,
  due_at timestamptz not null default now(),
  revision bigint not null default 0,
  acked bigint not null default 0,
  live_run text,
  item text,
  seq int not null default 0,
  fails int not null default 0,
  failed_rev bigint,
  primary key (workspace_id, agent_id, task_id),
  check (acked <= revision),
  check (failed_rev is null or failed_rev <= revision),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, item) references core.work_items (workspace_id, id)
);
create index pending_due on core.pending (due_at) where live_run is null;

create table core.inputs (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  agent_id uuid not null,
  task_id uuid not null,
  revision bigint not null,
  key text,
  sender jsonb not null,
  authority text not null check (authority in ('owner', 'external')),
  body jsonb not null,
  at timestamptz not null default now(),
  primary key (workspace_id, id),
  unique (workspace_id, agent_id, task_id, key),
  foreign key (workspace_id, agent_id, task_id) references core.pending (workspace_id, agent_id, task_id)
);

create table core.attempts (
  workspace_id uuid not null references core.workspaces,
  id text not null unique,
  agent_id uuid not null,
  task_id uuid not null,
  spawn_key text not null,
  work_item text not null,
  revision bigint,
  handled bigint,
  authority text not null check (authority in ('owner', 'external')),
  state text not null default 'running' check (state in ('running', 'done', 'refused', 'failed', 'superseded')),
  fence int not null default 0,
  waiting jsonb,
  outcome jsonb,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  why text,
  primary key (workspace_id, id),
  check (waiting is null or state = 'running'),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, work_item) references core.work_items (workspace_id, id)
);

create table core.writes (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  attempt_id text not null,
  task_id uuid not null,
  agent_id uuid not null,
  connection text not null,
  tool text not null,
  args jsonb not null,
  digest text not null,
  effect_key text not null,
  authority text not null check (authority in ('owner', 'external')),
  state text not null default 'intent' check (state in ('intent', 'awaiting_decision', 'sending', 'delivered', 'failed', 'unknown', 'refused', 'cancelled')),
  outcome jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, id),
  unique (workspace_id, effect_key),
  foreign key (workspace_id, attempt_id) references core.attempts (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id)
);
create index writes_open on core.writes (state) where state in ('intent', 'sending', 'unknown');

create table core.decisions (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  task_id uuid not null,
  write_id uuid not null,
  wait_key text not null,
  digest text not null,
  state text not null default 'pending' check (state in ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
  decided_by jsonb,
  via text,
  reason text,
  expires_at timestamptz not null,
  primary key (workspace_id, id),
  unique (workspace_id, write_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, write_id) references core.writes (workspace_id, id)
);

create table core.spend (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  attempt_id text,
  effect_key text not null,
  step text not null,
  try int not null default 0,
  status text not null check (status in ('reserved', 'settled', 'interrupted', 'estimated')),
  reserved_usd numeric not null default 0,
  cost_usd numeric,
  generation_id text,
  model text,
  tokens jsonb,
  at timestamptz not null default now(),
  day date not null default current_date,
  primary key (workspace_id, id)
);
create index spend_reserved on core.spend (status) where status = 'reserved';

create table core.schedules (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  agent_id uuid not null,
  task_template jsonb not null,
  cron text not null,
  tz text not null,
  next_at timestamptz not null,
  last_slot timestamptz,
  primary key (workspace_id, id),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id)
);

create table core.subscriptions (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  agent_id uuid not null,
  task_id uuid,
  kinds text[] not null default '{}',
  sources text[] not null default '{}',
  position bigint not null default 0,
  primary key (workspace_id, id),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);
