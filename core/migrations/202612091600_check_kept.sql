-- A finished run's folder is purged an hour after its containers go, once nothing reads it again (`purged_at`; reconcile
-- removeFinished): a check or build, an agent's collected run, a coding session whose task closed. The file a check kept
-- (/aidenhq-out/keep) is stored here first, so `checks.kept` still serves it. `purged_at` claims the purge and refuses a
-- later `continue`; `purged_done_at` confirms the folder is gone, so a restart mid-purge retries it. Rows that finished
-- before this go the same way.
alter table core.sandboxes
  add column kept bytea,
  add column purged_at timestamptz,
  add column purged_done_at timestamptz;
create index sandboxes_unpurged on core.sandboxes (removed_at) where purged_done_at is null;
