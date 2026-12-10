import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentId, type TaskId } from "../../src/kinds/index.ts";
import { agentVolume, capPackageCache, codeHostFor, gitCache, launcherClient, localCodeHost, reclaimVolumes, sandboxRetention, stagedRef, storedKept, sweepStaged, trimClosedVolumes } from "../../src/sandbox/index.ts";
import { SandboxId } from "../../src/kinds/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";
import { codePart } from "../../src/code/index.ts";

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

// `inUse`: volumes Docker refuses to remove; `hold`: when set, a tracked row's result read waits for it (a slow launcher call).
function stubLauncher() {
  const calls: { at: number; call: string }[] = [];
  const inUse = new Set<string>();
  const gone = new Set<string>();
  const gate: { hold?: Promise<void>; volumes?: Promise<void>; purge?: Promise<void> } = {};
  const failing = new Set<string>();
  // The disk the launcher reports: roomy unless a test sets `free`; each volume removed frees `each` bytes.
  const disk = { free: 400e9, total: 400e9, each: 0 };
  // The workspace volumes Docker has, as `GET /volumes` lists them.
  const inventory: { name: string; createdAt: string }[] = [];
  // A run's files the launcher serves, by path (`/runs/<id>/files/<rel>`); any other is gone.
  const files = new Map<string, string>();
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      calls.push({ at: performance.now(), call: `${req.method} ${u.pathname}${u.search}` });
      if (u.pathname === "/runs") return Response.json([]);
      if (u.pathname === "/disk") return Response.json({ free: disk.free, total: disk.total });
      if (req.method === "GET" && u.pathname === "/volumes") return Response.json(inventory);
      if (u.pathname.includes("/files/")) return files.has(u.pathname) ? new Response(files.get(u.pathname)) : Response.json({ error: "not_found" }, { status: 404 });
      if (u.pathname.endsWith("/result")) {
        if (gate.hold && u.pathname.startsWith("/runs/bld-")) await gate.hold;
        return Response.json({ result: null, checkpoint: null });
      }
      if (req.method === "POST" && /^\/volumes\/[^/]+\/trim$/.test(u.pathname)) return Response.json({ trimmed: true });
      if (req.method === "POST" && u.pathname === "/pkg-cache/cap") return Response.json({ trimmed: true });
      const v = /^\/volumes\/(.+)$/.exec(u.pathname);
      if (v && gate.volumes) await gate.volumes;
      if (req.method === "DELETE" && u.pathname.startsWith("/runs/") && u.search.includes("purge=1") && gate.purge) await gate.purge;
      if (req.method === "DELETE" && failing.has(u.pathname.slice("/runs/".length))) return Response.json({ error: "purge_failed" }, { status: 500 });
      if (req.method === "DELETE" && v) {
        if (inUse.has(v[1] ?? "")) return Response.json({ error: "in_use" }, { status: 409 });
        disk.free += disk.each;
        gone.add(v[1] ?? "");
        return Response.json({ removed: v[1] });
      }
      return req.method === "DELETE" || u.pathname.endsWith("/context") ? Response.json({ ok: true }) : new Response("{}", { status: 503 });
    },
  });
  cleanup.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, calls, inUse, gone, failing, gate, disk, files, inventory };
}

