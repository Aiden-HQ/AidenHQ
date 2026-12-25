import { expect, test } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../src/updater/index.ts";
import { compose, pgTest } from "../gates.ts";
import { db, dumps, extra, gens, hostFor, migrateWith, psql, published, rows, sha256File, useDumpDatabase } from "./dump-db.ts";

// Real Postgres 18 from core/compose.dev.yaml (CI job core-pg), as dump-db.ts: the updater's dump and restore run inside the container.
useDumpDatabase();

pgTest("restore undoes a migration", async () => {
  const host = hostFor();
  const before = await host.installedSchema();
  expect(before).toBe(Number(await psql("select count(*) from core_meta.migrations")));
  await host.dump();
  expect(await migrateWith({ AIDENHQ_MIGRATIONS_EXTRA: extra })).toEqual(["0100_upgrade_probe.sql"]);
  expect(await host.installedSchema()).toBe(before + 1);
  await psql("delete from public.probe where id = 2");

  await host.restoreDump();
  expect(await host.installedSchema()).toBe(before);
  expect(await psql("select to_regclass('public.upgrade_probe') is null")).toBe("t");
  expect(await psql("select string_agg(id::text, ',' order by id) from public.probe")).toBe("1,2");
  // The migration applies cleanly again on the restored database.
  expect(await migrateWith({ AIDENHQ_MIGRATIONS_EXTRA: extra })).toEqual(["0100_upgrade_probe.sql"]);
  expect(await host.dbBytes()).toBeGreaterThan(0);
}, 90_000);

pgTest("an older retained generation restores its own database and roles; a bad name is refused; the default restores the current one", async () => {
  const host = hostFor();
  await host.dump();
  const older = (await published()).name;
  await psql("insert into public.probe values (3)");
  await host.dump();
  const newer = (await published()).name;
  expect(gens()).toEqual([older, newer].sort());
  await psql("delete from public.probe");
  await expect(host.restoreDump({ generation: "../current" })).rejects.toThrow(/not a dump generation name/);
  await host.restoreDump({ generation: older });
  expect(await rows()).toBe("1,2");
  await host.restoreRoles({ generation: older });
  await host.restoreDump();
  expect(await rows()).toBe("1,2,3");
}, 120_000);

pgTest("a table never migrated reads as schema 0", async () => {
  await psql("drop schema core_meta cascade");
  expect(await hostFor().installedSchema()).toBe(0);
});

pgTest("files of the older layout written after the pointer (an updater from before generations) are the dump a restore uses", async () => {
  const host = hostFor();
  await host.dump();
  await psql("delete from public.probe where id = 2");
  // The older updater's dump of the database as it is now (1 only), its roles and its record, newer than the pointer.
  const file = join(dumps, "pre-upgrade.dump");
  expect((await exec([...compose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-Fc", "-Z", "zstd:1", "-C", db], { stdoutFile: file })).code).toBe(0);
  writeFileSync(join(dumps, "pre-upgrade.roles.sql"), "");
  writeFileSync(join(dumps, "pre-upgrade.dump.release"), `${JSON.stringify({ from: null, sha256: sha256File(file), roles: sha256File(join(dumps, "pre-upgrade.roles.sql")) })}\n`);
  const later = new Date(Date.now() + 60_000);
  for (const f of ["pre-upgrade.dump", "pre-upgrade.roles.sql", "pre-upgrade.dump.release"]) utimesSync(join(dumps, f), later, later);
  await psql("insert into public.probe values (3)");
  await host.restoreDump();
  expect(await rows()).toBe("1");
}, 90_000);

pgTest("a backup is its own folder: an update's dump and migration never touch it, it restores whole, and a failed backup keeps the last good one", async () => {
  const host = hostFor();
  const backup = join(dumps, "backup");
  const before = await host.installedSchema();
  await host.dump(undefined, { into: backup });
  const made = await published(backup);
  // An update with a migration: its own dump, then the migration, then more writes.
  await psql("insert into public.probe values (3)");
  await host.dump();
  expect(await migrateWith({ AIDENHQ_MIGRATIONS_EXTRA: extra })).toEqual(["0100_upgrade_probe.sql"]);
  await psql("insert into public.probe values (4)");
  expect((await published(backup)).name).toBe(made.name);
  // The backup is still whole and paired, and restores the database as it was when it was taken.
  await host.restoreDump({ from: backup });
  expect(await rows()).toBe("1,2");
  expect(await host.installedSchema()).toBe(before);
  // A backup that fails partway (here its extra files) publishes nothing and keeps the last good one.
  await expect(host.dump(undefined, { into: backup, add: async () => { throw new Error("archiving failed"); } })).rejects.toThrow("archiving failed");
  expect(gens(backup)).toEqual([made.name]);
}, 120_000);
