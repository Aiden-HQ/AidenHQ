import { afterEach, expect, test } from "bun:test";
import { makeAuth, makeOauth } from "../../src/identity/index.ts";
import { withDb } from "../harness.ts";

// ADR 0011: Better Auth's tables are hand-kept DDL in our migrations, never generated at runtime. This is the check that a
// Better Auth bump (or a plugin option we turn on) that needs a new table or column fails here, in CI, and not on an install.
// It reads the schema Better Auth derives from our exact options and pinned version, and asks the migrated database for each field.
let db: Awaited<ReturnType<typeof withDb>> | undefined;
afterEach(async () => {
  await db?.drop();
  db = undefined;
});

test("every table and column Better Auth's pinned version derives from our options is in the migrations", async () => {
  db = await withDb();
  const { pool } = db.owner;
  const have = new Set((await pool.query("select table_schema || '.' || table_name || '.' || column_name as c from information_schema.columns")).rows.map((r) => String(r.c)));
  const missing: string[] = [];
  let tables = 0;
  for (const auth of [makeAuth(pool, "x".repeat(32)), makeOauth(pool, "x".repeat(32), "http://127.0.0.1:1")]) {
    for (const t of Object.values((await auth.$context).tables ?? {})) {
      tables += 1;
      const [schema, name] = t.modelName.includes(".") ? t.modelName.split(".") : ["public", t.modelName];
      if (!have.has(`${schema}.${name}.id`)) missing.push(`${t.modelName}.id`); // Better Auth adds the id beside the declared fields
      for (const [key, f] of Object.entries(t.fields)) if (!have.has(`${schema}.${name}.${f.fieldName ?? key}`)) missing.push(`${t.modelName}.${f.fieldName ?? key}`);
    }
  }
  expect(tables).toBeGreaterThan(8);
  expect(missing).toEqual([]);
});