async function setup(launcher: ReturnType<typeof stubLauncher>) {
  const dir = mkdtempSync(join(tmpdir(), "hk-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  w = await world({
    parts: { code: codePart },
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
  // The scheduler's first pass runs retention once, whenever it lands: after a test inserted aged rows it would reclaim them early.
  await w.core.pass();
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

test("a workspace volume Docker has with no row or open task is reclaimed once its task's closed day passes", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const open: TaskId = await x.task(a, { title: "open" });
  const done: TaskId = await x.task(a, { title: "done" });
  const justClosed: TaskId = await x.task(a, { title: "just-closed" });
  const now = new Date();
  const iso = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  const openVolume = agentVolume(x.ws, a, open);
  // An old volume whose task closed half a day ago, with no row of its own: the closed day keeps it, not Docker's creation time.
  const justClosedVolume = agentVolume(x.ws, a, justClosed);
  await x.db.owner.tx((t) => t.query("update core.tasks set status = 'done', updated_at = $3 where workspace_id = $1 and id = $2", [x.ws, justClosed, iso(0.5)]));
  // A closed task's volume a recent box still names: the rows' pass keeps it, and the orphan pass must not take it either.
  const rowedVolume = agentVolume(x.ws, a, done);
  await x.db.owner.tx(async (t) => {
    await t.query("update core.tasks set status = 'done', updated_at = $3 where workspace_id = $1 and id = $2", [x.ws, done, iso(0.5)]);
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, 'wi-done', $2, $3, 0, 1, 'wi-done', 'open')", [x.ws, a, done]);
    await t.query(
      "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen) values ($1, 'sbx-done', 'session', 'wi-done', $2, $3, 'collected', '{}', $4, $4, $4, $5, 1)",
      [x.ws, a, done, iso(0.5), rowedVolume],
    );
  });
  launcher.inventory.push(
    { name: "ws-aaaaaaaaaaaa", createdAt: iso(2) },
    { name: "ws-bbbbbbbbbbbb", createdAt: iso(0.5) },
    { name: openVolume, createdAt: iso(2) },
    { name: justClosedVolume, createdAt: iso(2) },
    { name: rowedVolume, createdAt: iso(2) },
    { name: "not-a-volume", createdAt: iso(2) },
    { name: "ws-cccccccccccc", createdAt: iso(2) },
    { name: "ws-dddddddddddd", createdAt: iso(3) },
  );
  // Docker keeps the first old one (a container still mounts it): the pass goes on to the next.
  launcher.inUse.add("ws-cccccccccccc");
  await reclaimVolumes(x.core.store, launcherClient({ url: launcher.url, key: () => "k" }), now);
  const asked = launcher.calls.filter((c) => c.call.startsWith("DELETE /volumes/")).map((c) => c.call.replace("DELETE /volumes/", ""));
  expect([...launcher.gone].sort()).toEqual(["ws-aaaaaaaaaaaa", "ws-dddddddddddd"]);
  expect(asked).toContain("ws-cccccccccccc");
  expect([...launcher.gone]).not.toContain("ws-cccccccccccc");
  for (const kept of ["ws-bbbbbbbbbbbb", openVolume, justClosedVolume, rowedVolume, "not-a-volume"]) expect(asked).not.toContain(kept);
});

test("the days' pass reaches volumes behind ones Docker keeps, bounded by removals", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const now = new Date();
  const mounted = ["ws-111111111111", "ws-222222222222"], free = "ws-333333333333";
  for (const name of [...mounted, free]) launcher.inventory.push({ name, createdAt: new Date(now.getTime() - 2 * DAY).toISOString() });
  // The first two are still mounted: one removal is all this pass may make, and it is the third volume's.
  for (const name of mounted) launcher.inUse.add(name);
  await reclaimVolumes(x.core.store, launcherClient({ url: launcher.url, key: () => "k" }), now, 1);
  expect([...launcher.gone]).toEqual([free]);
});

test("a launch's claim keeps a task's volume after its box rows are purged", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const was: AgentId = await x.agent("eng");
  const next: AgentId = await x.agent("staff");
  const now = new Date();
  const iso = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  const open: TaskId = await x.task(next, { title: "reassigned" });
  const done: TaskId = await x.task(next, { title: "closed" });
  const openVolume = agentVolume(x.ws, was, open), doneVolume = agentVolume(x.ws, was, done);
  // Only the claims remain: retention purged both earlier agents' rows, and the closed task's row too.
  await x.db.owner.tx(async (t) => {
    for (const [task, volume] of [[open, openVolume], [done, doneVolume]] as const)
      await t.query("insert into core.volume_claims (workspace_id, volume, task_id, agent_id) values ($1, $2, $3, $4)", [x.ws, volume, task, was]);
    await t.query("update core.tasks set status = 'done', updated_at = $3 where workspace_id = $1 and id = $2", [x.ws, done, iso(2)]);
  });
  launcher.inventory.push({ name: openVolume, createdAt: iso(2) }, { name: doneVolume, createdAt: iso(2) });
  await reclaimVolumes(x.core.store, launcherClient({ url: launcher.url, key: () => "k" }), now);
  expect([...launcher.gone]).toEqual([doneVolume]);
  // A claim goes with its volume: the open task's stays, the removed one's does not.
  expect((await x.q("select volume from core.volume_claims where workspace_id = $1", [x.ws])).map((r) => r.volume)).toEqual([openVolume]);
});

