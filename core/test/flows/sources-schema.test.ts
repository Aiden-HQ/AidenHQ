import { COLUMN_TYPES } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { grantSourceReads, validateDecl } from "../../src/sources/index.ts";
import { MESSAGE, sourcesDb, testDecl } from "../fixtures/source-world.ts";

type W = Awaited<ReturnType<typeof sourcesDb>>;
const grant = async (w: W, sources: string[]) => {
  const admin = w.deps.admin();
  try {
    await admin.tx((tx) => grantSourceReads(tx, w.ws, "app_probe", sources));
  } finally {
    await admin.close();
  }
};
async function inDb(fn: (w: W) => Promise<void>) {
  const w = await sourcesDb();
  try {
    await fn(w);
  } finally {
    await w.close();
  }
}
const relations = async (w: W, schema: string) =>
  (await w.db.owner.pool.query("select relname from pg_class where relnamespace = (select oid from pg_namespace where nspname = $1) and relkind in ('r', 'v') order by relname", [schema])).rows.map((r) => r.relname);
const schemaCode = async (w: W, schema: string) =>
  Number(
    (
      await w.db.owner.pool.query(
        `select (select count(*) from pg_trigger t join pg_class r on r.oid = t.tgrelid where r.relnamespace = to_regnamespace($1) and not t.tgisinternal)
              + (select count(*) from pg_rewrite x join pg_class r on r.oid = x.ev_class where r.relnamespace = to_regnamespace($1) and x.rulename <> '_RETURN')
              + (select count(*) from pg_proc p where p.pronamespace = to_regnamespace($1)) as n`,
        [schema],
      )
    ).rows[0].n,
  );
const view = (select: string) => testDecl({ views: [{ name: "evil", select }] });

test("module DDL is additive only", () =>
  inDb(async (w) => {
    await w.apply();
    const wider = testDecl({ tables: [{ ...MESSAGE, cols: { ...MESSAGE.cols, thread_ts: "text" } }] });
    await w.apply(wider);
    const cols = await w.db.owner.pool.query("select column_name from information_schema.columns where table_schema = 'src_test' and table_name = 'message'");
    expect(cols.rows.map((r) => r.column_name)).toContain("thread_ts");
    // Re-applying the same declaration changes nothing and is not read as a type change.
    await w.apply(wider);
    const retyped = testDecl({ tables: [{ ...MESSAGE, cols: { ...MESSAGE.cols, sent_at: "text" } }] });
    await expect(w.apply(retyped)).rejects.toThrow(/message column sent_at: type timestamp with time zone cannot change to text/);
    const searched = testDecl({ tables: [{ ...MESSAGE, cols: { ...MESSAGE.cols, thread_ts: "text" }, search: ["text", "user_id"] }] });
    await expect(w.apply(searched)).rejects.toThrow(/search \(text, user_id\) cannot change/);
    const rekeyed = testDecl({ tables: [{ ...MESSAGE, key: ["ts"] }] });
    await expect(w.apply(rekeyed)).rejects.toThrow(/message: key/);
    expect(await schemaCode(w, "src_test")).toBe(0);
  }));

test("view SQL cannot read outside its schema", () =>
  inDb(async (w) => {
    await w.db.owner.pool.query("create schema src_other; create table src_other.t (x int)");
    await expect(w.apply(view("SELECT * FROM core.users"))).rejects.toThrow(/permission denied/);
    expect(await relations(w, "src_test")).toEqual([]);
    await expect(w.apply(view("SELECT * FROM src_other.t"))).rejects.toThrow(/permission denied/);
    expect(await relations(w, "src_test")).toEqual([]);
  }));

test("view SQL cannot escape its role", () =>
  inDb(async (w) => {
    await expect(w.apply(view("SELECT 1; RESET ROLE; CREATE VIEW x AS SELECT * FROM core.users"))).rejects.toThrow();
    await expect(w.apply(view("SELECT 1; SET ROLE aidenhq_app; CREATE VIEW src_test.x AS SELECT * FROM core.users"))).rejects.toThrow();
    expect(await relations(w, "src_test")).toEqual([]);
    // A view whose function reads core data at query time runs it as the reader, who holds no core rights.
    await w.apply(view("SELECT query_to_xml('select email from core.users', true, false, '') AS x"));
    const c = await w.db.owner.pool.connect();
    try {
      await c.query("begin; set local role agents_open");
      await expect(c.query("select * from src_test.evil")).rejects.toThrow(/permission denied/);
    } finally {
      await c.query("rollback");
      c.release();
    }
  }));

