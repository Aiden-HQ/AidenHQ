-- What the owner was told, and how: one row per notice is the dedupe record, the delivery queue and the ledger
-- `core__notify_recent` reads. A notice is committed with its resolved channel order before any channel is tried, and each
-- try is a system write keyed `notice:<id>:<channel>:<try>`, so a restart re-files the same try and never sends twice.
create table core.notices (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  -- The `notice.owner` event it came from (`event:<position>`): one notice per event.
  source text not null,
  task_id uuid,
  kind text not null check (kind in ('decision', 'done', 'fyi', 'alert', 'report')),
  text text not null,
  dedupe_key text not null,
  state text not null check (state in ('queued', 'delivered', 'unknown', 'muted', 'duplicate')),
  -- The channel modules to try, in order, and the index of the next one; `channel` is the one that delivered or was last tried.
  channels text[] not null default '{}',
  at int not null default 0,
  channel text,
  write_id uuid,
  attempts int not null default 0,
  next_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  primary key (workspace_id, id),
  unique (workspace_id, source)
);
create index notices_due on core.notices (workspace_id, next_at) where state = 'queued';
create index notices_dedupe on core.notices (workspace_id, dedupe_key, created_at);
grant select, insert, update on core.notices to aidenhq_app;

-- How far the notice intake has read the event log's `notice.owner` events. An install that already has a log starts at
-- its head, so the notices it held before this table existed are not all sent at once; a new workspace starts at 0.
create table core.notice_cursor (
  workspace_id uuid primary key references core.workspaces,
  position bigint not null default 0
);
insert into core.notice_cursor (workspace_id, position) select workspace_id, position from events.heads;
grant select, insert, update on core.notice_cursor to aidenhq_app;
