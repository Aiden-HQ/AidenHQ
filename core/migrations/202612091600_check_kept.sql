-- A finished run's folder is purged an hour after its containers go, once nothing reads it again (`purged_at`; reconcile
-- removeFinished): a check or build, an agent's collected run, a coding session whose task closed. The file a check kept
-- (/aidenhq-out/keep) is stored here first, so `checks.kept` still serves it. Rows that finished before this go the same way.
alter table core.sandboxes
  add column kept bytea,
  add column purged_at timestamptz;
create index sandboxes_unpurged on core.sandboxes (removed_at) where purged_at is null;
