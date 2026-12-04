import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appLogins, appSourcesProvisioner } from "../src/app-sources.js";
import { parseApp } from "../src/registry.js";
import { warehouse } from "./warehouse-sources-kit.js";

// Apps read the sources they declare, against real Postgres SQL (PGlite): the grants are exactly the registry's declarations,
// reconciled every tick (added, removed, recreated views, a view agents lose, a removed app).

const app = (name: string, sources: string[], o: object = {}) => parseApp({ name, repo: "o/r", owner: "a", description: "d", database: "warehouse", sources, ...o });

async function setup() {
  const pg = await warehouse(); // roles agents_open and writers, writers src_alpha / src_beta with their schemas
  const dir = mkdtempSync(join(tmpdir(), "as-"));
  const points = join(dir, "warehouse.json");
  const views = [{ name: "items", time: "ingested_at" }];
  writeFileSync(points, JSON.stringify({ sources: [
    { schema: "src_alpha", writer: "sync", module: "alpha", views },
    { schema: "src_beta", writer: "sync", module: "beta", views },
    { schema: "src_tasks", writer: "warehouse-search", module: "warehouse" }, // no views: not readable
  ] }));
  // What a writer does at start: a raw table, and a curated view granted to agents_open.
  const writer = async (s: string) => {
    await pg.exec(`SET ROLE ${s}; CREATE TABLE IF NOT EXISTS ${s}.raw (id int, secret text); CREATE OR REPLACE VIEW ${s}.items AS SELECT id FROM ${s}.raw; GRANT SELECT ON ${s}.items TO agents_open; RESET ROLE;`);
  };
  for (const s of ["src_alpha", "src_beta"]) await writer(s);
  // A table the catalogue doesn't list that agents can nonetheless read (e.g. users with emails): apps never get it.
  await pg.exec(`SET ROLE src_alpha; CREATE TABLE src_alpha.users (email text); GRANT SELECT ON src_alpha.users TO agents_open; RESET ROLE;`);
  await pg.exec(`INSERT INTO src_alpha.raw VALUES (1, 'x'); INSERT INTO src_beta.raw VALUES (2, 'y');`);
  await pg.exec(`CREATE SCHEMA src_meta; CREATE TABLE src_meta.person (id int); GRANT USAGE ON SCHEMA src_meta TO agents_open; GRANT SELECT ON src_meta.person TO agents_open;`); // agents' own
  for (const r of ["app_tracker", "app_other", "app_tracker_pr_7"]) await pg.exec(`CREATE ROLE ${r} LOGIN; CREATE SCHEMA ${r} AUTHORIZATION ${r}; ALTER ROLE ${r} SET search_path = ${r};`);
  let logins: ReturnType<typeof appLogins> = [];
  const warned: object[] = [];
  const tick = appSourcesProvisioner({ points, sql: join(import.meta.dirname, "../sql/app-sources.sql"), logins: () => logins, container: async () => "c1", run: async (s) => void (await pg.exec(s)), log: { warn: (o) => void warned.push(o) } });
  const as = async (role: string, q: string) => {
    await pg.exec(`SET ROLE ${role}`);
    try {
      return (await pg.query<Record<string, unknown>>(q)).rows;
    } finally {
      await pg.exec("RESET ROLE");
    }
  };
  return { pg, tick, as, writer, warned, set: (l: ReturnType<typeof appLogins>) => (logins = l) };
}

