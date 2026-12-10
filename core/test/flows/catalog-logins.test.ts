import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import pg from "pg";
import { lockCatalog } from "../../src/store/index.ts";
import { world, type World } from "../fixture.ts";

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// A module, app or source login's catalog changes (the database's and `public`'s one tuple each) made by provisioners at once
// all succeed: without the lock a share of them fails with "tuple concurrently updated".
test("concurrent login provisioners in one database all succeed", async () => {
  w = await world();
  const owner = w.db.owner;
  // Named as a module login of this database, so the world's close drops them.
  const tag = createHash("sha256").update(new URL(w.db.url).pathname.slice(1)).digest("hex").slice(0, 8);
  const roles = Array.from({ length: 16 }, (_, i) => `mod_${tag}_r_${i}`);
  const done = await Promise.allSettled(
    roles.map((r) =>
      owner.tx(async (tx) => {
        await lockCatalog(tx);
        await tx.query(`create role ${pg.escapeIdentifier(r)} login noinherit nocreatedb nocreaterole nobypassrls`);
        await tx.query(`do $$ begin execute format('grant connect on database %I to %I', current_database(), ${pg.escapeLiteral(r)}); end $$`);
        await tx.query(`revoke create on schema public from ${pg.escapeIdentifier(r)}`);
        await tx.query(`alter role ${pg.escapeIdentifier(r)} set statement_timeout = '60s'`);
      }),
    ),
  );
  expect(done.filter((d) => d.status === "rejected").map((d) => String((d as PromiseRejectedResult).reason))).toEqual([]);
}, 30_000);

// An app login is a session of its own and may hold any advisory lock, session-level, for as long as it stays open. The
// catalog lock is a `core` table such a login holds no privilege on, so that session cannot take it and provisioners never wait.
test("a login outside core cannot hold the catalog lock", async () => {
  w = await world();
  const tag = createHash("sha256").update(new URL(w.db.url).pathname.slice(1)).digest("hex").slice(0, 8);
  const role = `app_${tag}_probe`;
  await w.db.owner.tx(async (tx) => {
    await tx.query(`create role ${pg.escapeIdentifier(role)} login noinherit nocreatedb nocreaterole nobypassrls password 'probe'`);
    await tx.query(`do $$ begin execute format('grant connect on database %I to %I', current_database(), ${pg.escapeLiteral(role)}); end $$`);
  });
  const url = new URL(w.db.url);
  url.username = role;
  url.password = "probe";
  const probe = new pg.Client({ connectionString: url.toString() });
  await probe.connect();
  try {
    // The old advisory key, held for this session's life: provisioners no longer wait on it.
    await probe.query("select pg_advisory_lock(hashtextextended('core.catalog-logins', 0))");
    await probe.query("begin");
    await expect(probe.query("lock table core.catalog_lock in exclusive mode")).rejects.toThrow(/permission denied/i);
    await probe.query("rollback");

    const roles = Array.from({ length: 16 }, (_, i) => `mod_${tag}_p_${i}`);
    const done = await Promise.allSettled(
      roles.map((r) =>
        w!.db.owner.tx(async (tx) => {
          await lockCatalog(tx);
          await tx.query(`create role ${pg.escapeIdentifier(r)} login noinherit nocreatedb nocreaterole nobypassrls`);
          await tx.query(`do $$ begin execute format('grant connect on database %I to %I', current_database(), ${pg.escapeLiteral(r)}); end $$`);
          await tx.query(`revoke create on schema public from ${pg.escapeIdentifier(r)}`);
        }),
      ),
    );
    expect(done.filter((d) => d.status === "rejected").map((d) => String((d as PromiseRejectedResult).reason))).toEqual([]);
  } finally {
    await probe.end();
  }
}, 30_000);
