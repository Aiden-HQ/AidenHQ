-- What the Board shows on a task beyond phase 1's model: labels, priority, the owner's planning bucket and day, the
-- carried-over count, the recurring link, a per-task executor override and merges; per-user reads, snoozes and the
-- seen position; the task search index (hybrid pgvector + FTS). Bucket keys are the legacy board's own.
alter table core.tasks
  add column labels text[] not null default '{}',
  add column priority text not null default 'none' check (priority in ('none', 'low', 'medium', 'high', 'urgent')),
  add column bucket text check (bucket in ('triage', 'today', 'tomorrow', 'later', 'backlog')),
  add column bucket_rank double precision,
  add column plan_on date,
  add column bucket_since date,
  add column schedule_id uuid,
  add column executor jsonb,
  add column merged_into uuid,
  add column stale_at timestamptz,
  add constraint tasks_bucket_owner check (bucket is null or assignee_user_id is not null),
  add constraint tasks_schedule_fk foreign key (workspace_id, schedule_id) references core.schedules (workspace_id, id) on delete set null (schedule_id),
  add constraint tasks_merged_fk foreign key (workspace_id, merged_into) references core.tasks (workspace_id, id),
  add constraint tasks_merged_self check (merged_into is null or merged_into <> id);
-- Tasks a routine already filed point at their schedule (while it still exists).
update core.tasks t set schedule_id = (t.created_by->>'schedule')::uuid
  where t.created_by->>'kind' = 'schedule'
    and exists (select 1 from core.schedules s where s.workspace_id = t.workspace_id and s.id = (t.created_by->>'schedule')::uuid);
create index tasks_bucket on core.tasks (workspace_id, assignee_user_id, bucket) where bucket is not null;

create table core.labels (
  workspace_id uuid not null references core.workspaces,
  name text not null check (length(name) between 1 and 60),
  color text not null default 'gray',
  primary key (workspace_id, name)
);

create table core.task_reads (
  workspace_id uuid not null references core.workspaces,
  user_id uuid not null,
  task_id uuid not null,
  at timestamptz not null default now(),
  primary key (workspace_id, user_id, task_id),
  foreign key (workspace_id, user_id) references core.users (workspace_id, id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);

-- `ref` names what is snoozed on Home: `task:<id>` or `decision:<id>`.
create table core.snoozes (
  workspace_id uuid not null references core.workspaces,
  user_id uuid not null,
  ref text not null,
  until timestamptz not null,
  primary key (workspace_id, user_id, ref),
  foreign key (workspace_id, user_id) references core.users (workspace_id, id)
);

-- The event position up to which a user has seen "Since you last looked".
create table core.user_seen (
  workspace_id uuid not null references core.workspaces,
  user_id uuid not null,
  position bigint not null default 0,
  primary key (workspace_id, user_id),
  foreign key (workspace_id, user_id) references core.users (workspace_id, id)
);

create extension if not exists vector;

-- One row per task: the search document, its tsvector, and its embedding once computed (exact scan, no ANN index).
create table core.task_search (
  workspace_id uuid not null references core.workspaces,
  task_id uuid not null,
  doc text not null,
  tsv tsvector not null,
  summary text,
  tags text[],
  content_hash text not null,
  embed_hash text,
  -- A failed embedding backs off: `embed_tries` failures so far (each retry is its own spend key), none before `embed_after`.
  embed_tries int not null default 0,
  embed_after timestamptz,
  model text,
  embedding vector(3072),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, task_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id)
);
create index task_search_tsv on core.task_search using gin (tsv);
create index task_search_stale on core.task_search (workspace_id) where embed_hash is distinct from content_hash;

-- Where the search indexer has read to in the event log, per workspace.
create table core.task_search_cursor (
  workspace_id uuid primary key references core.workspaces,
  position bigint not null default 0
);

grant select, insert, update, delete on core.labels, core.task_reads, core.snoozes, core.user_seen, core.task_search, core.task_search_cursor to aidenhq_app;