test("column types come from the vocabulary", () =>
  inDb(async (w) => {
    for (const bad of ["text) ; DROP TABLE core.tasks; --", "text DEFAULT pg_read_file('/etc/passwd')", "serial"]) {
      const decl = testDecl({ tables: [{ ...MESSAGE, cols: { ...MESSAGE.cols, evil: bad } }] });
      await expect(w.apply(decl)).rejects.toThrow(`table message column evil: type ${JSON.stringify(bad)}`);
    }
    expect(await relations(w, "src_test")).toEqual([]);
    const every = Object.fromEntries(COLUMN_TYPES.map((t, i) => [`c${i}`, t]));
    const decl = testDecl({ tables: [{ name: "every", key: ["c0"], cols: every, tracked: [] }], views: [] });
    await w.apply(decl);
    await w.apply(decl);
  }));

test("bad identifiers are refused", () =>
  inDb(async (w) => {
    await expect(w.apply(testDecl({ tables: [{ ...MESSAGE, name: "x; drop" }] }))).rejects.toThrow(/tables\.0\.name/);
    await expect(w.apply(testDecl({ tables: [{ ...MESSAGE, name: "change" }] }))).rejects.toThrow(/the name is the kernel's/);
    await expect(w.apply(testDecl({ tables: [{ ...MESSAGE, cols: { ...MESSAGE.cols, seq: "bigint" } }] }))).rejects.toThrow(/column seq: the name is the kernel's/);
    await expect(w.apply(testDecl({ tables: [{ ...MESSAGE, tracked: ["nope"] }] }))).rejects.toThrow(/column nope: named in tracked/);
    expect(await w.db.owner.pool.query("select 1 from pg_namespace where nspname = 'src_test'").then((r) => r.rowCount)).toBe(0);
  }));

test("src tables carry workspace_id and the legacy columns", () =>
  inDb(async (w) => {
    await w.apply();
    const cols = await w.db.owner.pool.query("select column_name, data_type from information_schema.columns where table_schema = 'src_test' and table_name = 'message' order by ordinal_position");
    expect(cols.rows.map((r) => r.column_name)).toEqual(["workspace_id", "channel_id", "ts", "user_id", "text", "sent_at", "edited_at", "deleted", "labels", "permalink", "tsv", "baseline", "first_seen_at", "ingested_at", "seq"]);
    const key = await w.db.owner.pool.query("select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indrelid = 'src_test.message'::regclass and i.indisprimary");
    expect(key.rows.map((r) => r.attname).sort()).toEqual(["channel_id", "ts", "workspace_id"]);
    expect(await relations(w, "src_test")).toEqual(["change", "message", "messages", "users"]);
    const comment = await w.db.owner.pool.query("select obj_description('src_test.messages'::regclass) as c");
    expect(comment.rows[0].c).toBe("Every message; it's untrusted.");
  }));

test("view declarations cannot install code", () =>
  inDb(async (w) => {
    await expect(w.apply(view("SELECT 1; CREATE FUNCTION src_test.f() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end'"))).rejects.toThrow();
    await expect(w.apply(view("SELECT 1; CREATE TRIGGER t BEFORE INSERT ON src_test.message FOR EACH ROW EXECUTE FUNCTION src_test.f()"))).rejects.toThrow();
    expect(await relations(w, "src_test")).toEqual([]);
    expect(await schemaCode(w, "src_test")).toBe(0);
  }));

test("an app login reads only its declared sources' views", () =>
  inDb(async (w) => {
    await w.apply();
    await w.apply(testDecl({ name: "other", views: [{ name: "v", select: "SELECT 1 AS x" }] }), "other");
    await w.db.owner.pool.query("create role app_probe nologin");
    try {
      await grant(w, ["test"]);
      const can = async (what: string) => (await w.db.owner.pool.query(`select has_table_privilege('app_probe', $1, 'select') as ok`, [what])).rows[0].ok;
      expect(await can("src_test.messages")).toBe(true);
      expect(await can("src_test.message")).toBe(false);
      // A view that gains a column in the middle (Postgres's own replace refuses it) is dropped and created, its readers kept.
      await w.apply(testDecl({ views: [{ name: "messages", select: "SELECT channel_id, ts, sent_at, user_id, text, deleted, baseline, seq FROM src_test.message" }] }));
      const cols = await w.db.owner.pool.query("select column_name from information_schema.columns where table_schema = 'src_test' and table_name = 'messages' order by ordinal_position");
      expect(cols.rows.map((r) => r.column_name)).toEqual(["channel_id", "ts", "sent_at", "user_id", "text", "deleted", "baseline", "seq"]);
      expect(await can("src_test.messages")).toBe(true);
      expect(await can("src_other.v")).toBe(false);
      await grant(w, ["other"]);
      expect(await can("src_test.messages")).toBe(false);
      expect(await can("src_other.v")).toBe(true);
      const usage = await w.db.owner.pool.query("select has_schema_privilege('app_probe', 'src_test', 'usage') as ok");
      expect(usage.rows[0].ok).toBe(false);
      // A view the current declaration dropped stays in the schema but is granted to no app.
      await w.apply(testDecl({ views: [] }));
      await grant(w, ["test"]);
      expect(await can("src_test.messages")).toBe(false);
    } finally {
      await w.db.owner.pool.query("drop owned by app_probe; drop role app_probe");
    }
  }));



test("a declaration applied whole again issues no view DDL; a changed or missing view is replaced", () =>
  inDb(async (w) => {
    const rule = async () => (await w.db.owner.pool.query("select x.xmin::text as v from pg_rewrite x join pg_class r on r.oid = x.ev_class where r.relnamespace = 'src_test'::regnamespace and r.relname = 'v' and x.rulename = '_RETURN'")).rows[0]?.v;
    const decl = (select: string) => testDecl({ views: [{ name: "v", select, comment: "first" }] });
    await w.apply(decl("SELECT 1 AS x"));
    const first = await rule();
    await w.apply(decl("SELECT 1 AS x"));
    expect(await rule()).toBe(first);
    // Grants are still reconciled on the skipped load.
    await w.db.owner.pool.query("revoke select on src_test.v from agents_open");
    await w.apply(decl("SELECT 1 AS x"));
    expect((await w.db.owner.pool.query("select has_table_privilege('agents_open', 'src_test.v', 'select') as ok")).rows[0].ok).toBe(true);
    await w.apply(decl("SELECT 2 AS x"));
    expect(await rule()).not.toBe(first);
    await w.db.owner.pool.query("drop view src_test.v");
    await w.apply(decl("SELECT 2 AS x"));
    expect(await relations(w, "src_test")).toContain("v");
  }));

test("an upgrade moves existing github issue keys to lowercase, keeping one row per issue", () =>
  inDb(async (w) => {
    const issue = { name: "issue", key: ["repo", "number"], cols: { repo: "text", number: "integer", state: "text" }, tracked: ["state"] };
    await w.apply({ name: "github", tables: [issue], cursor: "time", historyDays: 0, everyMs: 60_000 }, "github");
    const q = (sql: string, values: unknown[] = []) => w.db.owner.pool.query(sql, values);
    await q(
      `insert into src_github.issue (workspace_id, repo, number, state, ingested_at, seq) values
         ($1, 'Acme/Api', 1, 'open', now(), nextval('src_meta.seq')),
         ($1, 'Acme/Api', 2, 'closed', now(), nextval('src_meta.seq')),
         ($1, 'acme/api', 2, 'open', now() - interval '1 minute', nextval('src_meta.seq')),
         ($1, 'Acme/Api', 3, 'open', now() - interval '1 minute', nextval('src_meta.seq')),
         ($1, 'acme/api', 3, 'closed', now(), nextval('src_meta.seq'))`,
      [w.ws],
    );
    const migration = readFileSync(new URL("../fixtures/squashed-migrations/202612100637_normalize_github_issue_repo.sql", import.meta.url), "utf8");
    await q(migration);
    expect((await q("select repo, number, state from src_github.issue where workspace_id = $1 order by number", [w.ws])).rows).toEqual([
      { repo: "acme/api", number: 1, state: "open" },
      { repo: "acme/api", number: 2, state: "closed" },
      { repo: "acme/api", number: 3, state: "closed" },
    ]);
  }));


test("a source can drop its search list: the tsv column and index go, a null tsv view and a view over it keep working", () =>
  inDb(async (w) => {
    const q = (sql: string) => w.db.owner.pool.query(sql);
    const withView = (search: boolean) => {
      const table = search ? MESSAGE : { ...MESSAGE, search: undefined };
      const tsv = search ? "tsv" : "null::tsvector as tsv";
      return testDecl({ tables: [table, testDecl().tables[1]!], views: [{ name: "messages", select: `SELECT channel_id, ts, text, seq, ${tsv} FROM src_test.message` }] });
    };
    await w.apply(withView(true));
    // A view over the published view, as an app's would be.
    await q("create view public.over_messages as select channel_id, tsv from src_test.messages");
    const hasTsv = async () => (await q("select 1 from pg_attribute where attrelid = 'src_test.message'::regclass and attname = 'tsv' and not attisdropped")).rowCount;
    const hasIndex = async () => (await q("select 1 from pg_class where relnamespace = 'src_test'::regnamespace and relname = 'message_tsv'")).rowCount;
    expect([await hasTsv(), await hasIndex()]).toEqual([1, 1]);
    await w.apply(withView(false));
    expect([await hasTsv(), await hasIndex()]).toEqual([0, 0]);
    expect((await q("select tsv from src_test.messages")).rows.every((r) => r.tsv === null)).toBe(true);
    expect((await q("select channel_id, tsv from public.over_messages")).rowCount).toBe(0);
    // Loading it again changes nothing; going back to a search list on the existing table is still refused.
    await w.apply(withView(false));
    await expect(w.apply(withView(true))).rejects.toThrow(/search \(text\) cannot change/);
    await q("drop view public.over_messages");
  }));

test("a source keyed by its events' own namespace cannot derive events from rows, which name none", () => {
  expect(() => validateDecl(testDecl({ namespace: "event" }))).toThrow("announce derives events with no namespace");
  expect(() => validateDecl(testDecl({ namespace: "event", tables: [{ ...MESSAGE, announce: undefined }] }))).not.toThrow();
});

const derived = (extra: Record<string, string> = {}, hide?: string[], views: { name: string; select: string }[] = []) =>
  testDecl({
    tables: [{ ...MESSAGE, cols: { ...MESSAGE.cols, ...extra }, view: { name: "all_messages", comment: "Every message.", ...(hide ? { hide } : {}) } }],
    views,
    changes: { comment: "What changed.", scope: "channel_id", url: false },
  });
const viewCols = (w: W, name: string) =>
  w.db.owner.pool.query("select column_name from information_schema.columns where table_schema = 'src_test' and table_name = $1 order by ordinal_position", [name]).then((r) => r.rows.map((x) => x.column_name));

test("a table's view and the changes view are derived from the declaration, so a new column is in its view", () =>
  inDb(async (w) => {
    await w.apply(derived());
    expect(await viewCols(w, "all_messages")).toEqual([...Object.keys(MESSAGE.cols), "baseline", "first_seen_at", "ingested_at", "seq", "tsv"]);
    expect(await viewCols(w, "changes")).toEqual(["seq", "entity", "entity_id", "channel_id", "field", "old_value", "new_value", "observed_at", "baseline"]);
    const comment = await w.db.owner.pool.query("select obj_description('src_test.all_messages'::regclass, 'pg_class') as c");
    expect(comment.rows[0].c).toBe("Every message.");
    await w.apply(derived({ thread_ts: "text" }));
    expect(await viewCols(w, "all_messages")).toContain("thread_ts");
    expect(() => validateDecl(derived({}, ["nope"]))).toThrow("hides nope, which is not a column");
    expect(() => validateDecl(derived({}, ["text"]))).toThrow("hides text, which the table searches");
    expect(() => validateDecl(testDecl({ tables: [{ ...MESSAGE, view: { name: "messages", comment: "x" } }] }))).toThrow("the name is already a table");
  }));

test("a hand-written view may read a derived one, on a fresh install", () =>
  inDb(async (w) => {
    await w.apply(derived({}, undefined, [{ name: "recent", select: "SELECT channel_id, ts FROM src_test.all_messages" }]));
    expect(await viewCols(w, "recent")).toEqual(["channel_id", "ts"]);
  }));
