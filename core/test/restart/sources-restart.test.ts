import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { dropModuleRoles, withDb } from "../harness.ts";
import { until } from "../until.ts";
import { hold } from "./latch.ts";

const workerFile = new URL("./sources-worker.ts", import.meta.url).pathname;
const BASE = Date.parse("2026-12-03T10:00:00Z");
const ALL = Array.from({ length: 40 }, (_, i) => `m${String(i).padStart(2, "0")}`);

// A database for one run of the worker, and the handles to start, stop and inspect it.
async function rig() {
  const db = await withDb();
  const ws = WorkspaceId.parse(randomUUID());
  await db.owner.tx(async (tx) => {
    await tx.query(`create table public.test_counts (name text primary key, n int not null);
      create table public.test_markers (name text not null, at timestamptz not null default now());
      grant all on public.test_counts, public.test_markers to aidenhq_app`);
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'test', 'official', 'd', 'loaded')", [ws]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'test', '{}', 'connected')", [ws]);
  });
  const q = async (sql: string, p: unknown[] = []) => (await db.owner.pool.query(sql, p)).rows;
  const latches = new pg.Client({ connectionString: db.url });
  await latches.connect();
  const procs = new Set<ReturnType<typeof Bun.spawn>>();
  return {
    q,
    hold: (name: string) => hold(latches, name),
    async start() {
      const p = Bun.spawn(["bun", workerFile], { env: { ...process.env, DATABASE_URL: db.url, WS: ws, BASE: String(BASE) }, stdout: "inherit", stderr: "inherit" });
      procs.add(p);
      await until("the worker to start", async () => (await q("select 1 from public.test_markers where name = $1", [`ready:${p.pid}`])).length > 0, 30_000);
      return p;
    },
    async kill(p: ReturnType<typeof Bun.spawn>) {
      p.kill(9);
      await p.exited;
      procs.delete(p);
    },
    // Every message's event (by the message id that ends its key's id part, with how many times it was appended) and every stored row, once the walk is done.
    async result() {
      await until("all forty are read", async () => (await q("select count(distinct ts) as n from src_test.message"))[0]?.n === "40" && (await q("select live_run from core.source_scopes"))[0]?.live_run === null, 60_000);
      const events = await q("select source_id, count(*) as n from events.log where source = 'test' group by 1 order by 1");
      const rows = await q("select ts, baseline from src_test.message order by ts");
      return { events: events.map((e) => [decodeURIComponent(String(e.source_id).split("/")[1] ?? "").split("/").at(-1), Number(e.n)]), rows: rows.map((r) => [String(r.ts), r.baseline]) };
    },
    async close() {
      for (const p of procs) await this.kill(p);
      await latches.end();
      await db.drop();
      await dropModuleRoles(db.url);
    },
  };
}

// This database's waiter on the checkpoint latch, and no other backend of the shared server.
const WAITER = "locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database()) and objid = (hashtext('latch:checkpoint')::bigint & 4294967295)::text::oid";

const uninterrupted = { events: ALL.map((id) => [id, 1]), rows: ALL.map((id) => [id, false]) };

test("restart mid-page", async () => {
  const r = await rig();
  try {
    // Killed before a page commits: the third fetch never returns.
    const third = await r.hold("fetch:3");
    const w1 = await r.start();
    await until("the third fetch is in flight", async () => (await r.q("select 1 from public.test_markers where name = 'in:fetch:3'")).length > 0, 30_000);
    await r.kill(w1);
    await third();

    // Killed after a page commits and before its step is checkpointed: the engine's checkpoint write for a page step
    // waits on a lock the test holds, after the page transaction committed.
    await r.q(`create function public.hold_checkpoint() returns trigger language plpgsql as $$
      begin if new.checkpoint_name like 'page:%' then perform pg_advisory_lock(hashtext('latch:checkpoint')); perform pg_advisory_unlock(hashtext('latch:checkpoint')); end if; return new; end $$;
      create trigger hold_checkpoint before insert or update on absurd.c_runs for each row execute function public.hold_checkpoint()`);
    const checkpoint = await r.hold("checkpoint");
    const before = Number((await r.q("select count(*) as n from src_test.message"))[0]?.n);
    const w2 = await r.start();
    await until("a page committed and its checkpoint waits", async () => (await r.q(`select 1 from pg_locks where ${WAITER}`)).length > 0, 30_000);
    expect(Number((await r.q("select count(*) as n from src_test.message"))[0]?.n)).toBeGreaterThan(before);
    await r.kill(w2);
    // The killed worker's backend still waits on the lock: it ends with its process, its checkpoint unwritten.
    await r.q(`select pg_terminate_backend(pid) from pg_locks where ${WAITER}`);
    await r.q("drop trigger hold_checkpoint on absurd.c_runs; drop function public.hold_checkpoint()");
    await checkpoint();

    await r.start();
    expect(await r.result()).toEqual(uninterrupted);
  } finally {
    await r.close();
  }
}, 120_000);
