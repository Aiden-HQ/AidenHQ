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
async function rig(history = false, env: Record<string, string> = {}) {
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
    async start(more: Record<string, string> = {}) {
      const p = Bun.spawn(["bun", workerFile], { env: { ...process.env, DATABASE_URL: db.url, WS: ws, BASE: String(BASE), ...(history ? { HISTORY: "1" } : {}), ...env, ...more }, stdout: "inherit", stderr: "inherit" });
      procs.add(p);
      await until("the worker to start", async () => (await q("select 1 from public.test_markers where name = $1", [`ready:${p.pid}`])).length > 0, 30_000);
      return p;
    },
    async kill(p: ReturnType<typeof Bun.spawn>) {
      p.kill(9);
      await p.exited;
      procs.delete(p);
    },
    // Kills the worker holding the scope's claim, and shortens what is left of the claim (two minutes) to seconds: the claim
    // stays on the scope until then, so no pass starts meanwhile.
    async killClaimed(p: ReturnType<typeof Bun.spawn>) {
      const [claim] = await q("select live_run, live_until > now() as held from core.source_scopes");
      expect(claim?.live_run).not.toBeNull();
      expect(claim?.held).toBe(true);
      await this.kill(p);
      expect((await q("select live_run from core.source_scopes"))[0]?.live_run).toBe(claim?.live_run);
      await q("update core.source_scopes set live_until = now() + interval '2 seconds'");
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

// A first connect's history window is Day 0: the walk announces each message once. Its rows are pre-activation history, stored
// first by whichever read met them (the live read's overlap stores them as baseline), so only their presence is pinned.
const walked = { events: ALL.map((id) => [id, 1]), rows: ALL };
const uninterrupted = { events: ALL.map((id) => [id, 1]), rows: ALL.map((id) => [id, false]) };
const marked = (r: Awaited<ReturnType<typeof rig>>, name: string) => until(`${name} is in flight`, async () => (await r.q("select 1 from public.test_markers where name = $1", [`in:${name}`])).length > 0, 30_000);
const asWalked = (got: { events: unknown[]; rows: unknown[][] }) => ({ events: got.events, rows: got.rows.map(([ts]) => ts) });

// Every resume reads committed scope state only: a kernel killed at any point of a pass leaves its claim to expire, and the
// next pass resumes from the cursors and state that committed. Killed during the first `start` (nothing committed yet).
test("restart mid start", async () => {
  const r = await rig(true);
  try {
    const first = await r.hold("start:1");
    const w1 = await r.start();
    await marked(r, "start:1");
    await r.killClaimed(w1);
    await first();
    await r.start();
    expect(asWalked(await r.result())).toEqual(walked);
  } finally {
    await r.close();
  }
}, 120_000);

// Killed while a history page is in flight, with the walk's earlier pages committed.
test("restart mid history page", async () => {
  const r = await rig(true);
  try {
    const second = await r.hold("history:2");
    const w1 = await r.start();
    await marked(r, "history:2");
    expect(Number((await r.q("select count(*) as n from src_test.message"))[0]?.n)).toBeGreaterThan(0);
    await r.killClaimed(w1);
    await second();
    await r.start();
    expect(asWalked(await r.result())).toEqual(walked);
  } finally {
    await r.close();
  }
}, 120_000);

// Killed while the scope waits on authorization (a refused history page committed the wait); the owner's reconnect after the
// restart resumes the walk at its committed page.
test("restart mid authorization wait", async () => {
  const r = await rig(true, { AUTH: "2" });
  try {
    const w1 = await r.start();
    await until("the scope waits on authorization", async () => (await r.q("select 1 from core.source_scopes where auth is not null and live_run is null")).length > 0, 30_000);
    const [held] = await r.q("select history, auth from core.source_scopes");
    expect(held?.auth?.walk).toBe("history");
    expect(held?.history?.page).toBeDefined();
    await r.kill(w1);
    await r.start({ RECONNECT: "1" });
    expect(asWalked(await r.result())).toEqual(walked);
  } finally {
    await r.close();
  }
}, 120_000);

// Killed mid live read, after its first page committed.
test("restart mid live poll", async () => {
  const r = await rig();
  try {
    const second = await r.hold("live:2");
    const w1 = await r.start();
    await marked(r, "live:2");
    const [claim] = await r.q("select runs from core.source_scopes");
    await r.killClaimed(w1);
    await second();
    await r.start();
    await until("the expired claim is released and the scope polls again", async () => {
      const [s] = await r.q("select runs, state from core.source_scopes");
      return s?.state === "live" && Number(s.runs) > Number(claim?.runs);
    }, 30_000);
    expect(await r.result()).toEqual(uninterrupted);
  } finally {
    await r.close();
  }
}, 120_000);
