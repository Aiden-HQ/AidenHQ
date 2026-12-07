import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { agentVolume, codeHostFor, launcherClient, localCodeHost, reclaimVolumes } from "../../src/sandbox/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

// Codex-runtime housekeeping on real Postgres with a stub launcher: agent volumes are reclaimed on legacy's schedule, and the
// reconciler reaches a box that has just committed before the rows it was already tracking.

let w: World | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

const DAY = 86_400_000;

// `inUse`: volumes Docker refuses to remove; `latencyMs`: how long a result read takes (a launcher call's cost).
function stubLauncher(o: { latencyMs?: number } = {}) {
  const calls: { at: number; call: string }[] = [];
  const inUse = new Set<string>();
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      calls.push({ at: performance.now(), call: `${req.method} ${u.pathname}${u.search}` });
      if (u.pathname === "/runs") return Response.json([]);
      if (u.pathname.endsWith("/result")) {
        if (o.latencyMs) await Bun.sleep(o.latencyMs);
        return Response.json({ result: null, checkpoint: null });
      }
      const v = /^\/volumes\/(.+)$/.exec(u.pathname);
      if (req.method === "DELETE" && v) return inUse.has(v[1] ?? "") ? Response.json({ error: "in_use" }, { status: 409 }) : Response.json({ removed: v[1] });
      return req.method === "DELETE" || u.pathname.endsWith("/context") ? Response.json({ ok: true }) : new Response("{}", { status: 503 });
    },
  });
  cleanup.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, calls, inUse };
}

async function setup(launcher: ReturnType<typeof stubLauncher>) {
  const dir = mkdtempSync(join(tmpdir(), "hk-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  w = await world({
    sandbox: {
      launcher: { url: launcher.url, key: () => "launcher-key", boxUrl: "http://10.231.10.1:8200" },
      codeHost: codeHostFor({ local: localCodeHost(join(dir, "local")) }),
      dataDir: dir,
      scope: { listed: () => false, agentsOrgs: () => [] },
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => "aidenhq-computer:test",
      backstopMs: 60_000,
    },
  });
  return w;
}

test("an agent volume is reclaimed on legacy's schedule and never while a box uses it", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  // One task per case: its status, when it closed, and its boxes (state, when each ended).
  const mk = async (name: string, c: { status?: "done" | "open"; closed?: number; boxes: { state: string; ended: number; created?: number }[] }) => {
    const task: TaskId = await x.task(a, { title: name });
    await x.settled(task);
    const volume = agentVolume(x.ws, a, task);
    await x.db.owner.tx(async (t) => {
      if (c.status === "done") await t.query("update core.tasks set status = 'done', updated_at = $3 where workspace_id = $1 and id = $2", [x.ws, task, ago(c.closed ?? 0)]);
      for (const [i, b] of c.boxes.entries()) {
        const item = `wi-${name}-${i}`, live = ["launching", "running", "stopping"].includes(b.state);
        await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'open')", [x.ws, item, a, task]);
        await t.query(
          "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen) values ($1, $2, 'session', $3, $4, $5, $6, '{}', $7, $8, $8, $9, 1)",
          [x.ws, `sbx-${name}-${i}`, item, a, task, b.state, live ? null : ago(b.ended), ago(b.created ?? b.ended), volume],
        );
      }
    });
    return volume;
  };
  const closed = await mk("closed", { status: "done", closed: 2, boxes: [{ state: "collected", ended: 2 }] });
  const justClosed = await mk("just-closed", { status: "done", closed: 0.5, boxes: [{ state: "collected", ended: 0.5 }] });
  const idle = await mk("idle", { boxes: [{ state: "collected", ended: 4 }] });
  const recent = await mk("recent", { boxes: [{ state: "collected", ended: 1 }] });
  // A run started after the task closed: the closed rule no longer applies, and the box's end is recent.
  const resumed = await mk("resumed", { status: "done", closed: 2, boxes: [{ state: "collected", ended: 3 }, { state: "collected", ended: 0.2, created: 1 }] });
  const stopping = await mk("stopping", { status: "done", closed: 5, boxes: [{ state: "collected", ended: 5 }, { state: "stopping", ended: 0, created: 4 }] });
  const busy = await mk("busy", { status: "done", closed: 5, boxes: [{ state: "collected", ended: 5 }] });
  launcher.inUse.add(busy);

  await reclaimVolumes(x.core.store, launcherClient({ url: launcher.url, key: () => "k" }), now);
  const removed = launcher.calls.filter((c) => c.call.startsWith("DELETE /volumes/")).map((c) => c.call.replace("DELETE /volumes/", ""));
  expect(removed.sort()).toEqual([closed, idle, busy].sort());
  const volumes = Object.fromEntries((await x.q("select id, volume from core.sandboxes")).map((r) => [r.id, r.volume]));
  expect(volumes["sbx-closed-0"]).toBeNull();
  expect(volumes["sbx-idle-0"]).toBeNull();
  for (const [id, v] of [["sbx-just-closed-0", justClosed], ["sbx-recent-0", recent], ["sbx-resumed-1", resumed], ["sbx-stopping-1", stopping], ["sbx-busy-0", busy]] as const) expect(volumes[id]).toBe(v);
  expect(removed).not.toContain(stopping);
  expect(removed).not.toContain(resumed);
});