test("a reopen and reassignment made while the pass reads its inventory keeps the volume", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const was: AgentId = await x.agent("eng");
  const next: AgentId = await x.agent("staff");
  const task: TaskId = await x.task(was, { title: "moved" });
  // Closed when the inventory is read, so none of its agent names is protected yet: only the reopen and reassignment below,
  // after the inventory, claim this one.
  await x.db.owner.tx((t) => t.query("update core.tasks set status = 'done', updated_at = now() - interval '2 days' where workspace_id = $1 and id = $2", [x.ws, task]));
  const volume = agentVolume(x.ws, next, task);
  launcher.inventory.push({ name: volume, createdAt: new Date(Date.now() - 2 * DAY).toISOString() });
  const hold = await x.core.store.pool.connect();
  try {
    await hold.query("select pg_advisory_lock(hashtextextended($1, 0))", [volume]);
    const pass = reclaimVolumes(x.core.store, launcherClient({ url: launcher.url, key: () => "k" }), new Date());
    await until("the pass waits on the volume's lock", async () => ((await x.q("select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted")).at(0)?.n ?? 0) > 0);
    await x.db.owner.tx((t) => t.query("update core.tasks set status = 'open', assignee_agent_id = $3, updated_at = now() where workspace_id = $1 and id = $2", [x.ws, task, next]));
    await hold.query("select pg_advisory_unlock(hashtextextended($1, 0))", [volume]);
    await pass;
  } finally {
    hold.release();
  }
  expect([...launcher.gone]).toEqual([]);
});

test("under disk pressure a recent orphan goes without the age wait", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const now = new Date();
  launcher.inventory.push({ name: "ws-eeeeeeeeeeee", createdAt: new Date(now.getTime() - 0.1 * DAY).toISOString() });
  launcher.disk.free = 10e9;
  launcher.disk.each = 10e9;
  await reclaimVolumes(x.core.store, launcherClient({ url: launcher.url, key: () => "k" }), now);
  expect([...launcher.gone]).toEqual(["ws-eeeeeeeeeeee"]);
});

test("an open task keeps the volume of an agent it ran as before a reassignment", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const was: AgentId = await x.agent("eng");
  const next: AgentId = await x.agent("staff");
  const task: TaskId = await x.task(was, { title: "reassigned" });
  const volume = agentVolume(x.ws, was, task);
  await x.db.owner.tx(async (t) => {
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, 'wi-reassigned', $2, $3, 0, 1, 'wi-reassigned', 'open')", [x.ws, was, task]);
    await t.query(
      "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, gen) values ($1, 'sbx-reassigned', 'session', 'wi-reassigned', $2, $3, 'collected', '{}', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days', 1)",
      [x.ws, was, task],
    );
    await t.query("update core.tasks set assignee_agent_id = $3, updated_at = now() where workspace_id = $1 and id = $2", [x.ws, task, next]);
  });
  launcher.inventory.push({ name: volume, createdAt: new Date(Date.now() - 2 * DAY).toISOString() });
  await reclaimVolumes(x.core.store, launcherClient({ url: launcher.url, key: () => "k" }), new Date());
  expect([...launcher.gone]).toEqual([]);
});

test("an open task keeps a pre-migration volume no row or claim names, while a closed task's goes", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const was: AgentId = await x.agent("eng");
  const next: AgentId = await x.agent("staff");
  const now = new Date();
  const iso = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  // Each ran under `was` before `core.volume_claims` existed; retention purged its row, and neither task was reassigned
  // recently enough for the under-lock move check: only the workspace's agent roster ties `was` to them.
  const open: TaskId = await x.task(was, { title: "reassigned, open" });
  const closed: TaskId = await x.task(was, { title: "reassigned, closed" });
  await x.db.owner.tx(async (t) => {
    await t.query("update core.tasks set assignee_agent_id = $3, updated_at = $4 where workspace_id = $1 and id = $2", [x.ws, open, next, iso(2)]);
    await t.query("update core.tasks set assignee_agent_id = $3, status = 'done', updated_at = $4 where workspace_id = $1 and id = $2", [x.ws, closed, next, iso(2)]);
  });
  const openVolume = agentVolume(x.ws, was, open), closedVolume = agentVolume(x.ws, was, closed);
  launcher.inventory.push({ name: openVolume, createdAt: iso(5) }, { name: closedVolume, createdAt: iso(5) });
  await reclaimVolumes(x.core.store, launcherClient({ url: launcher.url, key: () => "k" }), now);
  expect([...launcher.gone]).toEqual([closedVolume]);
});

