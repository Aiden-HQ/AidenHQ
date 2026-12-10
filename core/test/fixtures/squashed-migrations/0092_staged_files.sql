-- A file a channel module's own source run fetched from its vendor before the message it came with is an event (a photo
-- the owner sent on Telegram): held here under the module's key until that message's `reply` attaches it to its task,
-- then deleted; anything left is pruned after a day. The bytes never ride in the event log.
create table core.staged_files (
  workspace_id uuid not null references core.workspaces (id) on delete cascade,
  module text not null,
  key text not null,
  name text not null,
  mime text not null,
  bytes bytea not null check (octet_length(bytes) <= 10485760),
  created_at timestamptz not null default now(),
  primary key (workspace_id, module, key)
);
