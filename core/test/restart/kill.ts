import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { startEngine, type Engine } from "../../src/engine/index.ts";
import { AgentId, TaskId, UserId, WorkspaceId, type Actor } from "../../src/kinds/index.ts";
import type { Store } from "../../src/store/index.ts";
import { askSeams, createTask, taskWaits, type W } from "../../src/work/index.ts";
import { createWrites } from "../../src/writes/index.ts";
import { dropModuleRoles, withDb } from "../harness.ts";
import { until } from "../until.ts";
import { hold } from "./latch.ts";

const worker = new URL("./worker.ts", import.meta.url).pathname;
const vendorFile = new URL("./vendor.ts", import.meta.url).pathname;

// A gate fixture: a migrated database, a fake vendor process, and worker processes the test starts and kills.
export async function gate() {
  const db = await withDb();
  const ws = WorkspaceId.parse(randomUUID());
  await db.owner.tx(async (tx) => {
    await tx.query(`create table public.test_counts (name text primary key, n int not null);
      create table public.test_markers (name text not null, at timestamptz not null default now());
      create table public.vendor_calls (effect_key text, args text, at timestamptz not null default now());
      grant all on public.test_counts, public.test_markers, public.vendor_calls to aidenhq_app`);
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
  });
  const ownerId = UserId.parse((await db.owner.pool.query("insert into core.users (workspace_id, email, name, role) values ($1, 'o@x.test', 'Owner', 'owner') returning id", [ws])).rows[0].id);
  const agent = AgentId.parse((await db.owner.pool.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'gate', 'Gate', 'fake') returning id", [ws])).rows[0].id);
  for (const [tool, access] of [["read", "read"], ["send", "write"], ["drop", "destructive"]]) {
    await db.owner.pool.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 't', $2, $3)", [ws, tool, access]);
    await db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 't', $3)", [ws, agent, tool]);
  }
  const vendor = Bun.spawn(["bun", vendorFile], { env: { ...process.env, DATABASE_URL: db.url }, stdout: "pipe", stderr: "inherit" });
  const first = await vendor.stdout.getReader().read();
  const port = /port (\d+)/.exec(new TextDecoder().decode(first.value))?.[1];
  // A test-side engine that never claims: it only spawns and signals, as the Board and sources will.
  const engine = await startEngine(db.store, () => ({}), { leaseSeconds: 2, retry: { attempts: 20, baseSeconds: 0 }, concurrency: 0 });
  const work = { engine: engine.engine, now: () => new Date(), attests: () => false };
  const writes = createWrites({
    store: db.store,
    engine: engine.engine,
    taskWaits: taskWaits(work),
    executor: { execute: async () => ({ outcome: "failed", error: "the test process never sends" }) },
    review: async () => ({ decision: "escalate", reason: "test" }),
    asks: askSeams,
    authorize: async () => ({ kind: "refused", code: "stale_authority", why: "the test process never acts as an attempt" }),
    signature: () => "",
    decisionExpiry: 3600,
    deliveryExpiry: 2,
    now: () => new Date(),
  });
  const latches = new pg.Client({ connectionString: db.url });
  await latches.connect();
  const procs = new Set<ReturnType<typeof Bun.spawn>>();
  const q = async (sql: string, params: unknown[] = []) => (await db.store.pool.query(sql, params)).rows;
  const tx = <T>(fn: (w: W) => Promise<T>) => db.store.tx((t) => fn({ ...work, tx: t, ws }));
  const owner: Actor = { kind: "user", user: ownerId };
  // A notice worker's module host folders, removed with the gate (a killed worker cleans up nothing).
  const noticeDir = mkdtempSync(join(tmpdir(), "ahq-notices-"));
  const workerEnv = (env: Record<string, string>) => ({ ...process.env, DATABASE_URL: db.url, VENDOR_URL: `http://127.0.0.1:${port}/`, OWNER: ownerId, NOTICE_DIR: noticeDir, ...env });
  return {
    db,
    ws,
    agent,
    ownerId,
    owner,
    engine: engine.engine,
    writes,
    workerFile: worker,
    workerEnv,
    q,
    tx,
    hold: (name: string) => hold(latches, name),
    // Resolves once the worker's core is running, so a test's next step never races its startup.
    async start(env: Record<string, string> = {}) {
      const p = Bun.spawn(["bun", worker], { env: workerEnv(env), stdout: "inherit", stderr: "inherit" });
      procs.add(p);
      const name = env.WORKER ?? "w";
      await until("the worker to start", async () => (await q("select 1 from public.test_markers where name = $1", [`ready:${name}:${p.pid}`])).length > 0, 20_000);
      // The worker commits its bound HTTP port before `ready`, so no test guesses a port another listener can take.
      const [row] = await q("select name from public.test_markers where name like $1 order by at desc limit 1", [`port:${name}:${p.pid}:%`]);
      const reported = row ? Number(row.name.split(":").pop()) : Number.NaN;
      const valid = Number.isInteger(reported) && reported > 0 && reported <= 65_535;
      if (!valid && (env.AIDENHQ_RELEASE || env.SANDBOX_LAUNCHER)) {
        p.kill(9);
        await p.exited;
        procs.delete(p);
        throw new Error(`the worker reported no HTTP port (marker: ${row?.name ?? "missing"})`);
      }
      return Object.assign(p, { port: valid ? reported : 0 });
    },
    async kill(p: ReturnType<typeof Bun.spawn>) {
      p.kill(9);
      await p.exited;
      procs.delete(p);
    },
    async stop(p: ReturnType<typeof Bun.spawn>) {
      p.kill("SIGTERM");
      await p.exited;
      procs.delete(p);
    },
    marker: (name: string, ms = 20_000) => until(`marker ${name}`, async () => (await q("select 1 from public.test_markers where name = $1", [name])).length > 0, ms),
    // A latch taken inside a transaction cannot write a committed marker, so it is seen as a backend waiting on it.
    waitingOn: (name: string, ms = 20_000) =>
      until(`a backend waiting on ${name}`, async () => (await q("select 1 from pg_locks where locktype = 'advisory' and not granted and objid = (hashtext($1)::bigint & 4294967295)", [`latch:${name}`])).length > 0, ms),
    counts: async () => Object.fromEntries((await q("select name, n from public.test_counts")).map((r) => [r.name, r.n])),
    vendorCalls: async () => (await q("select effect_key from public.vendor_calls")).length,
    task: (title: string, by: Actor = owner) => tx((w) => createTask(w, { title, assignee: { agent }, by, authority: "owner" })),
    attempt: async (task: TaskId) => (await q("select * from core.attempts where task_id = $1 order by started_at", [task])),
    async close() {
      for (const p of procs) await this.kill(p);
      vendor.kill(9);
      await vendor.exited;
      await latches.end();
      await engine.close();
      await db.drop();
      await dropModuleRoles(db.url);
      rmSync(noticeDir, { recursive: true, force: true });
    },
  };
}
export type Gate = Awaited<ReturnType<typeof gate>>;
export type { Engine, Store };
