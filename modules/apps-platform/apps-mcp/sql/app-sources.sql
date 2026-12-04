-- Apps read the warehouse sources they declare (registry `sources:`, docs/design/sources.md). Run as the warehouse superuser on
-- every apps-mcp loop tick (src/app-sources.ts), after sources.sql, with a preamble that sets `aidenhq.app_sources`:
-- { sources: [{ schema, views: [catalogued view names] }], apps: [{ role, sources: [schema] }] }, role = an app's (or a preview's) warehouse login.
--
-- Each readable source gets a NOLOGIN read role <schema>_read holding USAGE on the schema and SELECT on exactly its catalogued
-- views (warehouse.sources views) that agents_open can SELECT (its writer grants them at start). Memberships are INHERIT only, never SET,
-- so a revoke also ends the access of a session that is already open. An app login is a member of the read roles of the
-- sources it declares, and of no others: memberships appear and disappear with the declaration. Idempotent and cheap, so a
-- recreated view (the writer's grant to agents_open returns at its next start) is picked up within one tick, and a view
-- agents lose is lost here too. Roles outside app_* are never touched.
SET lock_timeout = '5s';
SET statement_timeout = '60s';
SET client_min_messages = warning;
DO $$
DECLARE
  cfg jsonb := current_setting('aidenhq.app_sources')::jsonb;
  src jsonb;
  s text;
  rd text;
  a jsonb;
  rel record;
  m record;
BEGIN
  FOR src IN SELECT jsonb_array_elements(cfg->'sources') LOOP
    s := src->>'schema';
    CONTINUE WHEN s !~ '^src_[a-z][a-z0-9_]{0,30}$' OR s = 'src_meta'; -- the sources.sql alphabet
    CONTINUE WHEN NOT EXISTS (SELECT FROM pg_namespace WHERE nspname = s); -- its writer hasn't started yet
    rd := s || '_read';
    CONTINUE WHEN EXISTS (SELECT FROM pg_roles WHERE rolname = rd AND rolcanlogin); -- another source's writer login (TS reports it)
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = rd) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', rd); END IF;
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, rd);
    FOR rel IN
      SELECT c.relname, c.relname IN (SELECT jsonb_array_elements_text(src->'views')) AND has_table_privilege('agents_open', c.oid, 'SELECT') AS open, has_table_privilege(rd, c.oid, 'SELECT') AS held
      FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'v', 'm', 'p', 'f')    LOOP
      IF rel.open AND NOT rel.held THEN EXECUTE format('GRANT SELECT ON %I.%I TO %I', s, rel.relname, rd);
      ELSIF rel.held AND NOT rel.open THEN EXECUTE format('REVOKE SELECT ON %I.%I FROM %I', s, rel.relname, rd);
      END IF;
    END LOOP;
  END LOOP;

  -- Memberships: drop what is no longer declared (or whose app is gone), then add what is.
  FOR m IN
    SELECT g.rolname AS grp, u.rolname AS usr
    FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles u ON u.oid = am.member
    WHERE g.rolname LIKE 'src\_%\_read' AND u.rolname LIKE 'app\_%'
  LOOP
    IF NOT EXISTS (
      SELECT FROM jsonb_array_elements(cfg->'apps') x, jsonb_array_elements_text(x->'sources') y
      WHERE x->>'role' = m.usr AND y || '_read' = m.grp
    ) THEN
      EXECUTE format('REVOKE %I FROM %I', m.grp, m.usr);
    END IF;
  END LOOP;
  FOR a IN SELECT jsonb_array_elements(cfg->'apps') LOOP
    CONTINUE WHEN a->>'role' !~ '^app_[a-z][a-z0-9_]{0,58}$' OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = a->>'role'); -- its first deploy provisions the login
    FOR s IN SELECT jsonb_array_elements_text(a->'sources') LOOP
      rd := s || '_read';
      CONTINUE WHEN NOT EXISTS (SELECT FROM pg_roles WHERE rolname = rd AND NOT rolcanlogin);
      -- A membership an earlier version made (SET allowed) is re-granted with the options too.
      IF NOT EXISTS (
        SELECT FROM pg_auth_members am WHERE am.roleid = rd::regrole AND am.member = (a->>'role')::regrole AND am.inherit_option AND NOT am.set_option
      ) THEN EXECUTE format('GRANT %I TO %I WITH INHERIT TRUE, SET FALSE', rd, a->>'role'); END IF;
    END LOOP;
  END LOOP;
END $$;
SELECT set_config('aidenhq.app_sources', '', false);
