import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, generationIn, type Exec } from "../../src/updater/index.ts";
import { compose, pgTest } from "../gates.ts";
import { until } from "../until.ts";
import { db, dumps, gens, hostFor, psql, published, rows, useDumpDatabase } from "./dump-db.ts";

// Real Postgres 18 from core/compose.dev.yaml (CI job core-pg), as dump-db.ts: the updater's dump and restore run inside the container.
useDumpDatabase();

pgTest("a dump is a generation the pointer names only once it is whole; a dump cut short never replaces the good one", async () => {
  const good = hostFor();
  await good.dump();
  const first = await published();
  // A folder of per-table files, read back in parallel.
  expect(statSync(first.dump).isDirectory()).toBe(true);
  expect(readdirSync(first.dump)).toContain("toc.dat");
  expect(gens()).toEqual([first.name]);
  await psql("insert into public.probe values (3)");

  // The tool container killed once pg_dump has written its files (it is held there, then removed): the exit says so, its
  // generation is gone and the pointer still names the good one.
  const killed: Exec = async (argv, o) => {
    const at = argv.findIndex((a) => a.startsWith("pg_dump -Fd"));
    if (argv[0] !== "docker" || at < 0) return exec(argv, o);
    const name = argv[argv.indexOf("--name") + 1] ?? "";
    const held = argv.with(at, `${argv[at]} && touch /gen/held && sleep 600`);
    const p = exec(held, o);
    await until("pg_dump to write its files", async () => gens().some((g) => g !== first.name && existsSync(join(dumps, g, "held"))), 60_000);
    expect((await exec(["docker", "rm", "-f", name])).code).toBe(0);
    return p;
  };
  await expect(hostFor(killed).dump()).rejects.toThrow("pg_dump failed");
  expect(gens()).toEqual([first.name]);
  expect((await published()).sha256).toBe(first.sha256);

  // An updater killed outright mid-dump leaves its generation behind, unnamed: readers never see it, and the next dump removes it.
  mkdirSync(join(dumps, "gen-20261212T000000Z-deadbeef", "db"), { recursive: true });
  writeFileSync(join(dumps, "gen-20261212T000000Z-deadbeef", "db", "toc.dat"), "half a dump");
  expect(generationIn(dumps)?.name).toBe(first.name);
  await good.restoreDump();
  expect(await rows()).toBe("1,2");
  await psql("insert into public.probe values (3)");
  await good.dump();
  const second = await published();
  expect(second.name).not.toBe(first.name);
  expect(second.sha256).not.toBe(first.sha256);
  // The replaced generation and the one cut short are gone: only what a restore uses is kept.
  expect(gens()).toEqual([second.name]);
}, 120_000);

pgTest("a fresh install's empty database dumps and restores: its table of contents lists no entry to decode", async () => {
  // A fresh install dumps before its first migration, when the database holds nothing `pg_restore -l` lists.
  await psql(`drop database ${db} with (force)`, "postgres");
  await psql(`create database ${db}`, "postgres");
  const host = hostFor();
  await host.dump();
  await published();
  // A table made after the dump: the restore brings back the empty database without it.
  await psql("create table public.probe (id int primary key)");
  await host.restoreDump();
  expect(await psql("select count(*) from pg_class where relnamespace = 'public'::regnamespace")).toBe("0");
}, 60_000);

pgTest("a pointer to a missing generation fails loudly, never falling back", async () => {
  await hostFor().dump();
  const g = await published();
  rmSync(join(dumps, g.name), { recursive: true });
  expect(() => generationIn(dumps)).toThrow("has no dump");
  await expect(hostFor().restoreDump()).rejects.toThrow("has no dump");
  expect(await rows()).toBe("1,2");
}, 60_000);

pgTest("a dump whose files changed after its record is refused before the database is dropped", async () => {
  const host = hostFor();
  await host.dump();
  const g = await published();
  await psql("insert into public.probe values (3)");
  const data = readdirSync(g.dump).find((f) => f.endsWith(".dat.zst")) ?? "";
  writeFileSync(join(g.dump, data), "tampered");
  await expect(host.restoreDump()).rejects.toThrow("not the one its release record was written for");
  expect(await rows()).toBe("1,2,3");
}, 60_000);