test("a closed task's volume is trimmed once, after its boxes are done, and again after a reopen and a second closing", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const mk = async (name: string, c: { status: "done" | "open"; state: string }) => {
    const task: TaskId = await x.task(a, { title: name });
    await x.settled(task);
    const volume = agentVolume(x.ws, a, task);
    await x.db.owner.tx(async (t) => {
      if (c.status === "done") await t.query("update core.tasks set status = 'done', updated_at = $3 where workspace_id = $1 and id = $2", [x.ws, task, ago(0.1)]);
      const item = `wi-${name}`, live = c.state === "running";
      await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'open')", [x.ws, item, a, task]);
      await t.query(
        "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen) values ($1, $2, 'session', $3, $4, $5, $6, '{}', $7, $8, $8, $9, 1)",
        [x.ws, `sbx-${name}`, item, a, task, c.state, live ? null : ago(0.2), ago(0.2), volume],
      );
    });
    return volume;
  };
  const closed = await mk("closed", { status: "done", state: "collected" });
  await mk("open", { status: "open", state: "collected" });
  await mk("running", { status: "done", state: "running" });
  const client = launcherClient({ url: launcher.url, key: () => "k" });
  const trims = () => launcher.calls.filter((c) => c.call.startsWith("POST /volumes/")).map((c) => c.call.replace(/^POST \/volumes\/|\/trim.*$/g, ""));
  await trimClosedVolumes(x.core.store, client, "img:1", now);
  expect(trims()).toEqual([closed]);
  expect(launcher.calls.find((c) => c.call.includes("/trim"))?.call).toContain("image=img%3A1");
  // Nothing more while it stays closed, and the volume is not removed (a day's grace).
  await trimClosedVolumes(x.core.store, client, "img:1", now);
  expect(trims()).toEqual([closed]);
  // Reopened: a new run on the volume; closed again later, it is trimmed again.
  await x.db.owner.tx(async (t) => {
    await t.query(
      "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen) select workspace_id, 'sbx-closed-2', 'session', work_item, agent_id, task_id, 'collected', '{}', $2, $3, $3, volume, 1 from core.sandboxes where workspace_id = $1 and id = 'sbx-closed'",
      [x.ws, ago(0.05), ago(0.05)],
    );
  });
  await trimClosedVolumes(x.core.store, client, "img:1", now);
  expect(trims()).toEqual([closed]);
  await x.db.owner.tx((t) => t.query("update core.tasks set updated_at = $2 where workspace_id = $1 and status = 'done' and id in (select task_id from core.sandboxes where id = 'sbx-closed')", [x.ws, now]));
  await trimClosedVolumes(x.core.store, client, "img:1", now);
  expect(trims()).toEqual([closed, closed]);
});

test("the shared package cache is capped only while no session runs", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const client = launcherClient({ url: launcher.url, key: () => "k" });
  const capped = () => launcher.calls.filter((c) => c.call.startsWith("POST /pkg-cache/cap")).length;
  const task: TaskId = await x.task(a, { title: "live" });
  await x.settled(task);
  await x.db.owner.tx(async (t) => {
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, 'wi-live', $2, $3, 0, 1, 'wi-live', 'open')", [x.ws, a, task]);
    await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, gen) values ($1, 'sbx-live', 'session', 'wi-live', $2, $3, 'running', '{}', 1)", [x.ws, a, task]);
  });
  launcher.calls.length = 0;
  await capPackageCache(x.core.store, client, "img:1");
  expect(capped()).toBe(0);
  // A session with its own cache (the plan login) does not hold the shared one back.
  await x.db.owner.tx(async (t) => {
    await t.query("update core.sandboxes set state = 'collected', ended_at = now() where id = 'sbx-live'");
    await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, gen) values ($1, 'sbx-plan', 'session', 'wi-live', $2, $3, 'running', '{\"plan\":{}}', 1)", [x.ws, a, task]);
  });
  launcher.calls.length = 0;
  await capPackageCache(x.core.store, client, "img:1");
  expect(capped()).toBe(1);
  await x.db.owner.tx((t) => t.query("update core.sandboxes set state = 'collected', ended_at = now() where id = 'sbx-plan'"));
  launcher.calls.length = 0;
  await capPackageCache(x.core.store, client, "img:1");
  expect(capped()).toBe(1);
  expect(launcher.calls.find((c) => c.call.includes("/pkg-cache/cap"))?.call).toContain("max=20000000000");
});

