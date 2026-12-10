import { afterEach, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

async function world(o: { verified?: boolean; gateDaysAgo?: number; settledDaysAgo?: number; unarchived?: string[] } = {}) {
  const d = await withDb();
  cleanups.push(() => d.drop());
  const dir = mkdtempSync(join(tmpdir(), "retire-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const attempt = "attempt-1";
  const updater = join(dir, "updater");
  mkdirSync(updater, { recursive: true });
  const settledAt = new Date(Date.now() - (o.settledDaysAgo ?? 8) * 24 * 60 * 60_000).toISOString();
  writeFileSync(join(updater, "cutover.json"), JSON.stringify({ attempt, phase: "good", settled: true, at: settledAt }, null, 2));
  const alerts = (o.unarchived ?? []).map((module) => ({ id: `cutover:${attempt}:archive:${module}`, text: `Local module ${module} stays off`, at: settledAt }));
  writeFileSync(join(updater, "alerts.json"), JSON.stringify(alerts, null, 2));
  // The host's own lsof is not a test input: a stub that finds nothing (exit 1) stands in, and a test can replace it.
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "lsof"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "lsof"), 0o755);
  const legacy = join(dir, "home", "data");
  mkdirSync(join(legacy, "dumps"), { recursive: true });
  writeFileSync(join(legacy, "state.db"), "legacy state");
  writeFileSync(join(legacy, "dumps", "paperclip-2026-11-30.dump"), "paperclip dump");
  const ws = "11111111-1111-4111-8111-111111111111";
  const owner = "22222222-2222-4222-8222-222222222222";
  const gate = "33333333-3333-4333-8333-333333333333";
  const q = (sql: string, p: unknown[] = []) => d.owner.pool.query(sql, p);
  await q("insert into core.workspaces (id) values ($1)", [ws]);
  await q("insert into core.users (workspace_id, id, email, name, role) values ($1, $2, 'owner@example.test', 'Owner', 'owner')", [ws, owner]);
  await q("insert into core.tasks (workspace_id, id, number, title, status, assignee_user_id, created_by, created_authority) values ($1, $2, 1, 'the cutover gate', 'done', $3, '{}'::jsonb, 'owner')", [ws, gate, owner]);
  await q("insert into cutover.runs (workspace_id, stage, ended_at) values ($1, 'tail', now())", [ws]);
  await q("insert into cutover.seqmap (workspace_id, legacy_seq, position) values ($1, 1, 1)", [ws]);
  // The snapshot's own setup reads its tables (the foreign key's lookup counts as an index scan on agents). A pooled session reports
  // those counts only after it has idled a moment, which can land inside the script's watch window, so a session that ends does it.
  const setup = new pg.Client({ connectionString: d.url });
  await setup.connect();
  await setup.query("create schema cutover_pc; create table cutover_pc.agents (id int primary key); create table cutover_pc.heartbeat_runs (id int references cutover_pc.agents (id)); insert into cutover_pc.agents values (1); insert into cutover_pc.heartbeat_runs values (1)");
  await setup.end();
  await q("insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, task_id, at) values ($1, 'import:cutover-gate', 'core', 'cutover-gate', 'imported', $2, now() - make_interval(days => $3))", [ws, gate, o.gateDaysAgo ?? 8]);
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
      const p = spawn("bash", [script, "--window", "1", "--legacy-data", legacy, "--updater-dir", updater, ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, DUMPS: dumps, PG_DB: dbNameOf(d.url), PG_EXEC: [...compose, "exec", "-T", "postgres"].join(" ") } });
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
  return { d, q, run, started: () => started, legacy, dumps, updater, bin, exists };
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
  await reader.query("select count(*) from cutover_pc.agents");
  await reader.end();
  const r = await reading;
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("were read during the window");
  expect(await w.exists("cutover_pc.heartbeat_runs")).toBe(true);
}, 60_000);