describe("apps read the sources they declare", () => {
  it("a declaring app selects the source's views and nothing else; without the declaration it is denied", async () => {
    const t = await setup();
    t.set(appLogins([app("tracker", ["alpha"]), app("other", [])], []));
    await t.tick();
    expect(await t.as("app_tracker", "SELECT id FROM src_alpha.items")).toEqual([{ id: 1 }]);
    await expect(t.as("app_tracker", "SELECT * FROM src_alpha.raw")).rejects.toThrow(/permission denied/); // a table agents can't read
    await expect(t.as("app_tracker", "SELECT * FROM src_alpha.users")).rejects.toThrow(/permission denied/); // agents can, but it isn't catalogued
    // Inherit only, never SET: revoking also ends an open session's access (it can't have switched into the read role).
    expect((await t.pg.query(`SELECT m.inherit_option, m.set_option FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member JOIN pg_roles g ON g.oid = m.roleid WHERE u.rolname = 'app_tracker' AND g.rolname = 'read_src_alpha'`)).rows).toEqual([{ inherit_option: true, set_option: false }]);
    await expect(t.as("app_tracker", "SELECT id FROM src_beta.items")).rejects.toThrow(/permission denied/); // another source
    await expect(t.as("app_other", "SELECT id FROM src_alpha.items")).rejects.toThrow(/permission denied/); // no declaration
    await expect(t.as("app_tracker", "INSERT INTO src_alpha.raw VALUES (3, 'z')")).rejects.toThrow(/permission denied/);
    await expect(t.as("app_tracker", "SELECT 1 FROM src_meta.person")).rejects.toThrow(/permission denied/);
  });

  it("a membership made with SET allowed (an earlier version) is tightened on the next tick", async () => {
    const t = await setup();
    t.set(appLogins([app("tracker", ["alpha"])], []));
    await t.tick();
    await t.pg.exec("GRANT read_src_alpha TO app_tracker WITH INHERIT TRUE, SET TRUE");
    await t.tick();
    expect((await t.pg.query(`SELECT set_option FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'app_tracker' AND m.roleid = 'read_src_alpha'::regrole`)).rows).toEqual([{ set_option: false }]);
  });

  it("removing the declaration, or the app, revokes within one tick", async () => {
    const t = await setup();
    t.set(appLogins([app("tracker", ["alpha", "beta"])], []));
    await t.tick();
    expect(await t.as("app_tracker", "SELECT id FROM src_beta.items")).toEqual([{ id: 2 }]);
    t.set(appLogins([app("tracker", ["alpha"])], []));
    await t.tick();
    await expect(t.as("app_tracker", "SELECT id FROM src_beta.items")).rejects.toThrow(/permission denied/);
    expect(await t.as("app_tracker", "SELECT id FROM src_alpha.items")).toEqual([{ id: 1 }]);
    t.set([]); // the app left the registry (its role stays with its data)
    await t.tick();
    await expect(t.as("app_tracker", "SELECT id FROM src_alpha.items")).rejects.toThrow(/permission denied/);
  });

  it("a recreated view stays readable, and a view agents lose is lost", async () => {
    const t = await setup();
    t.set(appLogins([app("tracker", ["alpha"])], []));
    await t.tick();
    await t.pg.exec(`DROP VIEW src_alpha.items`);
    await t.writer("src_alpha"); // recreated and granted to agents_open again, as at the writer's next start
    await t.tick();
    expect(await t.as("app_tracker", "SELECT id FROM src_alpha.items")).toEqual([{ id: 1 }]);
    await t.pg.exec(`REVOKE SELECT ON src_alpha.items FROM agents_open`);
    await t.tick();
    await expect(t.as("app_tracker", "SELECT id FROM src_alpha.items")).rejects.toThrow(/permission denied/);
  });

  it("a preview reads what its app declares, and loses it when it goes; a second tick changes nothing", async () => {
    const t = await setup();
    const a = app("tracker", ["alpha"]);
    t.set(appLogins([a], [{ app: "tracker", pr: 7 }]));
    await t.tick();
    expect(await t.as("app_tracker_pr_7", "SELECT id FROM src_alpha.items")).toEqual([{ id: 1 }]);
    const acl = async () => (await t.pg.query(`SELECT relacl::text AS a FROM pg_class WHERE oid = 'src_alpha.items'::regclass`)).rows;
    const before = await acl();
    await t.tick();
    expect(await acl()).toEqual(before);
    t.set(appLogins([a], []));
    await t.tick();
    await expect(t.as("app_tracker_pr_7", "SELECT id FROM src_alpha.items")).rejects.toThrow(/permission denied/);
    expect(await t.as("app_tracker", "SELECT id FROM src_alpha.items")).toEqual([{ id: 1 }]);
  });

  it("a deploy waits for its sources' views; the ticks themselves never fail on it", async () => {
    const t = await setup();
    await t.pg.exec("CREATE SCHEMA src_late; CREATE ROLE src_late NOLOGIN");
    t.set(appLogins([app("tracker", ["alpha"])], []));
    await t.tick("app_tracker"); // alpha has views: ready
    await t.pg.exec("DROP VIEW src_alpha.items");
    await expect(t.tick("app_tracker")).rejects.toThrow(/source src_alpha has no views to read yet/);
    await t.tick(); // the loop's own tick does not fail
  });

  it("a deploy that waits never undoes another app's revocation in the same pass", async () => {
    const t = await setup();
    t.set(appLogins([app("tracker", ["alpha"]), app("other", ["beta"])], []));
    await t.tick();
    expect(await t.as("app_other", "SELECT id FROM src_beta.items")).toEqual([{ id: 2 }]);
    await t.pg.exec("DROP VIEW src_alpha.items"); // tracker's source has nothing to read: its deploy waits
    t.set(appLogins([app("tracker", ["alpha"]), app("other", [])], [])); // other dropped beta
    await expect(t.tick("app_tracker")).rejects.toThrow(/has no views to read yet/);
    await expect(t.as("app_other", "SELECT id FROM src_beta.items")).rejects.toThrow(/permission denied/); // the revoke committed
  });

  it("a source that isn't readable is never granted and is reported once; a login that doesn't exist yet waits", async () => {
    const t = await setup();
    t.set([...appLogins([app("tracker", ["tasks", "alpha"]), app("later", ["alpha"])], [])]);
    await t.tick();
    await t.tick();
    expect(t.warned).toHaveLength(1);
    expect((await t.pg.query(`SELECT 1 FROM pg_roles WHERE rolname = 'read_src_tasks'`)).rows).toHaveLength(0);
    expect(await t.as("app_tracker", "SELECT id FROM src_alpha.items")).toEqual([{ id: 1 }]);
    await t.pg.exec(`CREATE ROLE app_later LOGIN`); // its first deploy provisions it; the next tick grants
    await t.tick();
    await t.pg.exec(`SET ROLE app_later`);
    expect((await t.pg.query(`SELECT id FROM src_alpha.items`)).rows).toEqual([{ id: 1 }]);
  });
});

it("the registry refuses sources without a warehouse login and names that aren't plain", () => {
  expect(() => app("xx", ["alpha"], { database: undefined })).toThrow(/database: warehouse/);
  expect(() => app("xx", ["src_alpha;drop"])).toThrow();
  expect(app("xx", [], { database: undefined }).sources).toEqual([]);
});