test("a nearly full disk reclaims closed tasks' volumes, then the longest idle, early; never a live one; and stops once there is room", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const mk = async (name: string, c: { status?: "done" | "open"; closed?: number; state: string; ended: number }) => {
    const task: TaskId = await x.task(a, { title: name });
    await x.settled(task);
    const volume = agentVolume(x.ws, a, task);
    await x.db.owner.tx(async (t) => {
      if (c.status === "done") await t.query("update core.tasks set status = 'done', updated_at = $3 where workspace_id = $1 and id = $2", [x.ws, task, ago(c.closed ?? 0)]);
      const item = `wi-${name}`, live = ["launching", "running", "stopping"].includes(c.state);
      await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'open')", [x.ws, item, a, task]);
      await t.query(
        "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen) values ($1, $2, 'session', $3, $4, $5, $6, '{}', $7, $8, $8, $9, 1)",
        [x.ws, `sbx-${name}`, item, a, task, c.state, live ? null : ago(c.ended), ago(c.ended), volume],
      );
    });
    return volume;
  };
  // Every one of these is inside its days: with room, none would go.
  const closedNew = await mk("closed-new", { status: "done", closed: 0.1, state: "collected", ended: 0.1 });
  const closedOld = await mk("closed-old", { status: "done", closed: 0.5, state: "collected", ended: 0.5 });
  const idleLong = await mk("idle-long", { state: "collected", ended: 2 });
  const idleShort = await mk("idle-short", { state: "collected", ended: 0.3 });
  const idleNewest = await mk("idle-newest", { state: "collected", ended: 0.2 });
  const live = await mk("live", { state: "running", ended: 0 });
  const volumesOf = async () => Object.fromEntries((await x.q("select id, volume from core.sandboxes")).map((r) => [r.id, r.volume]));
  const removed = () => launcher.calls.filter((c) => c.call.startsWith("DELETE /volumes/")).map((c) => c.call.replace("DELETE /volumes/", ""));
  const client = launcherClient({ url: launcher.url, key: () => "k" });

  await reclaimVolumes(x.core.store, client, now);
  expect(removed()).toEqual([]);

  // A 400 GB disk reserves 40 GB. With 30 GB free it is short, and each removal frees 10 GB: the closed volumes go first (the
  // older close first), then the longest idle, and the pass stops at 1.5 x the reserve (60 GB) with the newest idle one kept.
  // The oldest closed volume is one Docker keeps (a container still mounts it): the pass goes on past it.
  launcher.inUse.add(closedOld);
  launcher.disk.free = 30e9;
  launcher.disk.each = 10e9;
  // A batch of 2 bounds the days' pass; the pressure pass goes past it.
  await reclaimVolumes(x.core.store, client, now, 2);
  expect(removed()).toEqual([closedOld, closedNew, idleLong, idleShort]);
  const after = await volumesOf();
  expect(after["sbx-closed-old"]).toBe(closedOld);
  expect(after["sbx-idle-newest"]).toBe(idleNewest);
  expect(after["sbx-live"]).toBe(live);
  expect(launcher.disk.free).toBe(60e9);

  // Room again: nothing more goes, though a volume is still unreclaimed.
  await reclaimVolumes(x.core.store, client, now);
  expect(removed()).toHaveLength(4);
});

