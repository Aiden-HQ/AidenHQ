import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { docsDecl } from "../../modules/google/src/source.ts";
import { ImportRequest, importLegacy, pgDumpSchema, verifyImport, warehouseDiff, type DumpSchema, type ModuleImports } from "../../src/cutover/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { appLogin } from "../../src/modhost/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { tableDdl } from "../../src/sources/index.ts";
import { sourceEmpty } from "../../src/store/index.ts";
import { emptyDb, withDb } from "../harness.ts";

const run = promisify(execFile);
// The release's pg_dump against the test database's own URL when this machine has one new enough (Postgres 18);
// otherwise the one inside the container that publishes the test database's port (local dev and CI).
const dockerDump: DumpSchema = async (url, schema) => {
  const native = await run("pg_dump", ["--version"]).then((r) => Number(/(\d+)\./.exec(r.stdout)?.[1] ?? 0) >= 18, () => false);
  if (native) return pgDumpSchema(url, schema);
  const u = new URL(url);
  const { stdout: name } = await run("docker", ["ps", "--filter", `publish=${u.port || "5432"}`, "--format", "{{.Names}}"]);
  const container = name.trim().split("\n")[0];
  if (!container) throw new Error(`no pg_dump 18 on PATH and no container publishes port ${u.port}`);
  const out = await run("docker", ["exec", container, "pg_dump", "-U", u.username || "postgres", "-d", u.pathname.slice(1), "--schema-only", "--no-owner", "--no-privileges", "--schema", schema], { maxBuffer: 64 << 20 });
  return out.stdout;
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function sides() {
  const legacy = await emptyDb();
  const next = await withDb();
  cleanups.push(() => legacy.drop(), () => next.drop());
  const ws = WorkspaceId.parse(randomUUID());
  await next.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  const src = { root: mkdtempSync(join(tmpdir(), "legacy-")), pcSchema: "cutover_pc", warehouseUrl: legacy.url };
  const stage = (s: "pre" | "tail") => importLegacy(next.store, next.owner, src, s, { now: () => new Date(), settings: createSettings(next.store, NO_MODULES), dumpSchema: dockerDump });
  return { legacy, next, ws, src, stage };
}

// A module host with no files or warehouse tables; `schemas` stands in for the kernel applying each loaded module's source
// declaration before the warehouse copy.
const moduleHost = (schemas?: () => Promise<void>, sources?: () => Record<string, string>): ModuleImports => ({
  modules: () => [],
  files: () => undefined,
  warehouse: () => ({}),
  stage: () => undefined,
  invoke: async () => ({ ok: true, value: {} }),
  ...(schemas ? { schemas } : {}),
  ...(sources ? { sources } : {}),
});

const rowsOf = async (s: { store: { pool: { query(q: string): Promise<{ rows: unknown[] }> } } }, q: string) => (await s.store.pool.query(q)).rows;

describe("warehouse", () => {
  test("a served source's rows are carried once its module applies the schema before the copy", async () => {
    const { legacy, next, ws, src } = await sides();
    await legacy.store.tx((tx) =>
      tx.query(`create schema src_meta; create sequence src_meta.seq;
        create schema src_tst; create table src_tst.item (id text primary key, body text, seq bigint not null default nextval('src_meta.seq'));
        insert into src_tst.item (id, body, seq) values ('a', 'one', 1), ('b', 'two', 2); select setval('src_meta.seq', 2)`),
    );
    const schemas = async () => {
      await next.owner.tx(async (tx) => {
        await tx.query("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'tst', 'tst', 'src_tst', now())", [ws]);
        await tx.query("create schema if not exists src_tst");
        for (const sql of tableDdl("src_tst", { name: "item", cols: { id: "text", body: "text" }, key: ["id"], tracked: ["body"] })) await tx.query(sql);
      });
    };
    await importLegacy(next.store, next.owner, src, "pre", { now: () => new Date(), settings: createSettings(next.store, NO_MODULES), dumpSchema: dockerDump, modules: moduleHost(schemas), only: ["warehouse"] });
    expect(await rowsOf({ store: next.owner }, "select id, body from src_tst.item order by id")).toEqual([{ id: "a", body: "one" }, { id: "b", body: "two" }]);
    expect((await rowsOf({ store: next.owner }, "select bool_and(baseline) b from src_tst.item"))[0]).toEqual({ b: true });
  });

  test("a populated legacy Drive index with no account is not carried: the cutover goes on and the source reads its history again", async () => {
    const { legacy, next, ws, src, stage } = await sides();
    // Legacy's single-account Drive index (no `account`) with rows, its change log and its writer's per-scope state.
    await legacy.store.tx((tx) =>
      tx.query(`create schema src_meta; create sequence src_meta.seq;
        create schema src_docs;
        create table src_docs.doc (source text not null, doc_id text not null, title text, revision text, trashed boolean, baseline boolean not null default false,
          first_seen_at timestamptz not null default now(), ingested_at timestamptz not null default now(), seq bigint not null default nextval('src_meta.seq'), primary key (source, doc_id));
        create table src_docs.change (seq bigint primary key default nextval('src_meta.seq'), entity text not null, entity_id text not null, scope text, field text not null,
          old_value text, new_value text, url text, observed_at timestamptz not null default now());
        create table src_docs.scope (scope text primary key, cursor text);
        insert into src_docs.doc (source, doc_id, title, revision, trashed) values ('drive', 'f1', 'Roadmap', '7', false), ('drive', 'f2', 'Budget', '3', false);
        insert into src_docs.change (entity, entity_id, field, old_value, new_value) values ('doc', 'drive/f1', 'title', 'Plan', 'Roadmap'), ('folder', 'drive/d1', 'title', 'A', 'B');
        insert into src_docs.scope values ('drive', 'token-1')`),
    );
    // The new core's Drive declaration, keyed by account.
    await next.owner.tx(async (tx) => {
      await tx.query("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'docs', 'google', 'src_docs', now())", [ws]);
      await tx.query(`create schema src_docs; create table src_docs.change (seq bigint primary key default nextval('src_meta.seq'), workspace_id uuid not null, entity text not null,
        entity_id text not null, scope text, field text not null, old_value text, new_value text, url text, observed_at timestamptz not null default now())`);
      const doc = docsDecl.tables[0]!;
      for (const sql of tableDdl("src_docs", { ...doc, tracked: doc.tracked ?? [] })) await tx.query(sql);
    });

    await stage("pre");
    await legacy.store.pool.query("insert into src_docs.doc (source, doc_id, title) values ('drive', 'f3', 'Late')");
    const tail = await stage("tail");

    expect(await rowsOf({ store: next.owner }, "select count(*)::int n from src_docs.doc")).toEqual([{ n: 0 }]);
    // The documents' change history (its ids name the old key) stays behind with them; the log's other rows are carried.
    expect(await rowsOf({ store: next.owner }, "select entity, entity_id from src_docs.change")).toEqual([{ entity: "folder", entity_id: "drive/d1" }]);
    const why = "the new core keys it by account, which legacy never recorded: its rows and their change history are not carried, and the source reads its history again";
    const history = "the change history of doc, whose rows are not carried";
    expect(tail.listed.filter((l) => l.ref.startsWith("src_docs.") && l.ref !== "src_docs.scope")).toEqual([
      { kind: "warehouse_history", ref: "src_docs.change", why: `1 row left: ${history}` },
      { kind: "warehouse_table", ref: "src_docs.doc", why: `3 rows: ${why}` },
    ]);
    expect(tail.counts.warehouse).toMatchObject({
      dropped: { no_table: 1, "not carried": 1 },
      kinds: { "src_docs.doc": { legacy: 3, imported: 0, dropped: { [why]: 3 } }, "src_docs.change": { legacy: 1, imported: 0, dropped: { [history]: 1 } } },
    });
    // An empty source is one whose scopes start over in history, not from a carried cursor.
    expect(await sourceEmpty(next.owner.pool, ws, "docs")).toEqual({ applied: true, empty: true });
    // Verification counts nothing lost.
    expect(await warehouseDiff(next.owner, ws, src.warehouseUrl)).toEqual([]);
  });

  test("a served source's legacy table with rows and no new-core table never stops the pre-copy: the tail counts it as lost", async () => {
    const { legacy, next, ws, src } = await sides();
    await legacy.store.tx((tx) =>
      tx.query(`create schema src_meta; create sequence src_meta.seq;
        create schema src_tst; create table src_tst.item (id text primary key, seq bigint not null default nextval('src_meta.seq'));
        insert into src_tst.item (id, seq) values ('a', 1), ('b', 2)`),
    );
    await next.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'tst', 'tst', 'src_tst', now())", [ws]);
    const o = { now: () => new Date(), settings: createSettings(next.store, NO_MODULES), dumpSchema: dockerDump, modules: moduleHost(), only: ["warehouse"] };
    await importLegacy(next.store, next.owner, src, "pre", o);
    const { counts } = await importLegacy(next.store, next.owner, src, "tail", o);
    expect(counts.warehouse?.kinds?.["src_tst.item"]).toEqual({ legacy: 2, imported: 0, dropped: {} });
    expect(await rowsOf({ store: next.owner }, "select why from cutover.report where ref = 'src_tst.item'")).toEqual([{ why: expect.stringContaining("module tst serves src_tst") }]);
  });

  test("a connection whose legacy source schema held rows ends bulk-on; one that held none keeps the new default", async () => {
    const { legacy, next, ws, src } = await sides();
    await legacy.store.tx((tx) => tx.query("create schema src_tst; create table src_tst.item (id text primary key); insert into src_tst.item values ('a')"));
    await next.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'tst', 'official', 'd', 'loaded')", [ws]);
      await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'tst', '{}', 'connected')", [ws]);
    });
    const o = { now: () => new Date(), settings: createSettings(next.store, NO_MODULES), dumpSchema: dockerDump, connections: { test: { source: "tst", account: "acct" } }, only: ["ingest"] };
    expect((await importLegacy(next.store, next.owner, src, "tail", o)).counts.ingest).toEqual({ legacy: 1, imported: 1, dropped: {} });
    expect((await rowsOf({ store: next.owner }, "select bulk_ingest from core.connections where name = 'test'"))[0]).toEqual({ bulk_ingest: true });

    const empty = await sides();
    await empty.legacy.store.tx((tx) => tx.query("create schema src_tst; create table src_tst.item (id text primary key)"));
    await empty.next.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'tst', 'official', 'd', 'loaded')", [empty.ws]);
      await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'tst', '{}', 'connected')", [empty.ws]);
    });
    await importLegacy(empty.next.store, empty.next.owner, empty.src, "tail", { ...o, settings: createSettings(empty.next.store, NO_MODULES) });
    expect((await rowsOf({ store: empty.next.owner }, "select bulk_ingest from core.connections where name = 'test'"))[0]).toEqual({ bulk_ingest: false });
  });

  test("a source declaration that fails is listed, and the pre-copy goes on", async () => {
    const { legacy, next, ws, src } = await sides();
    await legacy.store.tx((tx) => tx.query("create schema src_tst; create table src_tst.item (id text primary key); insert into src_tst.item values ('a')"));
    await next.owner.pool.query("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, 'tst', 'tst', 'src_tst')", [ws]);
    await importLegacy(next.store, next.owner, src, "pre", {
      now: () => new Date(),
      settings: createSettings(next.store, NO_MODULES),
      dumpSchema: dockerDump,
      modules: moduleHost(async () => {
        throw new Error("source tst.decl timed out");
      }),
      only: ["warehouse"],
    });
    expect(await rowsOf({ store: next.owner }, "select ref, why from cutover.report where kind = 'left_behind'")).toEqual([{ ref: "pre.warehouse: source declarations", why: "source tst.decl timed out" }]);
  });

  test("a connection feeding several sources ends bulk-on when any of them held rows", async () => {
    const { legacy, next, ws, src } = await sides();
    await legacy.store.tx((tx) => tx.query("create schema src_gmail; create table src_gmail.scope (id text primary key); insert into src_gmail.scope values ('mail')"));
    await legacy.store.tx((tx) => tx.query("create schema src_docs; create table src_docs.doc (id text primary key); insert into src_docs.doc values ('d1')"));
    await next.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'google', 'official', 'd', 'loaded')", [ws]);
      await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'google_workspace', 'google', '{}', 'connected')", [ws]);
    });
    const o = {
      now: () => new Date(),
      settings: createSettings(next.store, NO_MODULES),
      dumpSchema: dockerDump,
      connections: { google_workspace: { source: "gmail", account: "acct" } },
      modules: moduleHost(undefined, () => ({ gmail: "google_workspace", docs: "google_workspace" })),
      only: ["ingest"],
    };
    expect((await importLegacy(next.store, next.owner, src, "tail", o)).counts.ingest).toEqual({ legacy: 1, imported: 1, dropped: {} });
    expect((await rowsOf({ store: next.owner }, "select bulk_ingest from core.connections where name = 'google_workspace'"))[0]).toEqual({ bulk_ingest: true });
  });

  test("the legacy per-scope table alone does not turn bulk ingest on", async () => {
    const { legacy, next, ws, src } = await sides();
    await legacy.store.tx((tx) => tx.query("create schema src_tst; create table src_tst.scope (id text primary key); insert into src_tst.scope values ('issues')"));
    await next.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'tst', 'official', 'd', 'loaded')", [ws]);
      await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'tst', '{}', 'connected')", [ws]);
    });
    await importLegacy(next.store, next.owner, src, "tail", { now: () => new Date(), settings: createSettings(next.store, NO_MODULES), dumpSchema: dockerDump, connections: { test: { source: "tst", account: "acct" } }, only: ["ingest"] });
    expect((await rowsOf({ store: next.owner }, "select bulk_ingest from core.connections where name = 'test'"))[0]).toEqual({ bulk_ingest: false });
  });

  test("a feed with no data table is not empty, and a change log does not hide an emptied source", async () => {
    const { next, ws } = await sides();
    await next.owner.tx(async (tx) => {
      await tx.query("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'feed', 'm', 'src_feed', now())", [ws]);
      await tx.query("create schema src_feed; create table src_feed.change (seq bigint); insert into src_feed.change values (1)");
      await tx.query("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'log', 'm', 'src_log', now())", [ws]);
      await tx.query("create schema src_log; create table src_log.change (seq bigint); create table src_log.item (id text); insert into src_log.change values (1)");
    });
    expect(await sourceEmpty(next.owner.pool, ws, "feed")).toEqual({ applied: true, empty: false });
    expect(await sourceEmpty(next.owner.pool, ws, "log")).toEqual({ applied: true, empty: true });
  });

  test("warehouse reconciliation catches late and deleted rows", async () => {
    const { legacy, next, ws, src, stage } = await sides();
    await legacy.store.tx((tx) =>
      tx.query(`create schema src_meta; create sequence src_meta.seq;
        create schema src_tst; create table src_tst.item (id text primary key, body text, seq bigint not null default nextval('src_meta.seq'));
        insert into src_tst.item (id, body, seq) select 'i' || g, 'text ' || g, g from generate_series(1, 100) g;
        select setval('src_meta.seq', 100);
        create table src_meta.ingest_run (id bigint primary key, source text not null, scope text not null, started_at timestamptz not null, status text);
        insert into src_meta.ingest_run values (1, 'tst', 's', now(), 'running'), (2, 'tst', 's', now(), null), (3, 'tst', 's', now(), 'gap')`),
    );
    await next.owner.pool.query("create schema src_tst");
    for (const sql of tableDdl("src_tst", { name: "item", cols: { id: "text", body: "text" }, key: ["id"], tracked: ["body"] })) await next.owner.pool.query(sql);

    await stage("pre");
    expect(await rowsOf({ store: next.owner }, "select count(*)::int n, bool_and(baseline) b from src_tst.item")).toEqual([{ n: 100, b: true }]);

    // A transaction that took seq 50 before the watermark but committed after the copy, a new row, an update, a delete,
    // and a redaction that cleared text without bumping seq.
    await legacy.store.tx((tx) =>
      tx.query(`insert into src_tst.item (id, body, seq) values ('late', 'late row', 50), ('new', 'new row', 120);
        update src_tst.item set body = 'changed', seq = 121 where id = 'i7';
        delete from src_tst.item where id = 'i8';
        update src_tst.item set body = null where id = 'i9';
        select setval('src_meta.seq', 121)`),
    );
    expect((await warehouseDiff(next.owner, ws, src.warehouseUrl)).map((d) => d.table)).toEqual(["src_meta.ingest_run", "src_tst.item"]);

    await stage("tail");
    const want = await rowsOf(legacy, "select id, body, seq from src_tst.item order by id");
    // A pass's start marker stays behind; its finished row and the gap marker are carried.
    expect(await rowsOf({ store: next.owner }, "select id::int, status from src_meta.ingest_run order by id")).toEqual([{ id: 2, status: null }, { id: 3, status: "gap" }]);
    expect(await rowsOf({ store: next.owner }, "select id, body, seq from src_tst.item order by id")).toEqual(want);
    expect(await warehouseDiff(next.owner, ws, src.warehouseUrl)).toEqual([]);
    const [seq] = await rowsOf({ store: next.owner }, "select last_value::int v from src_meta.seq");
    expect(seq).toEqual({ v: 121 });

    // A re-run changes nothing.
    await stage("tail");
    expect(await rowsOf({ store: next.owner }, "select id, body, seq from src_tst.item order by id")).toEqual(want);
  });

  test("a warehouse table a module declares is handed to that module's import, not dropped", async () => {
    const { legacy, next, ws, src } = await sides();
    await legacy.store.tx((tx) =>
      tx.query(`create schema src_meta; create sequence src_meta.seq;
        create table src_meta.person (person_id bigserial primary key, display_name text, email text unique, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
        create table src_meta.person_identity (source text not null, source_user_id text not null, person_id bigint not null references src_meta.person, confidence real not null, status text not null,
          evidence text not null, display_name text, email text, proposed_at timestamptz not null default now(), decided_at timestamptz, decided_by text, decision_reason text, primary key (source, source_user_id));
        insert into src_meta.person (person_id, email, created_at, updated_at) values (7, 'ada@x.test', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z');
        insert into src_meta.person_identity (source, source_user_id, person_id, confidence, status, evidence, email, proposed_at, decided_at, decided_by, decision_reason)
          values ('slack', 'U1', 7, 1, 'approved', 'exact email match: ada@x.test', 'ada@x.test', '2026-12-01T10:00:00Z', '2026-12-02T10:00:00Z', 'fleet-steward', 'same email'),
                 ('github', 'g1', 7, 1, 'proposed', 'exact email match: ada@x.test', 'ada@x.test', '2026-12-01T10:00:00Z', null, null, null)`),
    );
    const handed: { files: unknown[]; warehouse: Record<string, string> }[] = [];
    const seen: Record<string, Record<string, unknown>[]> = {};
    const dir = mkdtempSync(join(tmpdir(), "legacy-stage-"));
    const modules: ModuleImports = {
      modules: () => [],
      files: () => undefined,
      warehouse: () => ({ "apps-platform": ["src_meta.person", "src_meta.person_identity", "src_meta.absent"] }),
      stage: () => ({ dir, at: "/legacy" }),
      invoke: async (_m, input) => {
        const i = input as (typeof handed)[number];
        handed.push(i);
        // What the worker reads: each table's file in its slot, the rows as JSON.
        for (const [t, path] of Object.entries(i.warehouse)) {
          const db = new DatabaseSync(join(dir, path.replace(/^\/legacy\//, "")), { readOnly: true });
          seen[t] = db.prepare("select row from rows").all().map((r) => JSON.parse(String(r.row)));
          db.close();
        }
        return { ok: true, value: { counts: { person: { read: 1, carried: 1 }, person_identity: { read: 2, carried: 2 } } } };
      },
    };
    const report = await importLegacy(next.store, next.owner, src, "tail", { now: () => new Date(), settings: createSettings(next.store, NO_MODULES), dumpSchema: dockerDump, modules, only: ["warehouse", "modules"] });
    // The warehouse copy leaves the tables to the module, and counts none as dropped.
    expect(report.counts.warehouse?.dropped).toEqual({});
    expect(report.listed.filter((l) => l.kind === "warehouse_table")).toEqual([
      { kind: "warehouse_table", ref: "src_meta.person", why: "carried by module apps-platform's legacy_import" },
      { kind: "warehouse_table", ref: "src_meta.person_identity", why: "carried by module apps-platform's legacy_import" },
    ]);
    expect(report.counts.modules).toEqual({ legacy: 3, imported: 3, dropped: {}, kinds: { "apps-platform.person": { legacy: 1, imported: 1, dropped: {} }, "apps-platform.person_identity": { legacy: 2, imported: 2, dropped: {} } } });
    // A declared table legacy's warehouse lacks is listed, so it never passes in silence.
    expect(report.listed.filter((l) => l.kind === "source-absent")).toEqual([{ kind: "source-absent", ref: "src_meta.absent", why: "module apps-platform declares it; legacy has no data for it, so nothing was imported" }]);
    // The module is handed each table's rows as JSON (times in UTC ISO); a table legacy never had is absent.
    expect(handed[0]?.files).toEqual([]);
    expect(handed[0]?.warehouse).toEqual({ "src_meta.person": "/legacy/apps-platform/warehouse/src_meta.person", "src_meta.person_identity": "/legacy/apps-platform/warehouse/src_meta.person_identity" });
    expect(seen["src_meta.person"]).toEqual([{ person_id: 7, display_name: null, email: "ada@x.test", created_at: "2026-12-01T10:00:00+00:00", updated_at: "2026-12-01T10:00:00+00:00" }]);
    expect(seen["src_meta.person_identity"]?.map((r) => `${String(r.source)}/${String(r.source_user_id)} ${String(r.status)} ${String(r.decided_by)}`).sort()).toEqual(["github/g1 proposed null", "slack/U1 approved fleet-steward"]);
    // Verification does not count them as lost.
    expect((await warehouseDiff(next.owner, ws, src.warehouseUrl)).map((d) => d.table)).not.toContain("src_meta.person");
  });

  test("a pull request preview's own schema stays behind: the new core builds each preview again with an empty one", async () => {
    const { legacy, next, stage } = await sides();
    const app = `app_t${randomBytes(4).toString("hex")}_pr_3`;
    cleanups.push(() => legacy.store.pool.query(`drop schema if exists ${app} cascade`));
    await legacy.store.tx((tx) => tx.query(`create schema ${app}; create table ${app}.note (id int primary key); insert into ${app}.note values (1);
      create sequence ${app}.n; select nextval('${app}.n'); create materialized view ${app}.m as select id from ${app}.note`));
    await stage("pre");
    await stage("tail");
    expect(await rowsOf({ store: next.owner }, `select 1 from pg_namespace where nspname = '${app}'`)).toEqual([]);
  });

  test("app data survives the cutover", async () => {
    const { legacy, next, ws, src, stage } = await sides();
    const app = `app_t${randomBytes(4).toString("hex")}`;
    const login = appLogin(String((await next.owner.pool.query("select current_database() as db")).rows[0]?.db), app.slice("app_".length));
    cleanups.push(() => next.owner.pool.query(`drop schema if exists ${app} cascade; drop owned by ${login}; drop role if exists ${login}`));
    await legacy.store.tx((tx) =>
      tx.query(`create schema ${app};
        create table ${app}.feedback (id bigserial primary key, note text not null, at timestamptz not null default now());
        create table ${app}.doc (id int primary key, body jsonb not null, extra jsonb);
        insert into ${app}.doc values (1, 'null', null), (2, '{"a": null}', 'null');
        create materialized view ${app}.z_base as select id from ${app}.feedback;
        create materialized view ${app}.counts as select count(*) as n from ${app}.z_base;
        create function ${app}.who() returns text language sql security definer as 'select current_user::text';
        create table ${app}.vote (big bigint primary key, feedback bigint not null references ${app}.feedback (id), workspace_id text not null, amount numeric not null);
        create table ${app}.ci_run (repo text, ms int);
        create view ${app}.recent as select id, note from ${app}.feedback order by id desc;
        insert into ${app}.feedback (note) select 'note ' || g from generate_series(1, 30) g;
        insert into ${app}.ci_run values ('a', 1), ('b', 2);
        insert into ${app}.vote values (9007199254740993, 30, 'tenant-a', 0.12345678901234567890123), (9007199254740995, 1, 'tenant-b', 1)`),
    );

    await stage("pre");
    await legacy.store.pool.query(`insert into ${app}.feedback (note) values ('after pre'); delete from ${app}.ci_run where repo = 'a'`);
    await stage("tail");

    for (const q of [`select id, note, at from ${app}.feedback order by id`, `select * from ${app}.recent`, `select * from ${app}.ci_run order by repo`, `select big::text, feedback, workspace_id, amount::text from ${app}.vote order by big`, `select id, body, extra, extra is null as sql_null from ${app}.doc order by id`])
      expect(await rowsOf({ store: next.owner }, q)).toEqual(await rowsOf(legacy, q));
    // The materialized view is filled, and the app's function runs as the app's own login.
    expect(await rowsOf({ store: next.owner }, `select n::int from ${app}.counts`)).toEqual([{ n: 31 }]);
    expect(await rowsOf({ store: next.owner }, `select ${app}.who() as w`)).toEqual([{ w: login }]);
    // The app's foreign key is back once every row is in.
    expect(await rowsOf({ store: next.owner }, `select conname from pg_constraint where contype = 'f' and connamespace = '${app}'::regnamespace`)).toHaveLength(1);
    const [owner] = await rowsOf({ store: next.owner }, `select pg_get_userbyid(nspowner) as o from pg_namespace where nspname = '${app}'`);
    expect(owner).toEqual({ o: login });
    // A re-run after the keys were restored sets them aside again and puts them back.
    await legacy.store.pool.query(`delete from ${app}.vote where feedback = 30; delete from ${app}.feedback where id = 30`);
    await stage("tail");
    expect(await rowsOf({ store: next.owner }, `select count(*)::int n from ${app}.feedback`)).toEqual([{ n: 30 }]);
    expect(await rowsOf({ store: next.owner }, `select conname from pg_constraint where contype = 'f' and connamespace = '${app}'::regnamespace`)).toHaveLength(1);
    // The sequence continues after legacy's last id, so the app's next insert does not collide.
    const [nextId] = await rowsOf({ store: next.owner }, `insert into ${app}.feedback (note) values ('new core') returning id::int`);
    expect(nextId).toEqual({ id: 32 });
    expect(await warehouseDiff(next.owner, ws, src.warehouseUrl)).toEqual([{ table: `${app}.feedback`, missing: 0, changed: 0, extra: 1 }]);
  });

  test("a table, a sequence and a key that can't be carried are left behind by name; the app keeps its other tables and its key on new rows", async () => {
    const { legacy, next, stage } = await sides();
    const app = `app_t${randomBytes(4).toString("hex")}`;
    const login = appLogin(String((await next.owner.pool.query("select current_database() as db")).rows[0]?.db), app.slice("app_".length));
    cleanups.push(() => next.owner.pool.query(`drop schema if exists ${app} cascade; drop owned by ${login}; drop role if exists ${login}`));
    await legacy.store.tx((tx) =>
      tx.query(`create schema ${app};
        create table ${app}.feedback (id bigserial primary key, note text not null);
        create table ${app}.vote (id int primary key, feedback bigint not null references ${app}.feedback (id));
        insert into ${app}.feedback (note) values ('one'), ('two');
        insert into ${app}.vote values (1, 1)`),
    );
    await stage("pre");
    // The new side refuses the next row and the next number; legacy adds both, and a row that needs them.
    await next.owner.pool.query(`alter table ${app}.feedback add check (note <> 'three'); alter sequence ${app}.feedback_id_seq maxvalue 2`);
    await legacy.store.pool.query(`insert into ${app}.feedback (note) values ('three')`);
    await legacy.store.pool.query(`insert into ${app}.vote values (2, 3)`);
    await stage("tail");
    expect((await rowsOf({ store: next.owner }, "select ref from cutover.report where kind = 'left_behind' order by ref")).map((r) => (r as { ref: string }).ref)).toEqual([
      `tail.warehouse: ${app}.feedback`,
      `tail.warehouse: ${app}.vote foreign key vote_feedback_fkey`,
      `tail.warehouse: sequence ${app}.feedback_id_seq`,
    ]);
    expect(await rowsOf({ store: next.owner }, `select id from ${app}.vote order by id`)).toEqual([{ id: 1 }, { id: 2 }]);
    await expect(next.owner.pool.query(`insert into ${app}.vote values (3, 99)`)).rejects.toThrow("vote_feedback_fkey");
  });

  test("a legacy install with no warehouse: both warehouse steps read nothing, say so once, and verification finds nothing to compare", async () => {
    const next = await withDb();
    cleanups.push(() => next.drop());
    const ws = WorkspaceId.parse(randomUUID());
    await next.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
    // Its warehouse app was declared and never deployed: the cutover passes no URL, and says so.
    const src = { root: mkdtempSync(join(tmpdir(), "legacy-")), pcSchema: "cutover_pc", warehouseUrl: null };
    const handed: Record<string, string>[] = [];
    const modules: ModuleImports = {
      modules: () => [],
      files: () => undefined,
      warehouse: () => ({ "apps-platform": ["src_meta.person"] }),
      stage: () => ({ dir: mkdtempSync(join(tmpdir(), "legacy-stage-")), at: "/legacy" }),
      invoke: async (_m, input) => (handed.push((input as { warehouse: Record<string, string> }).warehouse), { ok: true, value: { counts: {} } }),
    };
    const stage = (s: "pre" | "tail") => importLegacy(next.store, next.owner, src, s, { now: () => new Date(), settings: createSettings(next.store, NO_MODULES), dumpSchema: dockerDump, modules, only: ["warehouse", "modules", "ingest"] });
    const none = { kind: "warehouse", ref: "legacy warehouse", why: "legacy had no warehouse Postgres container or data at the cutover: there were no warehouse rows to carry" };
    const pre = await stage("pre");
    expect(pre.counts.warehouse).toEqual({ legacy: 0, imported: 0, dropped: {} });
    expect(pre.listed).toEqual([none]);
    const tail = await stage("tail");
    expect(tail.counts.warehouse).toEqual({ legacy: 0, imported: 0, dropped: {} });
    // With no warehouse no legacy source schema can hold rows, so no connection ends bulk-on.
    expect(tail.counts.ingest).toEqual({ legacy: 0, imported: 0, dropped: {} });
    // A table a module declares is one legacy has no data for, listed as such; the module is handed none.
    expect(tail.counts.modules).toMatchObject({ legacy: 0, imported: 0, dropped: {} });
    expect(handed).toEqual([{}]);
    expect(tail.listed.filter((l) => l.kind === "source-absent")).toEqual([{ kind: "source-absent", ref: "src_meta.person", why: "module apps-platform declares it; legacy has no data for it, so nothing was imported" }]);
    // One row for the whole warehouse, however often the steps run.
    expect(await rowsOf({ store: next.owner }, "select kind, ref from cutover.report where kind = 'warehouse'")).toEqual([{ kind: "warehouse", ref: "legacy warehouse" }]);
    // Verification compares nothing and counts no warehouse row lost (the other checks need a whole legacy install).
    expect(await warehouseDiff(next.owner, ws, null)).toEqual([]);
    const checks = new Map((await verifyImport(next.owner, src)).checks.map((c) => [c.name, c.detail]));
    expect(checks.get("warehouse")).toBe("ok");
    // The stage request carries "none" as null, never as a missing URL.
    expect(ImportRequest.parse({ stage: "tail", from: src.root, warehouseUrl: null }).warehouseUrl).toBeNull();
    expect(() => ImportRequest.parse({ stage: "tail", from: src.root })).toThrow();
  });
});
