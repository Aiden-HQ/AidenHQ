import { afterEach, expect } from "bun:test";
import pg from "pg";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dbNameOf, withDb } from "../harness.ts";
import { compose, devPgTest } from "./dev-pg.ts";

// ops/retire-cutover-data.sh against the dev Postgres: the checks that refuse, the archive that must decode, and the drop and delete.
const script = fileURLToPath(new URL("../../../ops/retire-cutover-data.sh", import.meta.url));
const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function world(o: { verified?: boolean } = {}) {
  const d = await withDb();
  cleanups.push(() => d.drop());
  const dir = mkdtempSync(join(tmpdir(), "retire-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = join(dir, "home", "data");
  mkdirSync(join(legacy, "dumps"), { recursive: true });
  writeFileSync(join(legacy, "state.db"), "legacy state");
  writeFileSync(join(legacy, "dumps", "paperclip-2026-11-30.dump"), "paperclip dump");
  const ws = "11111111-1111-4111-8111-111111111111";
  const q = (sql: string, p: unknown[] = []) => d.owner.pool.query(sql, p);
  await q("insert into core.workspaces (id) values ($1)", [ws]);
  await q("insert into cutover.runs (workspace_id, stage, ended_at) values ($1, 'tail', now())", [ws]);
  await q("insert into cutover.seqmap (workspace_id, legacy_seq, position) values ($1, 1, 1)", [ws]);
  await q("create schema cutover_pc; create table cutover_pc.agents (id int primary key); create table cutover_pc.heartbeat_runs (id int references cutover_pc.agents (id)); insert into cutover_pc.agents values (1); insert into cutover_pc.heartbeat_runs values (1)");
  await q("insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, at) values ($1, 'import:cutover-gate', 'core', 'cutover-gate', 'imported', now() - interval '8 days')", [ws]);
  if (o.verified !== false) {
    await q("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'verify', 'runs', 'ok: fine', 'tail'), ($1, 'repair', 'owner_profile', 'merged', 'tail')", [ws]);
  }
  const dumps = join(dir, "dumps");
  // Resolves when the script has taken its baseline and starts watching.
  let ready: () => void = () => {};
  let started: Promise<void> = Promise.resolve();
  const run = (args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      started = new Promise<void>((r) => (ready = r));
      const p = spawn("bash", [script, "--window", "1", "--legacy-data", legacy, ...args], { env: { ...process.env, DUMPS: dumps, PG_DB: dbNameOf(d.url), PG_EXEC: [...compose, "exec", "-T", "postgres"].join(" ") } });
      let out = "";
      let err = "";
      p.stdout.on("data", (b: Buffer) => {
        out += b;
        if (out.includes("watching")) ready();
      });
      p.stderr.on("data", (b: Buffer) => (err += b));
      p.on("close", (code) => resolve({ code: code ?? 1, out, err }));
    });
  const exists = async (rel: string) => Boolean((await q("select to_regclass($1) as r", [rel])).rows[0]?.r);
  return { d, q, run, started: () => started, legacy, dumps, exists };
}

devPgTest("without a passing recorded verification it refuses and changes nothing", async () => {
  const w = await world({ verified: false });
  const r = await w.run(["--run"]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("no recorded cutover verification");
  expect(await w.exists("cutover.runs")).toBe(true);
  expect(existsSync(w.legacy)).toBe(true);
}, 60_000);

devPgTest("a dry run checks and prints the plan, and drops nothing", async () => {
  const w = await world();
  const r = await w.run([]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toContain("dry run");
  expect(await w.exists("cutover.runs")).toBe(true);
  expect(await w.exists("cutover_pc.heartbeat_runs")).toBe(true);
  expect(existsSync(w.legacy)).toBe(true);
}, 60_000);

devPgTest("a table read during the window refuses", async () => {
  const w = await world();
  const reading = w.run(["--window", "5"]);
  await w.started();
  // A session that ends flushes its counts at once; a pooled idle one does so seconds later.
  const reader = new pg.Client({ connectionString: w.d.url });
  await reader.connect();
  await reader.query("select count(*) from cutover.runs");
  await reader.end();
  const r = await reading;
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("were read during the window");
  expect(await w.exists("cutover.runs")).toBe(true);
}, 60_000);

devPgTest("--run archives, drops the import's tables and replaces the legacy data with a tarball, keeping the Paperclip dump", async () => {
  const w = await world();
  const r = await w.run(["--run"]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(await w.exists("cutover.runs")).toBe(false);
  expect(await w.exists("cutover.seqmap")).toBe(false);
  expect(await w.exists("cutover_pc.heartbeat_runs")).toBe(false);
  // What the core still reads stays.
  expect(await w.exists("cutover.obligations")).toBe(true);
  expect(await w.exists("cutover.report")).toBe(true);
  expect(existsSync(w.legacy)).toBe(false);
  const files = readdirSync(w.dumps);
  expect(files.some((f) => /^cutover-import-.*\.dump$/.test(f))).toBe(true);
  expect(files.some((f) => /^legacy-data-.*\.tar\.gz$/.test(f))).toBe(true);
  const keep = files.find((f) => f.startsWith("legacy-keep-")) ?? "";
  expect(existsSync(join(w.dumps, keep, "dumps", "paperclip-2026-11-30.dump"))).toBe(true);
  // The snapshot is in the archive, restorable: its rows come back.
  const archive = files.find((f) => f.startsWith("cutover-import-")) ?? "";
  const listing = spawnSync("docker", [...compose.slice(1), "exec", "-T", "postgres", "pg_restore", "--data-only", "--file=-"], { input: readFileSync(join(w.dumps, archive)), encoding: "utf8" });
  expect(listing.stdout).toContain("COPY cutover_pc.heartbeat_runs");
}, 120_000);