test("the branches a run uploaded and never published go when its volume is reclaimed, and not before", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const dir = mkdtempSync(join(tmpdir(), "hk-git-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const host = codeHostFor({ local: localCodeHost(join(dir, "local")) });
  const cache = gitCache(dir, host);
  // A cached repository with a commit, and branches staged under two runs' boxes (`stagedRef`).
  const bare = join(dir, "git", "local", "demo.git");
  const git = (...args: string[]) => execFileSync("git", ["--git-dir", bare, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  execFileSync("git", ["init", "--bare", "-q", bare]);
  const commit = git("commit-tree", "-m", "x", git("mktree"));
  const a: AgentId = await x.agent("eng");
  const mk = async (name: string, endedDays: number) => {
    const task: TaskId = await x.task(a, { title: name });
    await x.settled(task);
    const volume = agentVolume(x.ws, a, task);
    await x.db.owner.tx(async (t) => {
      await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'open')", [x.ws, `wi-${name}`, a, task]);
      await t.query(
        "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen) values ($1, $2, 'session', $3, $4, $5, 'collected', '{\"mode\":\"agent\"}', $6, $6, $6, $7, 1)",
        [x.ws, `sbx-${name}`, `wi-${name}`, a, task, new Date(Date.now() - endedDays * DAY), volume],
      );
    });
    git("update-ref", stagedRef(`sbx-${name}`, "agent/t/topic"), commit);
    git("update-ref", stagedRef(`sbx-${name}`, "agent/t/other"), commit);
  };
  await mk("stale", 4);
  await mk("fresh", 1);
  const staged = () => git("for-each-ref", "--format=%(refname)", "refs/aidenhq/box/").split("\n").filter(Boolean);
  expect(staged()).toHaveLength(4);
  const client = launcherClient({ url: launcher.url, key: () => "k" });
  // While both volumes stand nothing goes; once the idle run's is reclaimed its branches go, the recent run's stay, and a sweep after a lost one makes it up.
  await sweepStaged(x.core.store, cache);
  expect(staged()).toHaveLength(4);
  await reclaimVolumes(x.core.store, client, new Date());
  await sweepStaged(x.core.store, cache);
  expect(staged().every((r) => r.includes("/sbx-fresh/"))).toBe(true);
  expect(staged()).toHaveLength(2);
});

const tracked = async (x: World, n: number) => {
  const a: AgentId = await x.agent("eng");
  const task: TaskId = await x.task(a, { title: "t" });
  await x.settled(task);
  // The pass the world starts with (its open and the first notifications kick one) ends before any row is tracked: a pass already in
  // flight would read these rows ahead of the test, or take the box before the test means it to.
  await x.core.sandbox?.pass();
  // Running rows the launcher knows nothing of: a pass reads one result per row, in `queued_at` order.
  const old = new Date(Date.now() - 3600_000);
  await x.db.owner.tx(async (t) => {
    for (let i = 0; i < n; i++) await t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, queued_at, started_at, deadline_at) values ($1, $2, 'build', 'running', '{}', $3, $3, now() + interval '1 hour')", [x.ws, `bld-${String(i).padStart(2, "0")}`, old]);
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, 'wi-new', $2, $3, 0, 1, 'wi-new', 'open')", [x.ws, a, task]);
  });
  return async () => {
    await x.db.owner.tx(async (t) => {
      await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec) values ($1, 'sbx-new', 'session', 'wi-new', $2, $3, 'launching', '{}')", [x.ws, a, task]);
      await t.query("select pg_notify('sandbox', 'sbx-new')");
    });
  };
};
test("retention keeps a box's record until its volume is reclaimed", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const task: TaskId = await x.task(a, { title: "t" });
  await x.settled(task);
  const old = new Date(Date.now() - 63 * DAY);
  const volume = agentVolume(x.ws, a, task);
  await x.db.owner.tx(async (t) => {
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state, ended_at) values ($1, 'wi-old', $2, $3, 0, 1, 'wi-old', 'done', $4)", [x.ws, a, task, old]);
    await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, volume, gen) values ($1, 'sbx-old', 'session', 'wi-old', $2, $3, 'collected', '{}', $4, $5, 1)", [x.ws, a, task, old, volume]);
  });
  const client = launcherClient({ url: launcher.url, key: () => "k" });
  await sandboxRetention(x.core.store, client, new Date());
  expect((await x.q("select id from core.sandboxes where id = 'sbx-old'")).length).toBe(1);
  await reclaimVolumes(x.core.store, client, new Date());
  await sandboxRetention(x.core.store, client, new Date());
  expect((await x.q("select id from core.sandboxes where id = 'sbx-old'")).length).toBe(0);
  expect(launcher.calls.filter((c) => c.call.startsWith("DELETE /volumes/")).map((c) => c.call)).toEqual([`DELETE /volumes/${volume}`]);
});

// The tracked rows the launcher was asked about before the new box was first looked at.
const readsBefore = (launcher: ReturnType<typeof stubLauncher>) => {
  const at = launcher.calls.findIndex((c) => c.call.startsWith("GET /runs/sbx-new"));
  return at < 0 ? undefined : launcher.calls.slice(0, at).filter((c) => c.call.startsWith("GET /runs/bld-")).length;
};

test("a box that has just committed is reached before the rows already tracked", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const commit = await tracked(x, 20);
  launcher.calls.length = 0;
  await commit();
  await until("the new box is looked at", async () => readsBefore(launcher) !== undefined);
  expect(readsBefore(launcher)).toBe(0);
});

