import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { migrate } from "../../src/store/index.ts";
import { emptyDb, migrationsDir, withDb } from "../harness.ts";

const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();

test("migrate applies once and refuses an edited migration", async () => {
  const db = await emptyDb();
  try {
    expect((await migrate(db.store, migrationsDir)).applied).toEqual(files);
    expect((await migrate(db.store, migrationsDir)).applied).toEqual([]);

    const copy = mkdtempSync(join(tmpdir(), "core-migrations-"));
    cpSync(new URL(".", migrationsDir), copy, { recursive: true });
    writeFileSync(join(copy, "0001_init.sql"), `${readFileSync(join(copy, "0001_init.sql"), "utf8")} `);
    await expect(migrate(db.store, pathToFileURL(`${copy}/`))).rejects.toThrow(/0001_init\.sql was edited after it was applied/);
  } finally {
    await db.drop();
  }
});

test("migrate applies an unapplied file numbered below the newest applied one, in number order", async () => {
  const db = await emptyDb();
  try {
    const dir = mkdtempSync(join(tmpdir(), "core-migrations-"));
    const at = pathToFileURL(`${dir}/`);
    const put = (name: string, sql: string) => writeFileSync(join(dir, name), sql);
    put("0001_a.sql", "create table out_of_order (n int);");
    put("0004_d.sql", "insert into out_of_order values (4);");
    expect((await migrate(db.store, at)).applied).toEqual(["0001_a.sql", "0004_d.sql"]);
    // Two lanes' files merge afterwards, numbered below the newest applied; the later one needs the earlier one's column.
    put("0002_b.sql", "alter table out_of_order add column note text;");
    put("0003_c.sql", "insert into out_of_order values (3, 'c');");
    expect((await migrate(db.store, at)).applied).toEqual(["0002_b.sql", "0003_c.sql"]);
    const rows = await db.store.tx((tx) => tx.query("select name from core_meta.migrations order by applied_at, name"));
    expect(rows.rows.map((r) => r.name)).toEqual(["0001_a.sql", "0004_d.sql", "0002_b.sql", "0003_c.sql"]);
    expect((await migrate(db.store, at)).applied).toEqual([]);
    // An applied file still may not change.
    put("0002_b.sql", "alter table out_of_order add column note text; ");
    await expect(migrate(db.store, at)).rejects.toThrow(/0002_b\.sql was edited after it was applied/);
  } finally {
    await db.drop();
  }
});

test("an install's ledger keyed by number moves to names, and timestamped files sort after the numbered ones", async () => {
  const db = await emptyDb();
  try {
    const dir = mkdtempSync(join(tmpdir(), "mig-ts-"));
    const at = pathToFileURL(`${dir}/`);
    const put = (name: string, sql: string) => writeFileSync(join(dir, name), sql);
    put("0001_a.sql", "create table ts_probe (n int);");
    await db.store.tx(async (tx) => {
      await tx.query("create schema core_meta");
      await tx.query("create table core_meta.migrations (id int primary key, name text not null, sha256 text not null, applied_at timestamptz not null default now())");
      await tx.query("insert into core_meta.migrations (id, name, sha256) values (1, '0001_a.sql', $1)", [createHash("sha256").update("create table ts_probe (n int);").digest("hex")]);
      await tx.query("create table ts_probe (n int)");
    });
    put("202612071200_b.sql", "insert into ts_probe values (2);");
    put("202612071200_c.sql", "insert into ts_probe values (3);");
    expect((await migrate(db.store, at)).applied).toEqual(["202612071200_b.sql", "202612071200_c.sql"]);
    expect((await migrate(db.store, at)).applied).toEqual([]);
    // The old id column is still readable (a rollback's kernel selects it) and the new rows leave it empty.
    const ids = await db.store.tx((tx) => tx.query("select id from core_meta.migrations order by applied_at, name"));
    expect(ids.rows.map((r) => r.id)).toEqual([1, null, null]);
  } finally {
    await db.drop();
  }
});

test("two concurrent migrators apply each file once", async () => {
  const db = await emptyDb();
  try {
    const runs = await Promise.all([migrate(db.store, migrationsDir), migrate(db.store, migrationsDir)]);
    expect(runs.flatMap((r) => r.applied).sort()).toEqual(files);
    const rows = await db.store.tx((tx) => tx.query("select count(*)::int as n from core_meta.migrations"));
    expect(rows.rows[0].n).toBe(files.length);
  } finally {
    await db.drop();
  }
});

test("parallel harness databases are isolated", async () => {
  const [a, b] = await Promise.all([withDb(), withDb()]);
  try {
    await a.store.tx((tx) => tx.query("insert into core.workspaces (id) values (gen_random_uuid())"));
    const count = (db: typeof a) => db.store.tx((tx) => tx.query("select count(*)::int as n from core.workspaces")).then((r) => r.rows[0].n);
    expect(await count(a)).toBe(1);
    expect(await count(b)).toBe(0);
  } finally {
    await Promise.all([a.drop(), b.drop()]);
  }
});
