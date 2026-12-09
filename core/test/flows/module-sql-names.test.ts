import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { migrationsDir, withDb } from "../harness.ts";

// A module schema and its logins made before module names wrote `-` as `_` are renamed in place, data and grants kept;
// another database's roles (same cluster, another tag) are left alone.
test("an existing install's hyphenated module schema and roles become underscored", async () => {
  const db = await withDb();
  const ws = randomUUID();
  const dbName = new URL(db.url).pathname.slice(1);
  const tag = createHash("sha256").update(dbName).digest("hex").slice(0, 8);
  const other = `mod_${createHash("sha256").update(`${dbName}-other`).digest("hex").slice(0, 8)}_r_my-mod`;
  const roles = [`mod_${tag}_m_my-mod`, `mod_${tag}_r_my-mod`];
  try {
    await db.owner.tx(async (tx) => {
      await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
      for (const r of [...roles, other]) await tx.query(`create role "${r}" login password 'x'`);
      await tx.query(`create schema "mod_my-mod" authorization "${roles[0]}"`);
      await tx.query(`create table "mod_my-mod".notes (id int primary key)`);
      await tx.query(`insert into "mod_my-mod".notes values (1), (2)`);
      await tx.query(`grant usage on schema "mod_my-mod" to "${roles[1]}"`);
      await tx.query("insert into core.module_schemas (workspace_id, module, schema) values ($1, 'my-mod', 'mod_my-mod')", [ws]);
      // The file runs again as an install that had not applied it yet.
      await tx.query("alter table core.modules add column later jsonb not null default '{}'");
      await tx.query(readFileSync(new URL("202612091348_module_sql_names.sql", migrationsDir), "utf8"));
    });
    const q = async (sql: string, args: unknown[] = []) => (await db.owner.pool.query(sql, args)).rows;
    expect(await q("select count(*)::int as n from mod_my_mod.notes")).toEqual([{ n: 2 }]);
    expect(await q("select schema from core.module_schemas where workspace_id = $1", [ws])).toEqual([{ schema: "mod_my_mod" }]);
    expect((await q("select rolname from pg_roles where rolname like '%my%mod' order by 1")).map((r) => r.rolname).sort()).toEqual([`mod_${tag}_m_my_mod`, `mod_${tag}_r_my_mod`, other].sort());
    expect(await q("select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'mod_my_mod'")).toEqual([{ owner: `mod_${tag}_m_my_mod` }]);
    expect(await q(`select has_schema_privilege($1, 'mod_my_mod', 'usage') as ok`, [`mod_${tag}_r_my_mod`])).toEqual([{ ok: true }]);
  } finally {
    await db.drop();
    // Roles are the cluster's: the database's drop leaves them.
    const admin = new pg.Client({ connectionString: process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres" });
    await admin.connect();
    for (const r of [`mod_${tag}_m_my_mod`, `mod_${tag}_r_my_mod`, ...roles, other]) await admin.query(`drop role if exists "${r}"`);
    await admin.end();
  }
});
