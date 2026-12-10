-- Loaded modules: one row per module, refused ones included with their reason. `later` holds the declarations later
-- phases own until their loader reads them.
create table core.modules (
  workspace_id uuid not null references core.workspaces,
  name text not null,
  tier text not null check (tier in ('official', 'local', 'third-party')),
  version text,
  digest text not null,
  state text not null check (state in ('loaded', 'refused')),
  why text,
  later jsonb not null default '{}',
  loaded_at timestamptz not null default now(),
  primary key (workspace_id, name),
  check ((state = 'refused') = (why is not null))
);

-- The one connection-status record (spec 4.9).
create table core.connections (
  workspace_id uuid not null references core.workspaces,
  name text not null,
  module text not null,
  transport jsonb not null,
  status text not null check (status in ('connected', 'needs_connect', 'problem', 'disabled')),
  problem text,
  tools_seen jsonb not null default '[]',
  checked_at timestamptz,
  primary key (workspace_id, name),
  foreign key (workspace_id, module) references core.modules (workspace_id, name) on delete cascade,
  check ((status = 'problem') = (problem is not null))
);

create table core.module_migrations (
  workspace_id uuid not null references core.workspaces,
  module text not null,
  file text not null,
  sha256 text not null,
  applied_at timestamptz not null default now(),
  primary key (workspace_id, module, file),
  foreign key (workspace_id, module) references core.modules (workspace_id, name) on delete cascade
);

-- `review` applies to destructive tools: 'owner' escalates without the AI, 'none' approves without it.
alter table core.tools
  add column review text not null default 'ai' check (review in ('ai', 'owner', 'none')),
  add column sends jsonb,
  add column if not exists input_schema jsonb not null default '{"type":"object"}';

-- The module an agent belongs to, set only by the kernel when it installs the module's agents: a module's calls made
-- outside an attempt run as its `calls.as` agent only when that agent is its own.
alter table core.agents add column module text;

-- A module's own write outside an attempt (E8) has no attempt, task or agent row, like a system or owner write.
alter table core.writes drop constraint writes_origin, add constraint writes_origin check (coalesce(
  (origin is null and attempt_id is not null and task_id is not null and agent_id is not null)
  or (origin->>'kind' in ('system', 'owner', 'module') and attempt_id is null and task_id is null and agent_id is null), false));

-- Which workspace holds a module's schema and logins (cluster-wide names): claimed once, kept through refusal.
create table core.module_schemas (
  workspace_id uuid not null references core.workspaces,
  module text not null,
  schema text not null unique,
  primary key (workspace_id, module)
);
