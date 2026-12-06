-- Phase 4: the source runner. Scope and account rows, dispositions, the routing and summon tables Task 5 fills, the
-- subscription columns Task 6 uses, and the shared `src_meta` every `src_*` schema writes through.

-- Readers of source views (agents' warehouse reads). Roles are cluster-wide, so another database may have made it.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'agents_open') then
    create role agents_open nologin nobypassrls;
  end if;
exception when duplicate_object or unique_violation then null;
end $$;

-- One sequence for every source row and change, allocated under the workspace's head lock, so `seq > cursor` never
-- misses a late commit. The writer and the schema roles reach it through USAGE only.
create schema src_meta;
revoke all on schema src_meta from public;
create sequence src_meta.seq;
grant usage on schema src_meta to aidenhq_app, agents_open;
grant usage on sequence src_meta.seq to aidenhq_app;

-- One row per pass (`status` null), plus `gap` markers (a repaired cursor) and `retired` markers, as legacy readers expect.
create table src_meta.ingest_run (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references core.workspaces,
  source text not null,
  scope text not null,
  started_at timestamptz not null,
  finished_at timestamptz not null default now(),
  rows integer not null default 0,
  error text,
  commit text,
  status text check (status in ('gap', 'retired')),
  total integer,
  fetched integer,
  finished boolean,
  detail text
);
create index ingest_run_source on src_meta.ingest_run (workspace_id, source, finished_at desc);
grant select, insert on src_meta.ingest_run to aidenhq_app;
grant select on src_meta.ingest_run to agents_open;

-- Which workspace holds a source's schema and owner login (cluster-wide names), and the DDL last applied.
create table core.source_schemas (
  workspace_id uuid not null references core.workspaces,
  source text not null,
  module text not null,
  schema text not null unique,
  ddl_sha256 text,
  -- The views the current declaration publishes (removed ones stay in the schema but are granted to no reader).
  views text[] not null default '{}',
  applied_at timestamptz,
  primary key (workspace_id, source)
);

-- A connected account of a source, in the workspace that holds the source's schema. `live` gates listeners and passes
-- (the cutover imports accounts with it false); `live_since` is the connect time that decides whether a pushed item is
-- news; `disconnected_at` is set by the owner's disconnect, so no reconcile restarts the account's scopes.
create table core.source_accounts (
  workspace_id uuid not null references core.workspaces,
  source text not null,
  account text not null,
  live boolean not null default true,
  live_since timestamptz not null,
  approved text[],
  position text,
  lease_holder text,
  lease_until timestamptz,
  disconnected_at timestamptz,
  primary key (workspace_id, source, account),
  foreign key (workspace_id, source) references core.source_schemas (workspace_id, source),
  check ((lease_holder is null) = (lease_until is null))
);

-- The scope lifecycle (S1-S11). Exactly one pass owns a running scope (`live_run`); `next_at` is when the scheduler
-- spawns the next one.
create table core.source_scopes (
  workspace_id uuid not null references core.workspaces,
  source text not null,
  account text not null,
  scope text not null,
  state text not null check (state in ('starting', 'history', 'live', 'needs_resync', 'retired')),
  retire text not null check (retire in ('keep', 'purge')),
  live_since timestamptz,
  live jsonb,
  history jsonb,
  high_committed timestamptz,
  polled_at timestamptz,
  repaired_from jsonb,
  module_state jsonb not null default '{}',
  history_days integer not null check (history_days >= 0),
  every_ms bigint not null check (every_ms >= 0),
  resync jsonb,
  next_at timestamptz,
  live_run text,
  runs integer not null default 0,
  fails integer not null default 0,
  last_error text,
  repairs integer not null default 0,
  retired_at timestamptz,
  primary key (workspace_id, source, account, scope),
  foreign key (workspace_id, source, account) references core.source_accounts (workspace_id, source, account),
  check ((state = 'retired') = (retired_at is not null)),
  check (state = 'starting' or state = 'retired' or (live is not null and live_since is not null)),
  check ((state = 'history') = (history is not null)),
  check (state <> 'retired' or live_run is null)
);
create index source_scopes_due on core.source_scopes (next_at) where live_run is null and state in ('starting', 'history', 'live');

-- The one searchable record of "why didn't X reach Y".
create table core.dispositions (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  at timestamptz not null default now(),
  subject_kind text not null check (subject_kind in ('source', 'subscription', 'event')),
  subject text not null,
  position bigint,
  source_id text,
  outcome text not null check (outcome in ('refused', 'held', 'released', 'echo', 'poison', 'window_expired', 'resynced', 'replayed', 'repaired', 'retired', 'too_large', 'invalid_item')),
  why text not null,
  detail jsonb not null default '{}',
  resolved_at timestamptz,
  tsv tsvector generated always as (to_tsvector('simple', subject || ' ' || outcome || ' ' || why || ' ' || coalesce(source_id, ''))) stored,
  primary key (workspace_id, id)
);
create index dispositions_tsv on core.dispositions using gin (tsv);
create index dispositions_at on core.dispositions (workspace_id, at);
create index dispositions_open on core.dispositions (workspace_id, subject) where outcome = 'window_expired' and resolved_at is null;

-- Routing (Task 5) and the cutover importer write these; their shape is an interface.
create table core.event_routes (
  workspace_id uuid not null references core.workspaces,
  position bigint not null,
  route text not null check (route in ('deliver', 'held', 'pending', 'released')),
  task_id uuid,
  primary key (workspace_id, position),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);

create table core.summon_claims (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  connection text not null,
  conversation text not null,
  message text not null,
  agent_id uuid not null,
  state text not null check (state in ('pending', 'filed', 'released', 'closed')),
  events bigint[] not null default '{}',
  task_id uuid,
  reacted_at timestamptz,
  react_result jsonb,
  opened_at timestamptz not null default now(),
  released_at timestamptz,
  primary key (workspace_id, id),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);
create unique index summon_claims_open on core.summon_claims (workspace_id, connection, conversation, agent_id) where state in ('pending', 'filed');

create table core.summon_releases (
  workspace_id uuid not null references core.workspaces,
  claim_id uuid not null,
  original_position bigint not null,
  copy_position bigint not null,
  primary key (workspace_id, copy_position),
  foreign key (workspace_id, claim_id) references core.summon_claims (workspace_id, id)
);

-- Module subscribers and the router (Task 6 and 5): who owns the row, its selector, and its poison and resync state.
alter table core.subscriptions
  alter column agent_id drop not null,
  add column owner_kind text not null default 'agent' check (owner_kind in ('agent', 'module', 'router')),
  add column module text,
  add column handler text,
  add column filter jsonb,
  add column tries integer not null default 0,
  add column state text not null default 'active' check (state in ('active', 'behind')),
  add constraint subscriptions_owner check (
    (owner_kind = 'agent' and agent_id is not null and module is null)
    or (owner_kind = 'module' and module is not null and handler is not null and agent_id is null)
    or (owner_kind = 'router' and agent_id is null and module is null));
create unique index subscriptions_one_router on core.subscriptions (workspace_id) where owner_kind = 'router';

grant select, insert, update, delete on all tables in schema core to aidenhq_app;
