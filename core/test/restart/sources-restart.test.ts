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
async function rig(history = false) {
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
      const p = Bun.spawn(["bun", workerFile], { env: { ...process.env, DATABASE_URL: db.url, WS: ws, BASE: String(BASE), ...(history ? { HISTORY: "1" } : {}) }, stdout: "inherit", stderr: "inherit" });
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

// A first connect's history window is Day 0: the walk announces each message once. Its rows are pre-activation history, stored
// first by whichever read met them (the live read's overlap stores them as baseline), so only their presence is pinned.
const walked = { events: ALL.map((id) => [id, 1]), rows: ALL };
const uninterrupted = { events: ALL.map((id) => [id, 1]), rows: ALL.map((id) => [id, false]) };

// A history walk is always an engine run: its page steps are checkpointed, and a kernel killed between a page and its checkpoint
// resumes from the checkpoint. (A first sync's live reads may fall to a direct claim after a crash, so the walk is what is pinned;
// a live poll has no checkpoint: the next test.)
test("restart mid-page", async () => {
  const r = await rig(true);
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
    const got = await r.result();
    expect({ events: got.events, rows: got.rows.map(([ts]) => ts) }).toEqual(walked);
  } finally {
    await r.close();
  }
}, 120_000);

test("restart mid direct live poll", async () => {
  const r = await rig();
  try {
    // Every poll refetches the vendor's overlap window, so once the first sync is live each poll walks all forty in pages.
    // The second fetch of a direct poll waits at its latch, after the first page committed.
    const second = await r.hold("live:2");
    const w1 = await r.start();
    await until("a direct poll's second fetch is in flight", async () => (await r.q("select 1 from public.test_markers where name = 'in:live:2'")).length > 0, 30_000);
    const [claim] = await r.q("select live_run, live_until > now() as held, runs from core.source_scopes");
    expect(String(claim?.live_run)).toMatch(/^direct:/);
    expect(claim?.held).toBe(true);
    await r.kill(w1);
    // The dead kernel's claim stays on the scope until it expires: a poll cannot start meanwhile.
    expect((await r.q("select live_run from core.source_scopes"))[0]?.live_run).toBe(claim?.live_run);
    await second();
    // The claim's real life is two minutes; shorten what is left of it to seconds.
    await r.q("update core.source_scopes set live_until = now() + interval '2 seconds'");

    await r.start();
    await until("the expired claim is released and the scope polls again", async () => {
      const [s] = await r.q("select live_run, runs, state from core.source_scopes");
      return s?.state === "live" && Number(s.runs) > Number(claim?.runs) && s.live_run !== claim?.live_run;
    }, 30_000);
    expect(await r.result()).toEqual(uninterrupted);
  } finally {
    await r.close();
  }
}, 120_000);
