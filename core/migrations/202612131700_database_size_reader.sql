-- The kernel runs as aidenhq_app, which has no CONNECT on the database (only this database's own logins may connect), and
-- pg_database_size() needs CONNECT: the hourly liveness read failed with 42501 and shipped no database size. This function,
-- owned by the migrating login, reads that one number for the kernel; the role gets nothing else.
create function core.database_bytes() returns bigint
  language sql stable security definer set search_path = pg_catalog
  as $$ select pg_database_size(current_database()) $$;
revoke all on function core.database_bytes() from public;
grant execute on function core.database_bytes() to aidenhq_app;
