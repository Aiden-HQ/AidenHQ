-- The agent loop's schema (phase 2). Columns phase 3a or phase 5 may add first use IF NOT EXISTS with the same definition.
alter table core.agents
  add column if not exists handbook text not null default '',
  add column if not exists skills text[] not null default '{}',
  add column if not exists effort text,
  add column if not exists models jsonb not null default '{}',
  add column if not exists max_parallel int not null default 1 check (max_parallel between 1 and 10),
  add column chat_task uuid,
  add foreign key (workspace_id, chat_task) references core.tasks (workspace_id, id);

alter table core.tools
  add column if not exists description text not null default '',
  add column if not exists input_schema jsonb not null default '{"type":"object"}',
  add column fenced boolean not null default true;

-- The comment a P1 input carries, so a work item's thread is selected by revision, never by clock.
alter table core.inputs
  add column comment_id uuid,
  add foreign key (workspace_id, comment_id) references core.comments (workspace_id, id);

-- A notice is a labelled agent line that wakes no one.
alter table core.comments add column kind text not null default 'comment' check (kind in ('comment', 'notice'));

-- A detached delivery or decision is held by a self-task instead of the task that made the write.
-- `rules`: the access, review and signing rule an attempt's write was recorded under, so a self-task resuming it is
-- checked against those, never against today's alone.
alter table core.writes
  add column rules jsonb,
  add column wait_task uuid,
  add foreign key (workspace_id, wait_task) references core.tasks (workspace_id, id);

-- A task's settled spend that retention pruned from core.spend, so its cap still counts calls past the ledger's window.
-- Its own table, so the retention pass never takes a task row lock.
create table core.task_spend_pruned (
  workspace_id uuid not null references core.workspaces,
  task_id uuid not null,
  usd numeric not null default 0 check (usd >= 0),
  primary key (workspace_id, task_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);

-- A keyed workspace reservation (no attempt) names what it pays for.
alter table core.spend add column component text;

create table core.memory (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  agent_id uuid not null,
  fact text not null,
  src text not null,
  day date not null default current_date,
  at timestamptz not null default now(),
  forgotten_at timestamptz,
  primary key (workspace_id, id),
  check (char_length(fact) <= 500 and char_length(src) <= 300),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id)
);
create index memory_live on core.memory (workspace_id, agent_id) where forgotten_at is null;

-- The sha256-16 of a forgotten fact's normalised text, kept for good so the fact is never noted again.
create table core.memory_tombstones (
  workspace_id uuid not null references core.workspaces,
  agent_id uuid not null,
  mark text not null,
  primary key (workspace_id, agent_id, mark),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id)
);

-- The byte-stable request prefix, stored once per distinct text: rev = sha256(instructions + canonical(tools)).
create table core.context_prefixes (
  workspace_id uuid not null references core.workspaces,
  rev text not null,
  instructions text not null,
  tools jsonb not null,
  at timestamptz not null default now(),
  primary key (workspace_id, rev)
);

-- The rendered context of a work item, written once by its first attempt; pruned with the item like core.model_outputs.
create table core.contexts (
  workspace_id uuid not null references core.workspaces,
  work_item text not null,
  prefix_rev text not null,
  tail jsonb not null,
  at timestamptz not null default now(),
  primary key (workspace_id, work_item),
  foreign key (workspace_id, work_item) references core.work_items (workspace_id, id),
  foreign key (workspace_id, prefix_rev) references core.context_prefixes (workspace_id, rev)
);

-- A source conversation's marker (`source:<conversation>`) and related markers, so a conversation finds its task.
create table core.task_markers (
  workspace_id uuid not null references core.workspaces,
  marker text not null,
  task_id uuid not null,
  primary key (workspace_id, marker, task_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);
create index task_markers_marker on core.task_markers (workspace_id, marker);

-- Wake overhead per attempt: its first model reservation minus the newest input in its snapshot.
create view core.wake_overhead as
  select a.workspace_id, a.id as attempt_id, n.input_at, s.first_call_at,
         (extract(epoch from s.first_call_at - n.input_at) * 1000)::bigint as ms
  from core.attempts a
  join core.work_items wi on wi.workspace_id = a.workspace_id and wi.id = a.work_item
  join lateral (
    select max(i.at) as input_at from core.inputs i
    where i.workspace_id = wi.workspace_id and i.agent_id = wi.agent_id and i.task_id = wi.task_id
      and i.revision > wi.from_rev and i.revision <= wi.to_rev
  ) n on true
  join lateral (select min(sp.at) as first_call_at from core.spend sp where sp.workspace_id = a.workspace_id and sp.attempt_id = a.id) s on true
  where s.first_call_at is not null;
grant select on core.wake_overhead to aidenhq_app;
