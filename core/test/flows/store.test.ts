import { expect, test } from "bun:test";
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
