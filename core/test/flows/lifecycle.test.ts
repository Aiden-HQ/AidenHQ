import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttp } from "../../src/http/index.ts";
import { createLifecycle, migrationsDir, moduleMigrations, mountLifecycle, packagedSchema, probeReady, recordOpen } from "../../src/lifecycle/index.ts";
import { withDb } from "../harness.ts";
import { aidenhq } from "../restart/cli.ts";
import { until } from "../until.ts";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});
const db = async () => {
  const d = await withDb();
  stops.push(() => d.drop());
  return d;
};

test("whenOpen resolves on the NOTIFY, not the backstop", async () => {
  const d = await db();
  // A backstop far beyond the test: only the LISTEN can open it in time.
  const lc = createLifecycle(d.store, "r1", { backstopMs: 60_000 });
  stops.push(() => lc.close());
  const opened = lc.whenOpen();
  expect(lc.isOpen()).toBe(false);
  await Bun.sleep(300);
  await recordOpen(d.owner, "r1");
  await Promise.race([opened, Bun.sleep(5_000).then(() => Promise.reject(new Error("never opened")))]);
  expect(lc.isOpen()).toBe(true);
});

test("another release's row never opens this one; a row already there opens at once", async () => {
  const d = await db();
  await recordOpen(d.owner, "other");
  const lc = createLifecycle(d.store, "mine", { backstopMs: 50 });
  stops.push(() => lc.close());
  void lc.whenOpen();
  await Bun.sleep(400);
  expect(lc.isOpen()).toBe(false);
  await recordOpen(d.owner, "mine");
  await recordOpen(d.owner, "mine");
  await until("open", async () => lc.isOpen() || undefined, 2_000);
  expect((await d.owner.pool.query("select release from core_meta.reopened order by release")).rows).toEqual([{ release: "mine" }, { release: "other" }]);
  const again = createLifecycle(d.store, "mine");
  stops.push(() => again.close());
  await again.whenOpen();
  expect(again.isOpen()).toBe(true);
});

test("the app role reads the reopen record and never writes it", async () => {
  const d = await db();
  await expect(d.store.pool.query("insert into core_meta.reopened (release) values ('x')")).rejects.toThrow("permission denied");
  expect((await d.store.pool.query("select 1 from core_meta.reopened")).rowCount).toBe(0);
});

test("/ready is held, then held prepared, then ready", async () => {
  const d = await db();
  const lc = createLifecycle(d.store, "r1", { backstopMs: 50 });
  stops.push(() => lc.close());
  let held = true;
  const http = startHttp({ port: 0, held: () => held });
  stops.push(() => http.stop());
  mountLifecycle(http, lc, { install: "install-1" });
  http.route("POST", "/webhook", () => Response.json({ ok: true }));
  const status = async (path: string, method = "GET") => {
    const r = await fetch(`${http.url}${path}`, { method });
    return [r.status, await r.text()] as const;
  };
  expect(await status("/ready")).toEqual([503, "aidenhq-held"]);
  expect(await probeReady(http.url, "prepared")).toBe(false);
  lc.markPrepared();
  expect(await status("/ready")).toEqual([503, "aidenhq-held prepared"]);
  expect(await probeReady(http.url, "prepared")).toBe(true);
  expect(await probeReady(http.url, "ready")).toBe(false);
  expect(await status("/live")).toEqual([200, "ok"]);
  // Every other door answers 503 while held, whatever it would have said.
  expect(await status("/webhook", "POST")).toEqual([503, "aidenhq-held"]);
  expect(await status("/nope")).toEqual([503, "aidenhq-held"]);
  await recordOpen(d.owner, "r1");
  void lc.whenOpen();
  await until("open", async () => lc.isOpen() || undefined, 2_000);
  held = false;
  expect(await status("/ready")).toEqual([200, "aidenhq-ready r1 install-1"]);
  expect(await probeReady(http.url, "ready")).toBe(true);
  expect(await status("/webhook", "POST")).toEqual([200, '{"ok":true}']);
});

test("the packaged schema is the migration count, with no database", async () => {
  const dir = new URL("../../migrations/", import.meta.url);
  const count = readdirSync(dir).filter((f) => f.endsWith(".sql")).length;
  expect(packagedSchema(dir)).toBe(count);
  const r = await aidenhq(["schema", "--packaged"], {});
  expect([r.code, r.out.trim()]).toEqual([0, String(count)]);
  const extra = new URL("../restart/migrations-extra/", import.meta.url);
  const merged = migrationsDir({ AIDENHQ_MIGRATIONS_EXTRA: extra.pathname });
  expect(packagedSchema(merged)).toBe(count + 1);
  expect(readdirSync(merged).length).toBe(readdirSync(dir).filter((f) => f.endsWith(".sql")).length + 1);
  expect(readFileSync(new URL("0100_upgrade_probe.sql", merged), "utf8")).toContain("upgrade_probe");
});

test("a module's migrations flag is part of the migration fingerprint", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-modules-"));
  try {
    mkdirSync(join(dir, "m", "migrations"), { recursive: true });
    writeFileSync(join(dir, "m", "migrations", "001_x.sql"), "select 1;\n");
    writeFileSync(join(dir, "m", "manifest.yaml"), "migrations: false\n");
    const off = moduleMigrations(dir);
    writeFileSync(join(dir, "m", "manifest.yaml"), "migrations: true\n");
    const on = moduleMigrations(dir);
    expect(on).not.toBe(off);
    writeFileSync(join(dir, "m", "migrations", "001_x.sql"), "select 2;\n");
    expect(moduleMigrations(dir)).not.toBe(on);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a kernel without AIDENHQ_RELEASE refuses to start", async () => {
  const r = await aidenhq(["kernel"], { DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:54318/postgres", AIDENHQ_RELEASE: "" });
  expect(r.code).not.toBe(0);
  expect(r.out).toContain("AIDENHQ_RELEASE");
});
