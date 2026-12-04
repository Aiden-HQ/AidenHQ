// The runtime image runs src/server/*.ts with plain node (types stripped, no build): they must load there, with `pg` the one runtime
// dependency, and the pool must read its URL from the secret file the platform mounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("src/server loads under node and builds its pool from the DATABASE_URL secret file", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "db-")), "DATABASE_URL");
  writeFileSync(file, "postgres://app_demo:pw@warehouse.invalid:5432/warehouse\n");
  process.env.DATABASE_URL_FILE = file;
  const { db, sql } = await import("../src/server/db.ts");
  const { view } = await import("../src/server/sources.ts");
  assert.equal(sql`select ${1}`.text, "select $1");
  assert.equal(view("github", "issues").text, '"src_github"."issues"');
  const pool = db();
  assert.equal(pool.options.connectionString, "postgres://app_demo:pw@warehouse.invalid:5432/warehouse"); // lazy: nothing connects until a query runs
  assert.equal(db(), pool);
  await pool.end();
});