// The cost of one pass over many tracked rows, and when the new box is first looked at within it.
test("a box that has just committed is reached before the rows already tracked", async () => {
  const launcher = stubLauncher({ latencyMs: 40 });
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const task: TaskId = await x.task(a, { title: "t" });
  await x.settled(task);
  // Twenty running rows the launcher knows nothing of: each pass reads one result per row (40 ms), in `queued_at` order.
  const old = new Date(Date.now() - 3600_000);
  await x.db.owner.tx(async (t) => {
    for (let i = 0; i < 20; i++) await t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, queued_at, started_at, deadline_at) values ($1, $2, 'build', 'running', '{}', $3, $3, now() + interval '1 hour')", [x.ws, `bld-${String(i).padStart(2, "0")}`, old]);
  });
  const item = "wi-new";
  await x.db.owner.tx((t) => t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'open')", [x.ws, item, a, task]));
  launcher.calls.length = 0;
  const t0 = performance.now();
  await x.db.owner.tx(async (t) => {
    await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec) values ($1, 'sbx-new', 'session', $2, $3, $4, 'launching', '{}')", [x.ws, item, a, task]);
    await t.query("select pg_notify('sandbox', 'sbx-new')");
  });
  const first = await until("the new box is looked at", async () => launcher.calls.find((c) => c.call.startsWith("GET /runs/sbx-new")));
  const pickupMs = Math.round(first.at - t0);
  const before = launcher.calls.filter((c) => c.at < first.at && c.call.startsWith("GET /runs/bld-")).length;
  console.log(`pickup ${pickupMs} ms, ${before} tracked rows read first`);
  expect(before).toBe(0);
  expect(pickupMs).toBeLessThan(400);
});

test("a pass in flight gives way to a box that commits during it", async () => {
  const launcher = stubLauncher({ latencyMs: 40 });
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const task: TaskId = await x.task(a, { title: "t" });
  await x.settled(task);
  const old = new Date(Date.now() - 3600_000);
  await x.db.owner.tx(async (t) => {
    for (let i = 0; i < 20; i++) await t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, queued_at, started_at, deadline_at) values ($1, $2, 'build', 'running', '{}', $3, $3, now() + interval '1 hour')", [x.ws, `bld-${String(i).padStart(2, "0")}`, old]);
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, 'wi-new', $2, $3, 0, 1, 'wi-new', 'open')", [x.ws, a, task]);
  });
  launcher.calls.length = 0;
  x.core.sandbox?.wake();
  await until("the pass reads its first tracked row", async () => launcher.calls.some((c) => c.call.startsWith("GET /runs/bld-")));
  const t0 = performance.now();
  await x.db.owner.tx(async (t) => {
    await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec) values ($1, 'sbx-new', 'session', 'wi-new', $2, $3, 'launching', '{}')", [x.ws, a, task]);
    await t.query("select pg_notify('sandbox', 'sbx-new')");
  });
  const first = await until("the new box is looked at", async () => launcher.calls.find((c) => c.call.startsWith("GET /runs/sbx-new")));
  const pickupMs = Math.round(first.at - t0);
  const read = launcher.calls.filter((c) => c.at < first.at && c.call.startsWith("GET /runs/bld-")).length;
  console.log(`in-flight pickup ${pickupMs} ms, ${read} tracked rows read before it`);
  expect(pickupMs).toBeLessThan(300);
});
