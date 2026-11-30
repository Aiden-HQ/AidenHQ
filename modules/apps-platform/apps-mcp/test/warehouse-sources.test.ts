import { expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sourcesProvisioner } from "../src/warehouse-sources.js";

// The sources' roles and schemas against real Postgres SQL (PGlite): a warehouse set up the way the old fixed-list script left
// it keeps every role's config, membership, schema owner and grants when the compiled list takes over, and a second run
// changes nothing.
const wh = join(import.meta.dirname, "../../../warehouse/apps/warehouse");
const verifier = (c: string) => `SCRAM-SHA-256$4096:${c.repeat(22)}==$${c.repeat(43)}=:${c.repeat(43)}=`;

async function warehouse() {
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

const snapshot = async (pg: PGlite) => ({
  roles: (await pg.query(`SELECT r.rolname, r.rolcanlogin, array_to_string(r.rolconfig, ';') AS config,
      (SELECT string_agg(b.rolname, ',' ORDER BY b.rolname) FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid WHERE m.member = r.oid) AS member_of
    FROM pg_roles r WHERE r.rolname LIKE 'src\\_%' OR r.rolname IN ('writers', 'agents_open') ORDER BY 1`)).rows,
  schemas: (await pg.query<{ nspname: string; owner: string; acl: string }>(`SELECT nspname, pg_get_userbyid(nspowner) AS owner, nspacl::text AS acl FROM pg_namespace WHERE (nspname LIKE 'src\\_%' AND nspname <> 'src_meta') OR nspname = 'public' ORDER BY 1`)).rows,
});
const password = async (pg: PGlite, r: string) => (await pg.query<{ p: string }>(`SELECT rolpassword AS p FROM pg_authid WHERE rolname = $1`, [r])).rows[0]?.p;

it("takes over a live warehouse's sources without changing a role, schema or grant, and runs once per change", async () => {
  const pg = await warehouse();
  const before = await snapshot(pg);
  const dir = mkdtempSync(join(tmpdir(), "wh-"));
  const points = join(dir, "warehouse.json");
  const views = [{ name: "items", time: "ingested_at" }];
  // src_gone left the list; src_beta's secret has no value yet (no login).
  writeFileSync(points, JSON.stringify({ sources: [
    { schema: "src_alpha", writer: "sync", module: "alpha", about: "a", views, login: verifier("A") },
    { schema: "src_beta", writer: "sync", module: "beta", about: "b", views },
    { schema: "src_tasks", writer: "warehouse-search", module: "warehouse", extensions: true, login: verifier("T") },
  ] }));
  const scripts: string[] = [];
  const run = sourcesProvisioner({ points, sql: join(import.meta.dirname, "../sql/sources.sql"), container: async () => "c1", run: async (s) => { scripts.push(s); await pg.exec(s); }, log: { info: () => {} } });
  const betaPw = await password(pg, "src_beta");
  await run();
  await run();
  expect(scripts.length).toBe(1); // nothing changed: no second run
  expect((await pg.query<{ s: string }>(`SELECT current_setting('lock_timeout') AS s`)).rows[0]?.s).toBe("5s");
  expect(await snapshot(pg)).toEqual(before);
  expect(await password(pg, "src_alpha")).toBe(verifier("A"));
  expect(await password(pg, "src_tasks")).toBe(verifier("T"));
  expect(await password(pg, "src_beta")).toBe(betaPw);
  // src_meta is in place, and the session setting holding the list is cleared.
  expect((await pg.query(`SELECT to_regclass('src_meta.ingest_run') AS t`)).rows[0]).toEqual({ t: "src_meta.ingest_run" });
  expect((await pg.query<{ s: string }>(`SELECT current_setting('aidenhq.sources') AS s`)).rows[0]?.s).toBe("");
  // A changed list runs again: a new source's role is created from its verifier, and the sources it no longer names stay.
  writeFileSync(points, JSON.stringify({ sources: [{ schema: "src_new", writer: "w", module: "n", login: verifier("N") }] }));
  await run();
  expect(await password(pg, "src_new")).toBe(verifier("N"));
  expect((await snapshot(pg)).schemas.find((s) => s.nspname === "src_new")).toMatchObject({ owner: "src_new" });
  expect((await snapshot(pg)).schemas.find((s) => s.nspname === "src_alpha")).toEqual(before.schemas.find((s) => s.nspname === "src_alpha"));
  // A source that stops using the extensions loses schema public.
  writeFileSync(points, JSON.stringify({ sources: [{ schema: "src_tasks", writer: "warehouse-search", module: "warehouse" }] }));
  await run();
  expect((await snapshot(pg)).schemas.find((s) => s.nspname === "public")?.acl).not.toContain("src_tasks");
});

it("refuses a list value outside its alphabet before anything runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wh-"));
  const points = join(dir, "warehouse.json");
  writeFileSync(points, JSON.stringify({ sources: [{ schema: "src_x", login: "x'; DROP ROLE writers; --" }] }));
  const run = sourcesProvisioner({ points, sql: join(import.meta.dirname, "../sql/sources.sql"), container: async () => "c1", run: async () => { throw new Error("ran"); }, log: { info: () => {} } });
  await expect(run()).rejects.toThrow(/src_x's login is not a SCRAM verifier/);
});
