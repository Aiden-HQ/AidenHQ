-- The Web Push subscriptions of this workspace's devices. The `webpush` renderer takes a subscription's endpoint and
-- keys only from here, never from module code, so a module can ask for a push but never choose where it goes.
create table core.push_subscriptions (
  workspace_id uuid not null references core.workspaces,
  id text not null,
  endpoint text not null,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, id)
);