devPgTest("the rollback window runs from the settled cutover, not the gate's creation", async () => {
  const w = await world({ gateDaysAgo: 8, settledDaysAgo: 1 });
  const r = await w.run(["--run"]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("7-day rollback window is not over");
  expect(await w.exists("cutover.runs")).toBe(true);
  expect(existsSync(w.legacy)).toBe(true);
}, 60_000);

devPgTest("--no-legacy-data still refuses inside the 7-day rollback window", async () => {
  const w = await world({ settledDaysAgo: 1 });
  const r = await w.run(["--run", "--no-legacy-data"]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("7-day rollback window is not over");
  expect(await w.exists("cutover_pc.heartbeat_runs")).toBe(true);
  expect(await w.exists("cutover.seqmap")).toBe(true);
  expect(existsSync(w.legacy)).toBe(true);
}, 60_000);

devPgTest("a local module whose archive failed keeps the legacy data", async () => {
  const w = await world({ unarchived: ["crm"] });
  const r = await w.run(["--run"]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("local module(s) crm was never archived");
  expect(await w.exists("cutover.runs")).toBe(true);
  expect(existsSync(w.legacy)).toBe(true);
}, 60_000);

devPgTest("an open-file check that fails refuses instead of reading as unused", async () => {
  const w = await world();
  writeFileSync(join(w.bin, "lsof"), "#!/bin/sh\nexit 2\n");
  const r = await w.run(["--run"]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("the open-file check failed");
  expect(existsSync(w.legacy)).toBe(true);
}, 60_000);

devPgTest("a container that exits between the listing and its inspect mounts nothing and is skipped", async () => {
  const w = await world();
  // The first listing names a container that is gone by the inspect; the recheck no longer lists it. Everything else is real docker.
  const real = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
  const seen = join(w.bin, "listed");
  writeFileSync(
    join(w.bin, "docker"),
    `#!/bin/sh\nif [ "$1" = ps ] && [ "$2" = -aq ]; then if [ -e ${seen} ]; then exit 0; fi; touch ${seen}; echo deadc0ffee00; exit 0; fi\nif [ "$1" = inspect ] && [ "$4" = deadc0ffee00 ]; then echo "Error: No such object: deadc0ffee00" >&2; exit 1; fi\nexec ${real} "$@"\n`,
  );
  chmodSync(join(w.bin, "docker"), 0o755);
  const r = await w.run(["--run"]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(existsSync(w.legacy)).toBe(false);
}, 120_000);

devPgTest("--run archives, drops the snapshot and replaces the legacy data with a tarball, keeping the Paperclip dump", async () => {
  const w = await world();
  const r = await w.run(["--run"]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(await w.exists("cutover_pc.heartbeat_runs")).toBe(false);
  // What the core still reads stays: verify (`counts`, `runs`, `offsets`) and `aidenhq import --report`.
  expect(await w.exists("cutover.runs")).toBe(true);
  expect(await w.exists("cutover.seqmap")).toBe(true);
  expect(await w.exists("cutover.obligations")).toBe(true);
  expect(await w.exists("cutover.report")).toBe(true);
  expect(existsSync(w.legacy)).toBe(false);
  const files = readdirSync(w.dumps);
  expect(files.some((f) => /^cutover-pc-.*\.dump$/.test(f))).toBe(true);
  expect(files.some((f) => /^cutover-records-.*\.dump$/.test(f))).toBe(true);
  expect(files.some((f) => /^legacy-data-.*\.tar\.gz$/.test(f))).toBe(true);
  const keep = files.find((f) => f.startsWith("legacy-keep-")) ?? "";
  expect(existsSync(join(w.dumps, keep, "dumps", "paperclip-2026-11-30.dump"))).toBe(true);
  // Both archives hold their data.
  const records = files.find((f) => f.startsWith("cutover-records-")) ?? "";
  const listing = spawnSync("docker", [...compose.slice(1), "exec", "-T", "postgres", "pg_restore", "--data-only", "--file=-"], { input: readFileSync(join(w.dumps, records)), encoding: "utf8" });
  expect(listing.stdout).toContain("COPY cutover.runs");
}, 120_000);

devPgTest("the snapshot archive restores with its schema into an empty database", async () => {
  const w = await world();
  const r = await w.run(["--run"]);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  const snapshot = readdirSync(w.dumps).find((f) => /^cutover-pc-.*\.dump$/.test(f)) ?? "";
  const scratch = `retire_restore_${randomBytes(6).toString("hex")}`;
  await w.q(`create database ${scratch}`);
  cleanups.push(() => w.q(`drop database if exists ${scratch} with (force)`));
  const restored = spawnSync("docker", [...compose.slice(1), "exec", "-T", "postgres", "pg_restore", "-U", "postgres", "--dbname", scratch, "--no-owner"], { input: readFileSync(join(w.dumps, snapshot)) });
  expect(restored.stderr.toString()).toBe("");
  expect(restored.status).toBe(0);
  const url = new URL(w.d.url);
  url.pathname = `/${scratch}`;
  const c = new pg.Client({ connectionString: url.toString() });
  await c.connect();
  try {
    const agents = await c.query("select count(*)::int as n from cutover_pc.agents");
    const runs = await c.query("select count(*)::int as n from cutover_pc.heartbeat_runs");
    expect(agents.rows[0].n).toBe(1);
    expect(runs.rows[0].n).toBe(1);
  } finally {
    await c.end();
  }
}, 120_000);