test("a box committed while retention holds the launcher lock is reached when retention lets go", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const commit = await tracked(x, 1);
  // A volume retention reclaims: its task closed two days ago.
  const [wi] = await x.q("select agent_id, task_id from core.work_items where id = 'wi-new'");
  const old = await x.task(AgentId.parse(wi?.agent_id), { title: "old" });
  await x.settled(old);
  await x.db.owner.tx(async (t) => {
    await t.query("update core.tasks set status = 'done', updated_at = now() - interval '2 days' where workspace_id = $1 and id = $2", [x.ws, old]);
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, 'wi-old', $2, $3, 0, 1, 'wi-old', 'open')", [x.ws, wi?.agent_id, old]);
    await t.query(
      "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen, removed_at) values ($1, 'sbx-old', 'session', 'wi-old', $2, $3, 'collected', '{}', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days', 'vol-old', 1, now())",
      [x.ws, wi?.agent_id, old],
    );
  });
  const release = Promise.withResolvers<void>();
  launcher.gate.volumes = release.promise;
  launcher.calls.length = 0;
  const retained = x.core.sandbox?.retain();
  await until("retention holds the lock", async () => launcher.calls.some((c) => c.call.startsWith("DELETE /volumes/")));
  await commit();
  // The box's own pass finds the lock held and does nothing.
  await x.core.sandbox?.pass();
  expect(launcher.calls.some((c) => c.call.startsWith("GET /runs/sbx-new"))).toBe(false);
  release.resolve();
  await retained;
  await until("the new box is looked at", async () => launcher.calls.some((c) => c.call.startsWith("GET /runs/sbx-new")));
});

test("a pass in flight takes a box that commits during it before its next tracked row", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const commit = await tracked(x, 20);
  // The pass is held on its first tracked row while the box commits.
  const release = Promise.withResolvers<void>();
  launcher.gate.hold = release.promise;
  launcher.calls.length = 0;
  // The pass is idle (`tracked` waited for the last one), so this starts a new one; it is awaited at the end.
  const pass = x.core.sandbox?.pass();
  await until("the pass reads its first tracked row", async () => launcher.calls.some((c) => c.call.startsWith("GET /runs/bld-")));
  await commit();
  release.resolve();
  await until("the new box is looked at", async () => readsBefore(launcher) !== undefined);
  // Only the row the pass was already on came first; the other nineteen wait behind the new box, and are still reconciled.
  expect(readsBefore(launcher)).toBe(1);
  // In the same pass: the launcher's run list is not read again between the held row and the new box.
  const calls = launcher.calls.map((c) => c.call);
  const held = calls.findIndex((c) => c.startsWith("GET /runs/bld-"));
  expect(calls.slice(held, calls.findIndex((c) => c.startsWith("GET /runs/sbx-new"))).filter((c) => c === "GET /runs")).toEqual([]);
  await until("every tracked row is read", async () => new Set(launcher.calls.filter((c) => c.call.startsWith("GET /runs/bld-")).map((c) => c.call)).size === 20);
  await pass;
});

test("a finished run's folder is purged an hour after its containers went once nothing reads it again, a check's kept file stored first", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  launcher.files.set("/runs/chk-old/files/keep", "the pass");
  await x.db.owner.tx(async (t) => {
    // `removed`: when its containers went (null: not yet), in minutes ago.
    for (const [id, kind, state, removed] of [
      ["chk-new", "check", "exited", null], ["chk-recent", "check", "exited", 30], ["chk-old", "check", "exited", 90], ["chk-bare", "check", "exited", 90],
      ["bld-old", "build", "exited", 90],
    ] as const)
      await t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, gen, ended_at, removed_at) values ($1, $2, $3, $4, '{}', 1, now(), now() - make_interval(mins => $5::int))", [x.ws, id, kind, state, removed]);
  });
  // Sessions: an agent's collected run, and coding sessions of an open task and of one closed two hours ago.
  const a: AgentId = await x.agent("eng");
  const open = await x.task(a, { title: "open" });
  const closed = await x.task(a, { title: "closed" });
  await x.settled(open);
  await x.settled(closed);
  await x.db.owner.tx(async (t) => {
    await t.query("update core.tasks set status = 'done', updated_at = now() - interval '2 hours' where workspace_id = $1 and id = $2", [x.ws, closed]);
    for (const [id, task, spec] of [["sbx-agent", open, { mode: "agent" }], ["sbx-code-open", open, {}], ["sbx-code-closed", closed, {}]] as const) {
      await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'open')", [x.ws, `wi-${id}`, a, task]);
      await t.query(
        "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, gen, ended_at, removed_at) values ($1, $2, 'session', $3, $4, $5, 'collected', $6, 1, now(), now() - interval '90 minutes')",
        [x.ws, id, `wi-${id}`, a, task, JSON.stringify(spec)],
      );
    }
  });
  // Only a check that ended with its receipt has its kept file served, so only its file is stored.
  await x.q("update core.sandboxes set receipt = '{}' where id = 'chk-old'");
  launcher.files.set("/runs/chk-bare/files/keep", "no receipt, never served");
  launcher.calls.length = 0;
  // One folder goes per pass, so a backlog never holds a launch behind it.
  for (let i = 0; i < 6; i++) await x.core.sandbox?.pass();
  const deletes = launcher.calls.filter((c) => c.call.startsWith("DELETE /runs/")).map((c) => c.call).sort();
  // A coding session of an open task keeps its folder (push and continue read its checkpoint).
  expect(deletes).toEqual([
    "DELETE /runs/bld-old?gen=1&purge=1", "DELETE /runs/chk-bare?gen=1&purge=1", "DELETE /runs/chk-new?gen=1&remove=1", "DELETE /runs/chk-old?gen=1&purge=1",
    "DELETE /runs/sbx-agent?gen=1&purge=1", "DELETE /runs/sbx-code-closed?gen=1&purge=1",
  ]);
  // The launcher no longer has the folder: the kept file is served from the row, and a check that kept none has none.
  launcher.files.clear();
  expect(new TextDecoder().decode((await storedKept(x.core.store, x.ws, SandboxId.parse("chk-old")))?.kept)).toBe("the pass");
  expect(await storedKept(x.core.store, x.ws, SandboxId.parse("chk-bare"))).toEqual({ kept: undefined });
  // Each folder is purged once.
  launcher.calls.length = 0;
  await x.core.sandbox?.pass();
  expect(launcher.calls.filter((c) => c.call.startsWith("DELETE /runs/"))).toEqual([]);
});

