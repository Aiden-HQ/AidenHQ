-- The only record of a sandbox [R:core.sandbox-one-record]. The launcher keeps no state; the reconciler drives it toward
-- what this row and its work item's current attempt want. `launched_by` is audit only, never authority: a session
-- follows its work item.
create table core.sandboxes (
  workspace_id uuid not null references core.workspaces,
  -- Unique install-wide: the token and the launcher's container names carry no workspace.
  id text not null unique,
  kind text not null check (kind in ('session', 'check', 'build', 'claude')),
  work_item text,
  launched_by text,
  agent_id uuid,
  task_id uuid,
  wait text,
  volume text,
  gen int not null default 1 check (gen >= 1),
  state text not null default 'launching' check (state in ('launching', 'running', 'stopping', 'exited', 'collected')),
  stop_reason text check (stop_reason in ('deadline', 'stopped', 'superseded', 'reassigned', 'disabled', 'closed')),
  spec jsonb not null,
  envelope uuid,
  untrusted boolean not null default false,
  image text,
  deadline_at timestamptz,
  queued_at timestamptz not null default now(),
  started_at timestamptz,
  ended_at timestamptz,
  relaunches int not null default 0 check (relaunches between 0 and 3),
  result jsonb,
  status text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, id),
  check ((kind = 'session') = (work_item is not null)),
  foreign key (workspace_id, work_item) references core.work_items (workspace_id, id),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);
create index sandboxes_live on core.sandboxes (state) where state in ('launching', 'running', 'stopping', 'exited');

-- Task-wide provenance: once a task's code came from outside the repository, every later session on it is untrusted.
create table core.code_untrusted (
  workspace_id uuid not null references core.workspaces,
  task_id uuid not null,
  why text not null,
  at timestamptz not null default now(),
  primary key (workspace_id, task_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);

-- Mid-turn steering: an input delivered to a running harness, and its acknowledgement.
create table core.sandbox_inputs (
  workspace_id uuid not null references core.workspaces,
  sandbox text not null,
  input_id uuid not null,
  delivered_at timestamptz not null default now(),
  acked_at timestamptz,
  primary key (workspace_id, sandbox, input_id),
  foreign key (workspace_id, sandbox) references core.sandboxes (workspace_id, id) on delete cascade
);

-- Prebuilt repo images, keyed by the repo's cache key files.
create table core.repo_images (
  workspace_id uuid not null references core.workspaces,
  repo text not null,
  cache_key text not null,
  image text,
  base_image text not null,
  state text not null check (state in ('building', 'ready', 'failed')),
  build_id text,
  built_at timestamptz,
  why text,
  primary key (workspace_id, repo, cache_key),
  check ((state = 'ready') = (image is not null and built_at is not null))
);

-- Spend envelopes: a harness call is a child row of its session's envelope. A reserved envelope holds only what its
-- children have not used, so the two never double-count. Retention may prune an envelope before its last child.
alter table core.spend
  add column parent_id uuid,
  add constraint spend_parent foreign key (workspace_id, parent_id) references core.spend (workspace_id, id) on delete set null (parent_id);
create index spend_children on core.spend (workspace_id, parent_id) where parent_id is not null;

create or replace view core.ledger as
  select s.workspace_id, s.id, s.attempt_id, s.step, s.try, s.status, s.day, s.model, s.generation_id, s.at,
         case when s.status <> 'reserved' then s.cost_usd
              when s.parent_id is not null then s.reserved_usd
              else greatest(0, s.reserved_usd - coalesce((select sum(coalesce(c.cost_usd, c.reserved_usd)) from core.spend c
                                                         where c.workspace_id = s.workspace_id and c.parent_id = s.id), 0)) end as usd
  from core.spend s;
