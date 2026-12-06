-- Phase 8: the legacy importer's own rows. Every import step upserts through `cutover.idmap`, so a re-run of a stage
-- changes nothing; `obligations` holds one row per owed legacy item (its durable key is the import key), `seqmap` the
-- legacy event `seq` each imported event took, `runs` and `report` what each stage did and listed.
create schema cutover;

create table cutover.idmap (
  workspace_id uuid not null references core.workspaces,
  kind text not null,
  legacy_id text not null,
  new_id text not null,
  at timestamptz not null default now(),
  primary key (workspace_id, kind, legacy_id),
  unique (workspace_id, kind, new_id)
);

create table cutover.obligations (
  workspace_id uuid not null references core.workspaces,
  key text not null,
  store text not null,
  legacy_state text not null,
  disposition text not null check (disposition in ('imported', 'history', 'reconcile', 'redelivered', 'module')),
  task_id uuid,
  payload jsonb not null default '{}',
  at timestamptz not null default now(),
  primary key (workspace_id, key),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);

create table cutover.seqmap (
  workspace_id uuid not null references core.workspaces,
  legacy_seq bigint not null,
  position bigint not null,
  primary key (workspace_id, legacy_seq)
);

create table cutover.runs (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  stage text not null check (stage in ('pre', 'final', 'tail')),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  counts jsonb not null default '{}',
  primary key (workspace_id, id)
);

create table cutover.report (
  workspace_id uuid not null references core.workspaces,
  kind text not null,
  ref text not null,
  why text not null,
  stage text not null check (stage in ('pre', 'final', 'tail')),
  at timestamptz not null default now(),
  primary key (workspace_id, kind, ref)
);

-- An app schema's foreign keys, set aside while its tables copy one at a time and put back at `tail`.
create table cutover.deferred_fks (
  workspace_id uuid not null references core.workspaces,
  schema text not null,
  tbl text not null,
  name text not null,
  def text not null,
  primary key (workspace_id, tbl, name)
);

grant usage on schema cutover to aidenhq_app;
grant select, insert, update, delete on all tables in schema cutover to aidenhq_app;

-- E8-4: legacy spend carried across the cutover, per day and agent (62 days) and per open task, so the day, month and
-- task limits keep counting instead of resetting mid-month. Retention prunes it with the ledger.
create table core.spend_imported (
  workspace_id uuid not null references core.workspaces,
  day date not null,
  agent_id uuid,
  task_id uuid,
  usd numeric not null check (usd >= 0),
  unique nulls not distinct (workspace_id, day, agent_id, task_id),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);
grant select, insert, update, delete on core.spend_imported to aidenhq_app;

-- E8-4: the ledger view counts the imported day totals, so the day and month limits carry across the cutover. A task's
-- own imported rows (task_id set) feed only its whole-life cap and are already inside its day's total.
create or replace view core.ledger as
  select s.workspace_id, s.id, s.attempt_id, s.step, s.try, s.status, s.day, s.model, s.generation_id, s.at,
         case when s.status <> 'reserved' then s.cost_usd
              when s.parent_id is not null then s.reserved_usd
              else greatest(0, s.reserved_usd - coalesce((select sum(coalesce(c.cost_usd, c.reserved_usd)) from core.spend c
                                                         where c.workspace_id = s.workspace_id and c.parent_id = s.id), 0)) end as usd
  from core.spend s
  union all
  select i.workspace_id, null::uuid, null::text, 'imported', 0, 'settled', i.day, null::text, null::text, i.day::timestamptz, i.usd
  from core.spend_imported i where i.task_id is null;
