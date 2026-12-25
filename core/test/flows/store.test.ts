import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BASELINE_MIGRATION } from "../../src/kinds/index.ts";
import { migrate } from "../../src/store/index.ts";
import { emptyDb, migrationsDir } from "../harness.ts";

const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("migrate applies once and refuses an edited migration", async () => {
  const db = await emptyDb();
  try {
    expect((await migrate(db.store, migrationsDir)).applied).toEqual(files);
    expect((await migrate(db.store, migrationsDir)).applied).toEqual([]);

    const copy = mkdtempSync(join(tmpdir(), "core-migrations-"));
    cpSync(new URL(".", migrationsDir), copy, { recursive: true });
    writeFileSync(join(copy, BASELINE_MIGRATION), `${readFileSync(join(copy, BASELINE_MIGRATION), "utf8")} `);
    await expect(migrate(db.store, pathToFileURL(`${copy}/`))).rejects.toThrow(`${BASELINE_MIGRATION} was edited after it was applied`);
  } finally {
    await db.drop();
  }
});

test("migrate accepts an edited migration declared by its sidecar, and refuses a mismatched sidecar", async () => {
  const db = await emptyDb();
  try {
    const dir = mkdtempSync(join(tmpdir(), "core-migrations-"));
    const at = pathToFileURL(`${dir}/`);
    const name = "202612071200_sidecar.sql";
    const file = join(dir, name);
    const original = "create table sidecar_probe (n int);";
    writeFileSync(file, original);
    expect((await migrate(db.store, at)).applied).toEqual([name]);
    const edited = `${original}\n`;
    writeFileSync(file, edited);
    const [was, now] = [sha(original), sha(edited)];
    await expect(migrate(db.store, at)).rejects.toThrow(`${name} was edited after it was applied`);
    const ledger = async () => (await db.store.pool.query<{ sha256: string }>("select sha256 from core_meta.migrations where name = $1", [name])).rows;
    expect(await ledger()).toEqual([{ sha256: was }]);
    writeFileSync(join(dir, `${name}.accepted`), `${was}\n${was}\n`);
    await expect(migrate(db.store, at)).rejects.toThrow(`${name} was edited after it was applied`);
    expect(await ledger()).toEqual([{ sha256: was }]);
    writeFileSync(join(dir, `${name}.accepted`), `# current\n${now}\n# shipped\n${was}\n`);
    expect((await migrate(db.store, at)).applied).toEqual([]);
    expect(await ledger()).toEqual([{ sha256: now }]);
    expect((await migrate(db.store, at)).applied).toEqual([]);
    expect(await ledger()).toEqual([{ sha256: now }]);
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
  } finally {
    await db.drop();
  }
});

test("timestamped files sort after the numbered ones", async () => {
  const db = await emptyDb();
  try {
    const dir = mkdtempSync(join(tmpdir(), "mig-ts-"));
    const at = pathToFileURL(`${dir}/`);
    const put = (name: string, sql: string) => writeFileSync(join(dir, name), sql);
    put("202612071200_c.sql", "insert into ts_probe values (3);");
    put("202612071200_b.sql", "insert into ts_probe values (2);");
    put("0001_a.sql", "create table ts_probe (n int);");
    expect((await migrate(db.store, at)).applied).toEqual(["0001_a.sql", "202612071200_b.sql", "202612071200_c.sql"]);
    expect((await migrate(db.store, at)).applied).toEqual([]);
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
