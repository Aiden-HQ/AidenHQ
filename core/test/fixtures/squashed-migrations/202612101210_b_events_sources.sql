-- Every workspace holds its event head from creation, so an append locks it with one read and no upsert first.
insert into events.heads (workspace_id) select id from core.workspaces on conflict do nothing;
create function events.seed_head() returns trigger language plpgsql as $$
begin
  insert into events.heads (workspace_id) values (new.id) on conflict do nothing;
  return null;
end $$;
create trigger workspaces_event_head after insert on core.workspaces for each row execute function events.seed_head();

-- The ingest log. A pass's finish retires its own start marker by exactly this predicate.
create index ingest_run_running on src_meta.ingest_run (workspace_id, source, scope, started_at) where status = 'running';
-- A scope's latest rows (the fleet's per-scope reads, retention's "a newer row exists"), and the newest rows across scopes.
create index ingest_run_scope on src_meta.ingest_run (workspace_id, source, scope, finished_at);
create index ingest_run_finished on src_meta.ingest_run (workspace_id, finished_at);
-- The short passes the incomplete-sources read starts from.
create index ingest_run_short on src_meta.ingest_run (workspace_id, finished_at) where status is null and error is null and finished is true and fetched < total;
drop index src_meta.ingest_run_source;
-- Sources retention keeps 14 days of the log.
grant delete on src_meta.ingest_run to aidenhq_app;
