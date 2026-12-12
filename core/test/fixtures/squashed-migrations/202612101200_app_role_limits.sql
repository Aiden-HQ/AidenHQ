-- Every app's own database login gets the platform's limits (src/modhost/apps.ts ROLE_LIMITS, which sets them on every login it
-- provisions from now on): no query of one app can hold the shared database. Login defaults, so they apply from each app's next
-- connection (its next deploy or restart reconnects). A preview's login (`<app>-pr-<n>`) is an app login too.
do $$
declare r record;
begin
  -- Only this database's app logins (`app_<first 8 hex of sha256(database name)>_<app>`, src/modhost/apps.ts appLogin): roles are
  -- the cluster's, and another database's apps are its own core's.
  for r in select rolname from pg_roles where starts_with(rolname, 'app_' || left(encode(sha256(convert_to(current_database(), 'UTF8')), 'hex'), 8) || '_') loop
    execute format('alter role %I set statement_timeout = %L', r.rolname, '60s');
    execute format('alter role %I set transaction_timeout = %L', r.rolname, '120s');
    execute format('alter role %I set idle_in_transaction_session_timeout = %L', r.rolname, '60s');
    execute format('alter role %I set temp_file_limit = %L', r.rolname, '1GB');
    execute format('alter role %I set work_mem = %L', r.rolname, '16MB');
    execute format('alter role %I set max_parallel_workers_per_gather = 0', r.rolname);
    execute format('alter role %I set jit = off', r.rolname);
  end loop;
end $$;

-- The apps platform's escalations to the fleet are the kernel's incidents now (modules/apps-platform/src/health.ts): the tasks the
-- old path filed (marker `app-alert:<key>`) close with a note, and the next health pass raises whatever is still wrong.
insert into core.comments (workspace_id, task_id, author, authority, body, kind)
select t.workspace_id, t.id, '{"kind":"system"}'::jsonb, 'external', 'Closed by an update: app problems are tracked as incidents now. If this one still holds, its incident opens within a minute.', 'notice'
from core.tasks t
where t.status in ('open', 'waiting_owner') and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker like 'app-alert:%');
update core.tasks t set status = 'cancelled', waiting_on = null, updated_at = now()
where t.status in ('open', 'waiting_owner') and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker like 'app-alert:%');
