import { afterAll, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { withDb } from "../harness.ts";

// The contract phase of earlier expand migrations: a table or column no release reads or writes any more is gone once the
// module's migrations have run in order; what the module still uses stays.
const MODULES = new URL("../../modules/", import.meta.url);
const DROPPED: Record<string, { tables: string[]; columns: [string, string][]; kept: string[] }> = {
  intake: { tables: ["day0"], columns: [["items", "claim_at"]], kept: ["items"] },
  slack: { tables: ["bindings", "channel_memory", "dm_peers"], columns: [], kept: ["teams"] },
  monitoring: { tables: ["filed"], columns: [], kept: ["deliveries"] },
  "apps-platform": { tables: ["alerts_filed"], columns: [], kept: ["health_seen"] },
};

const db = await withDb();
afterAll(() => db.drop());

for (const [module, want] of Object.entries(DROPPED)) {
  test(`${module}: ${[...want.tables, ...want.columns.map((c) => c.join("."))].join(", ")} are dropped after its migrations, the rest stays`, async () => {
    const dir = new URL(`${module}/migrations/`, MODULES);
    const schema = `drops_${module.replaceAll("-", "_")}`;
    const tables = await db.owner.tx(async (t) => {
      await t.query(`create schema ${schema}`);
      await t.query(`set local search_path = ${schema}`);
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) await t.query(readFileSync(new URL(f, dir), "utf8"));
      return (await t.query("select table_name as t from information_schema.tables where table_schema = $1", [schema])).rows.map((r) => String(r.t));
    });
    for (const name of want.tables) expect(tables).not.toContain(name);
    for (const name of want.kept) expect(tables).toContain(name);
    for (const [table, column] of want.columns) {
      const { rows } = await db.owner.tx((t) => t.query("select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = $3", [schema, table, column]));
      expect(rows).toEqual([]);
    }
  }, 60_000);
}
