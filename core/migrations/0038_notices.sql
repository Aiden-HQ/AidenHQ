-- What the owner was told, and how: one row per notice is the dedupe record, the delivery queue and the ledger
-- `core__notify_recent` reads. A notice is committed with its resolved channel order before any channel is tried, and each
-- try is a system write keyed `notice:<id>:<channel>:<try>`, so a restart re-files the same try and never sends twice.
create table core.notices (
  workspace_id uuid not null references core.workspaces,
  id uuid not null default gen_random_uuid(),
  -- The id `recordNotice` gave it (`<source>:<key>`): one notice per recorded notice.
  source text not null,
  task_id uuid,
  kind text not null check (kind in ('decision', 'done', 'info', 'alert', 'report')),
  text text not null,
  -- Options the owner may pick from, which a channel may render.
  questions jsonb,
  dedupe_key text not null,
  -- digest: a routine notice waiting for the owner's 9:00 digest; digested: in one.
  state text not null check (state in ('queued', 'delivered', 'unknown', 'muted', 'duplicate', 'digest', 'digested')),
  -- The channel modules to try, in order, and the index of the next one; `channel` is the one that delivered or was last tried.
  channels text[] not null default '{}',
  at int not null default 0,
  channel text,
  write_id uuid,
  attempts int not null default 0,
  next_at timestamptz not null default now(),
  -- clock_timestamp: notices taken in from one batch keep their order (the digest lists them in it).
  created_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, id),
  unique (workspace_id, source)
);
create index notices_due on core.notices (workspace_id, next_at) where state = 'queued';
create index notices_dedupe on core.notices (workspace_id, dedupe_key, created_at);
grant select, insert, update on core.notices to aidenhq_app;

-- How far the notice intake has read the event log. An install that already has a log starts at
-- its head, so the notices it held before this table existed are not all sent at once; a new workspace starts at 0.
-- `last_channel`: the channel module the owner last wrote from (it goes first); `digest_date`: the owner-local day of
-- the last digest.
create table core.notice_cursor (
  workspace_id uuid primary key references core.workspaces,
  position bigint not null default 0,
  last_channel text,
  digest_date text
);
insert into core.notice_cursor (workspace_id, position) select workspace_id, position from events.heads;
grant select, insert, update on core.notice_cursor to aidenhq_app;
