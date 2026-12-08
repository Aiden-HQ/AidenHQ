import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { importLegacy, pgDumpSchema, warehouseDiff, type DumpSchema } from "../../src/cutover/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { appLogin } from "../../src/modhost/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { emptyDb, withDb } from "../harness.ts";

// An app's own data carried at cutover as the app itself will use it: owned by the app's runtime login, its triggers silent
// during the copy, its plain `json` exact, and a unique value that moved to a new row no obstacle.

const run = promisify(execFile);
const dump: DumpSchema = async (url, schema) => {
  const native = await run("pg_dump", ["--version"]).then((r) => Number(/(\d+)\./.exec(r.stdout)?.[1] ?? 0) >= 18, () => false);
  if (native) return pgDumpSchema(url, schema);
  const u = new URL(url);
  const { stdout: name } = await run("docker", ["ps", "--filter", `publish=${u.port || "5432"}`, "--format", "{{.Names}}"]);
  const container = name.trim().split("\n")[0];
  if (!container) throw new Error(`no pg_dump 18 on PATH and no container publishes port ${u.port}`);
  return (await run("docker", ["exec", container, "pg_dump", "-U", u.username || "postgres", "-d", u.pathname.slice(1), "--schema-only", "--no-owner", "--no-privileges", "--schema", schema], { maxBuffer: 64 << 20 })).stdout;
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function sides(app: string) {
  const legacy = await emptyDb();
  const next = await withDb();
  const db = String((await next.owner.pool.query("select current_database() as db")).rows[0]?.db);
  const login = appLogin(db, app.slice("app_".length));
  // The login is the cluster's: it goes before its database does.
  cleanups.push(() => legacy.drop(), () => next.drop(), () => next.owner.pool.query(`drop owned by ${login} cascade; drop role ${login}`).catch(() => undefined));
  const ws = WorkspaceId.parse(randomUUID());
  await next.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const src = { root: mkdtempSync(join(tmpdir(), "legacy-")), pcSchema: "cutover_pc", warehouseUrl: legacy.url };
  const stage = (s: "pre" | "tail") => importLegacy(next.store, next.owner, src, s, { now: () => new Date(), settings: createSettings(next.store, NO_MODULES), dumpSchema: dump });
  const rows = async (q: string) => (await next.owner.pool.query(q)).rows;
  // As the app's own login, the role it runs as (provisioned with its password at the module's load).
  const asApp = (q: string) => next.owner.tx(async (tx) => (await tx.query(`set local role ${login}`), (await tx.query(q)).rows));
  return { legacy, next, ws, src, stage, rows, asApp, login };
}

test("an app's carried tables belong to its runtime login, and its triggers stay silent during the copy", async () => {
  const app = `app_t${randomBytes(4).toString("hex")}`;
  const { legacy, ws, src, stage, rows, asApp, login, next } = await sides(app);
  await legacy.store.tx((tx) =>
    tx.query(`create schema ${app};
      create table ${app}.item (id bigserial primary key, note text not null, touched timestamptz not null default '2020-01-01');
      create table ${app}.audit (id bigserial primary key, item bigint not null);
      create function ${app}.stamp() returns trigger language plpgsql as $$ begin new.touched := now(); insert into ${app}.audit (item) values (new.id); return new; end $$;
      create trigger stamp before insert or update on ${app}.item for each row execute function ${app}.stamp();
      create function ${app}.who() returns text language sql security definer as 'select current_user::text';
      insert into ${app}.item (note) select 'note ' || g from generate_series(1, 5) g;
      update ${app}.item set touched = '2021-06-01'`),
  );
  // The app's provisioning ran first on the new core: its login exists and owns the empty schema.
  await next.owner.pool.query(`create role ${login} login noinherit; create schema ${app} authorization ${login}`);
  await stage("pre");
  await legacy.store.pool.query(`insert into ${app}.item (note) values ('after pre')`);
  await stage("tail");

  const q = `select id, note, touched from ${app}.item order by id`;
  expect(await rows(q)).toEqual((await legacy.store.pool.query(q)).rows);
  // The trigger did not fire on the copy: the audit table holds legacy's rows only.
  expect(await rows(`select count(*)::int n from ${app}.audit`)).toEqual((await legacy.store.pool.query(`select count(*)::int n from ${app}.audit`)).rows);
  expect(await warehouseDiff(next.owner, ws, src.warehouseUrl)).toEqual([]);
  // The app reads, writes and takes its next id as its own login, and its function runs as that login.
  expect(await asApp(`select count(*)::int n from ${app}.item`)).toEqual([{ n: 6 }]);
  expect(await asApp(`insert into ${app}.item (note) values ('new core') returning id::int`)).toEqual([{ id: 7 }]);
  expect(await asApp(`select ${app}.who() as w`)).toEqual([{ w: login }]);
  expect(await rows(`select pg_get_userbyid(nspowner) as o from pg_namespace where nspname = '${app}'`)).toEqual([{ o: login }]);
  // A re-run makes it legacy's again, with no trigger rows of its own.
  await stage("tail");
  expect(await rows(q)).toEqual((await legacy.store.pool.query(q)).rows);
  expect(await warehouseDiff(next.owner, ws, src.warehouseUrl)).toEqual([]);
}, 60_000);

test("plain json carries exactly, and a unique value moved to a new row does not block the tail", async () => {
  const app = `app_t${randomBytes(4).toString("hex")}`;
  const { legacy, next, ws, src, stage, rows } = await sides(app);
  await legacy.store.tx((tx) =>
    tx.query(`create schema ${app};
      create table ${app}.doc (id int primary key, body json not null, extra json, b jsonb);
      insert into ${app}.doc values (1, '{"a":1,"a":2}', 'null', '{"x":1}'), (2, '[1,  2]', null, null);
      create table ${app}.customer (id int primary key, email text not null unique);
      insert into ${app}.customer values (1, 'ann@example.test')`),
  );
  await stage("pre");
  // Legacy deleted customer 1 and made customer 2 with the same address.
  await legacy.store.pool.query(`delete from ${app}.customer where id = 1; insert into ${app}.customer values (2, 'ann@example.test')`);
  await stage("tail");
  const q = `select id, body::text, extra::text, extra is null as sql_null, b from ${app}.doc order by id`;
  expect(await rows(q)).toEqual((await legacy.store.pool.query(q)).rows);
  expect(await rows(`select id, email from ${app}.customer`)).toEqual([{ id: 2, email: "ann@example.test" }]);
  expect(await warehouseDiff(next.owner, ws, src.warehouseUrl)).toEqual([]);
}, 60_000);