test("a box that commits while a folder purge runs is reached before the next purge", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  await x.db.owner.tx(async (t) => {
    for (const id of ["chk-a", "chk-b"])
      await t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, gen, ended_at, removed_at) values ($1, $2, 'check', 'exited', '{}', 1, now(), now() - interval '90 minutes')", [x.ws, id]);
  });
  const release = Promise.withResolvers<void>();
  launcher.gate.purge = release.promise;
  launcher.calls.length = 0;
  const pass = x.core.sandbox?.pass();
  await until("the first folder purge is held", async () => launcher.calls.some((c) => c.call.includes("purge=1")));
  const a: AgentId = await x.agent("eng");
  const task: TaskId = await x.task(a, { title: "new" });
  await x.settled(task);
  await x.db.owner.tx(async (t) => {
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, 'wi-new', $2, $3, 0, 1, 'wi-new', 'open')", [x.ws, a, task]);
    await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec) values ($1, 'sbx-new', 'session', 'wi-new', $2, $3, 'launching', '{}')", [x.ws, a, task]);
    await t.query("select pg_notify('sandbox', 'sbx-new')");
  });
  release.resolve();
  await pass;
  const calls = launcher.calls.map((c) => c.call);
  const first = calls.findIndex((c) => c.includes("sbx-new"));
  expect(first).toBeGreaterThan(-1);
  expect(calls.slice(0, first).filter((c) => c.includes("purge=1"))).toHaveLength(1);
  expect(calls.filter((c) => c.includes("purge=1"))).toHaveLength(2);
});

test("a failed folder purge does not block the other due folders", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  launcher.failing.add("chk-a");
  await x.db.owner.tx(async (t) => {
    for (const id of ["chk-a", "chk-b"])
      await t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, gen, ended_at, removed_at) values ($1, $2, 'check', 'exited', '{}', 1, now(), now() - interval '90 minutes')", [x.ws, id]);
  });
  launcher.calls.length = 0;
  await x.core.sandbox?.pass();
  expect(launcher.calls.some((c) => c.call.startsWith("DELETE /runs/chk-a"))).toBe(true);
  expect(launcher.calls.some((c) => c.call.startsWith("DELETE /runs/chk-b"))).toBe(true);
  const rows = Object.fromEntries((await x.q("select id, purged_at, purged_done_at from core.sandboxes where id in ('chk-a', 'chk-b')")).map((r) => [r.id, r]));
  expect(rows["chk-a"]?.purged_at).toBeNull();
  expect(rows["chk-a"]?.purged_done_at).toBeNull();
  expect(rows["chk-b"]?.purged_done_at).not.toBeNull();
});

test("a purge claimed before a restart is retried and confirmed", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  await x.db.owner.tx(async (t) => {
    await t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, gen, ended_at, removed_at, purged_at) values ($1, 'chk-old', 'check', 'exited', '{}', 1, now(), now() - interval '90 minutes', now() - interval '5 minutes')", [x.ws]);
  });
  launcher.calls.length = 0;
  await x.core.sandbox?.pass();
  expect(launcher.calls.filter((c) => c.call === "DELETE /runs/chk-old?gen=1&purge=1")).toHaveLength(1);
  const [row] = await x.q("select purged_done_at from core.sandboxes where id = 'chk-old'");
  expect(row?.purged_done_at).not.toBeNull();
});
