import { it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";

// The sources' roles and schemas against real Postgres SQL (PGlite): a warehouse set up the way the old fixed-list script left
// it keeps every role's config, membership, schema owner and grants when the compiled list takes over, and a second run
// changes nothing.
export const wh = join(import.meta.dirname, "../../../warehouse/apps/warehouse");
export const verifier = (c: string) => `SCRAM-SHA-256$4096:${c.repeat(22)}==$${c.repeat(43)}=:${c.repeat(43)}=`;

export async function warehouse() {
  const pg = new PGlite();
  // init/01-roles.sql, with the readonly password inline (psql reads it from a file there).
  await pg.exec(readFileSync(join(wh, "init/01-roles.sql"), "utf8").replace(/^\\set .*$/m, "").replace(":'ro_pw'", "'ro'").replace("DATABASE warehouse", "DATABASE postgres"));
  // What the old script left on a live warehouse: plaintext logins, the readable sources' agents_open grant, src_tasks' public.
  for (const r of ["src_alpha", "src_beta", "src_gone"])
    await pg.exec(`CREATE ROLE ${r} LOGIN PASSWORD 'old-${r}' IN ROLE writers; CREATE SCHEMA ${r} AUTHORIZATION ${r}; REVOKE ALL ON SCHEMA ${r} FROM PUBLIC;
      GRANT USAGE ON SCHEMA ${r} TO agents_open; ALTER ROLE ${r} SET search_path = ${r}, src_meta;`);
  await pg.exec(`CREATE ROLE src_tasks LOGIN PASSWORD 'old-tasks' IN ROLE writers; CREATE SCHEMA src_tasks AUTHORIZATION src_tasks;
    REVOKE ALL ON SCHEMA src_tasks FROM PUBLIC; GRANT USAGE ON SCHEMA public TO src_tasks; ALTER ROLE src_tasks SET search_path = src_tasks, src_meta, public;`);
  return pg;
}

export const snapshot = async (pg: PGlite) => ({
  roles: (await pg.query(`SELECT r.rolname, r.rolcanlogin, array_to_string(r.rolconfig, ';') AS config,
      (SELECT string_agg(b.rolname, ',' ORDER BY b.rolname) FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid WHERE m.member = r.oid) AS member_of
    FROM pg_roles r WHERE r.rolname LIKE 'src\\_%' OR r.rolname IN ('writers', 'agents_open') ORDER BY 1`)).rows,
  schemas: (await pg.query<{ nspname: string; owner: string; acl: string }>(`SELECT nspname, pg_get_userbyid(nspowner) AS owner, nspacl::text AS acl FROM pg_namespace WHERE (nspname LIKE 'src\\_%' AND nspname <> 'src_meta') OR nspname = 'public' ORDER BY 1`)).rows,
});
export const password = async (pg: PGlite, r: string) => (await pg.query<{ p: string }>(`SELECT rolpassword AS p FROM pg_authid WHERE rolname = $1`, [r])).rows[0]?.p;
