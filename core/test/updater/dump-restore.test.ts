import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LOCAL_REPOS_FILE, LOCAL_REPOS_FOR, adopt, backupDirOf, generationIn, pairedLocalRepos, readRecord, sha256File, sweep } from "../../src/updater/index.ts";
import { compose, pgTest } from "../gates.ts";
import { db, dumps, extra, gens, hostFor, migrateWith, psql, published, rows, runs, useDumpDatabase } from "./dump-db.ts";
import { h, manifest } from "./world.ts";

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

pgTest("a table never migrated reads as schema 0", async () => {
  await psql("drop schema core_meta cascade");
  expect(await hostFor().installedSchema()).toBe(0);
});

test("files of the older layout written after the pointer (an updater from before generations) are the dump, and the sweep keeps them", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-layouts-"));
  const gen = "gen-20261212T000000Z-00000001";
  mkdirSync(join(dir, gen, "db"), { recursive: true });
  writeFileSync(join(dir, gen, "db", "toc.dat"), "x");
  writeFileSync(join(dir, "current"), `${gen}\n`);
  const at = (f: string, s: number) => utimesSync(join(dir, f), s, s);
  at("current", 1_000);
  // Left over from before the pointer (a dump killed between its pointer and its sweep): the generation is the dump.
  writeFileSync(join(dir, "pre-upgrade.dump"), "old");
  at("pre-upgrade.dump", 900);
  expect(generationIn(dir)?.name).toBe(gen);
  // Written after it by an older updater: those files are the dump, and the sweep drops the stale pointer and generation.
  at("pre-upgrade.dump", 1_100);
  expect(generationIn(dir)?.name).toBeNull();
  sweep(dir);
  expect(readdirSync(dir).sort()).toEqual(["pre-upgrade.dump"]);
  rmSync(dir, { recursive: true });
});

test("an adopted backup records the manifest this server runs it on: a rebuilt dev build's own image ids", () => {
  const backup = mkdtempSync(join(tmpdir(), "ahq-backup-"));
  const gen = "gen-20261212T000000Z-00000002";
  mkdirSync(join(backup, gen, "db"), { recursive: true });
  writeFileSync(join(backup, gen, "db", "toc.dat"), "x");
  writeFileSync(join(backup, gen, "roles.sql"), "");
  const old = manifest({ release: `dev-${h("a", 12)}`, kernel: h("a", 40), base: "core-2026.12.13" });
  writeFileSync(join(backup, gen, "release.json"), JSON.stringify({ from: old, sha256: h("9"), roles: h("8"), key: "k" }));
  writeFileSync(join(backup, "current"), `${gen}\n`);
  const here = { ...old, images: { ...old.images, aidenhq: `ghcr.io/aiden-hq/aidenhq@sha256:${h("7")}` } };
  const into = mkdtempSync(join(tmpdir(), "ahq-adopted-"));
  const g = adopt(into, generationIn(backup) ?? (undefined as never), here);
  expect(readRecord(g)).toEqual({ from: here, sha256: h("9"), roles: h("8"), key: "k" });
  for (const d of [backup, into]) rmSync(d, { recursive: true });
});

pgTest("a backup is its own folder: an update's dump and migration never touch it, it restores whole, and a failed backup keeps the last good one", async () => {
  const host = hostFor();
  const backup = backupDirOf(dumps);
  // The repository archive and its pairing line go into the backup's generation before it is published.
  const withRepos = async (gen: string, sha256: string) => {
    writeFileSync(join(gen, LOCAL_REPOS_FILE), "the repositories");
    writeFileSync(join(gen, LOCAL_REPOS_FOR), `${sha256} ${await sha256File(join(gen, LOCAL_REPOS_FILE))}\n`);
  };
  const before = await host.installedSchema();
  await host.dump(undefined, { into: backup, add: withRepos });
  const made = await published(backup);
  // An update with a migration: its own dump, then the migration, then more writes.
  await psql("insert into public.probe values (3)");
  await host.dump();
  expect(await migrateWith({ AIDENHQ_MIGRATIONS_EXTRA: extra })).toEqual(["0100_upgrade_probe.sql"]);
  await psql("insert into public.probe values (4)");
  expect((await published(backup)).name).toBe(made.name);
  // The backup is still whole and paired, and restores the database as it was when it was taken.
  const g = generationIn(backup) ?? (undefined as never);
  const rec = readRecord(g) ?? (undefined as never);
  expect(await pairedLocalRepos(backup, g, rec)).toBe(join(dirname(g.dump), LOCAL_REPOS_FILE));
  await host.restoreDump({ from: backup });
  expect(await rows()).toBe("1,2");
  expect(await host.installedSchema()).toBe(before);
  // A backup that fails partway (here its archive) publishes nothing and keeps the last good one.
  await expect(host.dump(undefined, { into: backup, add: async () => { throw new Error("archiving failed"); } })).rejects.toThrow("archiving failed");
  expect(gens(backup)).toEqual([made.name]);
  expect(await pairedLocalRepos(backup, g, rec)).not.toBeNull();
  // An archive from another dump is refused.
  writeFileSync(join(dirname(g.dump), LOCAL_REPOS_FOR), `${"0".repeat(64)} x\n`);
  await expect(pairedLocalRepos(backup, g, rec)).rejects.toThrow("was not made with this dump");
}, 120_000);
