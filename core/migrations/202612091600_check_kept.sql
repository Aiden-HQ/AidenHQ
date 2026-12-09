-- A finished check's or build's run folder is purged an hour after its containers go (`purged_at`); the file a check kept
-- (/aidenhq-out/keep) is stored here first, so `checks.kept` still serves it. Rows that finished before this are purged the same way.
alter table core.sandboxes
  add column kept bytea,
  add column purged_at timestamptz;
create index sandboxes_unpurged on core.sandboxes (removed_at) where kind in ('check', 'build') and state = 'exited' and purged_at is null;
