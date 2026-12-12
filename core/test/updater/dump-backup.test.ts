import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adopt, dockerHost, exec, generationIn, Paths, sha256File, type Exec } from "../../src/updater/index.ts";
import { compose, pgTest } from "../gates.ts";
import { db, dumps, hostFor, psql, published, rows, runs, serialised, useDumpDatabase } from "./dump-db.ts";

// Real Postgres 18 from core/compose.dev.yaml (CI job core-pg), as dump-db.ts: the updater's dump and restore run inside the container.
useDumpDatabase();

pgTest("an older single-file (-Fc) dump with its record is still restored, and the next dump replaces it with a generation", async () => {
  // The layout every earlier updater wrote: the dump, its roles and its record side by side.
  const file = join(dumps, "pre-upgrade.dump");
  expect((await exec([...compose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-Fc", "-Z", "zstd:1", "-C", db], { stdoutFile: file })).code).toBe(0);
  writeFileSync(join(dumps, "pre-upgrade.roles.sql"), "");
  writeFileSync(join(dumps, "pre-upgrade.dump.release"), `${JSON.stringify({ from: null, sha256: await sha256File(file), roles: await sha256File(join(dumps, "pre-upgrade.roles.sql")) })}\n`);
  await psql("delete from public.probe where id = 2");
  const host = hostFor();
  await host.restoreDump();
  expect(await rows()).toBe("1,2");
  // An older backup folder restores the same way, and is adopted here as this folder's generation.
  const backup = mkdtempSync(join(tmpdir(), "ahq-old-backup-"));
  for (const f of ["pre-upgrade.dump", "pre-upgrade.roles.sql", "pre-upgrade.dump.release"]) cpSync(join(dumps, f), join(backup, f));
  await psql("delete from public.probe where id = 1");
  await host.restoreDump({ from: backup });
  expect(await rows()).toBe("1,2");
  const into = mkdtempSync(join(tmpdir(), "ahq-adopted-"));
  adopt(into, generationIn(backup) ?? (undefined as never));
  expect((await published(into)).sha256).toBe(await sha256File(file));
  rmSync(backup, { recursive: true });
  rmSync(into, { recursive: true });
  // The first new dump publishes a generation; the older files go with the generation it replaced.
  await host.dump();
  await published();
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(dumps, "pre-upgrade.dump.release"))).toBe(false);
  expect(existsSync(join(dumps, "pre-upgrade.roles.sql"))).toBe(false);
}, 90_000);

pgTest("a backup copied to another folder restores onto a cluster that lost the database and its logins, then is kept as that folder's dump", async () => {
  const login = `mod_t_b_${db.slice(-6)}`;
  await psql(`create role "${login}" login password 'pw'`, "postgres");
  await psql(`grant select on public.probe to "${login}"`);
  try {
    const host = hostFor();
    await host.dump();
    // The backup as the owner carries it off the server: a copy of the dumps folder (the pointer and the generation it names).
    const backup = mkdtempSync(join(tmpdir(), "ahq-backup-"));
    cpSync(dumps, backup, { recursive: true });
    // The new server: no such database, no such login, and a dumps folder of its own with nothing in it.
    await psql(`drop database ${db} with (force)`, "postgres");
    await psql(`drop role "${login}"`, "postgres");
    const fresh = mkdtempSync(join(tmpdir(), "ahq-new-dumps-"));
    const onNew = dockerHost({
      paths: { ...Paths, dumps: fresh },
      exec: serialised(exec),
      compose,
      pg: { db },
      state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
      verifyRoute: async () => ({ ok: true }),
      selfReplace: async () => undefined, packages: async () => undefined, drain: async () => undefined, busy: async () => 0,
    });
    await onNew.restoreDump({ from: backup });
    expect(await rows()).toBe("1,2");
    expect(await psql(`select has_table_privilege('${login}', 'public.probe', 'select')`)).toBe("t");
    // Kept for this server's own rollback: the backup's generation, published here, restores the same database.
    adopt(fresh, generationIn(backup) ?? (undefined as never));
    const kept = await published(fresh);
    expect(kept.sha256).toBe((await published(backup)).sha256);
    await psql("delete from public.probe");
    await onNew.restoreDump();
    expect(await rows()).toBe("1,2");
    rmSync(backup, { recursive: true });
    rmSync(fresh, { recursive: true });
  } finally {
    await psql(`drop owned by "${login}"`).catch(() => undefined);
    await psql(`drop role if exists "${login}"`, "postgres");
  }
}, 120_000);

pgTest("roles of other databases changing mid-dump do not restart it", async () => {
  // Another database's owner and grants live in the cluster-wide pg_shdepend rows: churning them on every pg_dump must not count.
  const made: string[] = [];
  const churn: Exec = async (argv, o) => {
    if (!runs(argv, "pg_dump -Fd")) return exec(argv, o);
    const name = `${db}_o${made.length}`;
    made.push(name);
    await psql(`create role ${name} login`, "postgres");
    await psql(`create database ${name} owner ${name}`, "postgres");
    return exec(argv, o);
  };
  try {
    await hostFor(churn).dump();
    await published();
    expect(made).toHaveLength(1);
  } finally {
    for (const name of made) {
      await psql(`drop database if exists ${name} with (force)`, "postgres");
      await psql(`drop role if exists ${name}`, "postgres");
    }
  }
}, 60_000);
