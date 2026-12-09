-- A module's schema and its two logins name it with `_` for each `-` (`mod_code_review`, `mod_<tag>_r_code_review`), so
-- none needs quoting; module names hold no `_`, so each name is one module's. Roles are cluster-wide: only this database's
-- (its tag, as moddb.ts computes it) are renamed. A rename keeps the role's password (SCRAM) and every grant.
do $$
declare
  r record;
  tag text := left(encode(sha256(convert_to(current_database(), 'UTF8')), 'hex'), 8);
begin
  for r in select workspace_id, module, schema from core.module_schemas where schema like '%-%' loop
    if exists (select 1 from pg_namespace where nspname = r.schema) then
      execute format('alter schema %I rename to %I', r.schema, replace(r.schema, '-', '_'));
    end if;
    update core.module_schemas set schema = replace(r.schema, '-', '_') where workspace_id = r.workspace_id and module = r.module;
  end loop;
  for r in select rolname from pg_roles where rolname like 'mod\_' || tag || '\_%' and rolname like '%-%' loop
    execute format('alter role %I rename to %I', r.rolname, replace(r.rolname, '-', '_'));
  end loop;
end $$;

-- `later` held the manifest keys whose loaders had not landed; every key is typed in the manifest now.
alter table core.modules drop column later;
