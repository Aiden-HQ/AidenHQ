-- A pass writes its row (`status = 'running'`, no finish) before its body, so a reader can tell a running pass from one
-- that was never scheduled. Its finish updates the same row (`status = null`), so a finished pass never reads as running.
alter table src_meta.ingest_run drop constraint if exists ingest_run_status_check;
alter table src_meta.ingest_run add constraint ingest_run_status_check check (status in ('gap', 'retired', 'running'));
alter table src_meta.ingest_run alter column finished_at drop not null;
alter table src_meta.ingest_run alter column finished_at drop default;
