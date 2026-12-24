import { afterAll, afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentId, type TaskId } from "../../src/kinds/index.ts";
import { codeHostFor, localCodeHost, storedKept } from "../../src/sandbox/index.ts";
import { SandboxId } from "../../src/kinds/index.ts";
import { world, type World } from "../fixture.ts";
import { stagedRef } from "../staged-ref.ts";
import { until } from "../until.ts";
import { codePart } from "../../src/code/index.ts";

// Box housekeeping on real Postgres with a stub launcher: agent volumes are reclaimed on schedule, and the
// reconciler reaches a box that has just committed before the rows it was already tracking.

let w: World | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

const DAY = 86_400_000;
const MIN = 60_000;

// One task with its boxes, as rows: `closed` (ms ago) marks it done; each box has a state, when it ended and when it started (ms
// ago). Live boxes have not ended. Returns the task's volume.
type SeedBox = { state: string; ended: number; created?: number };
type SeedTask = { status?: "done" | "open" | undefined; closed?: number; boxes: SeedBox[] };
async function seedTask(x: World, a: AgentId, name: string, c: SeedTask, now: Date) {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const task: TaskId = await x.task(a, { title: name });
  await x.settled(task);
  const volume = volumeOf(task);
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
}
// What each task's volume is called: the rows only need a name the stub launcher can be asked to remove.
const volumeOf = (task: TaskId) => `vol-${task}`;
// One retention pass, as the scheduler runs it each hour, and the wait for what it started in the background.
const retained = async (x: World) => {
  await x.core.sandbox?.retain();
  await x.core.sandbox?.idle();
};
const removedVolumes = (launcher: ReturnType<typeof stubLauncher>) => launcher.calls.filter((c) => c.call.startsWith("DELETE /volumes/")).map((c) => c.call.replace("DELETE /volumes/", ""));

// `inUse`: volumes Docker refuses to remove; `hold`: when set, a tracked row's result read waits for it (a slow launcher call).
function stubLauncher() {
  const calls: { at: number; call: string }[] = [];
  const inUse = new Set<string>();
  // Boxes the launcher says are running (a pass the retention kicks would otherwise take them for gone).
  const running = new Set<string>();
  const gate: { hold?: Promise<void>; volumes?: Promise<void>; purge?: Promise<void> } = {};
  const failing = new Set<string>();
  // The disk the launcher reports: roomy unless a test sets `free`; each volume removed frees `each` bytes.
  const disk = { free: 400e9, total: 400e9, each: 0 };
  // A run's files the launcher serves, by path (`/runs/<id>/files/<rel>`); any other is gone.
  const files = new Map<string, string>();
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      calls.push({ at: performance.now(), call: `${req.method} ${u.pathname}${u.search}` });
      if (u.pathname === "/runs") return Response.json([...running].map((id) => ({ id, gen: 1, state: "running", exitCode: null, oom: false, hasResult: false, startedAt: new Date().toISOString(), finishedAt: null })));
      if (u.pathname === "/disk") return Response.json({ free: disk.free, total: disk.total });
      if (u.pathname.includes("/files/")) return files.has(u.pathname) ? new Response(files.get(u.pathname)) : Response.json({ error: "not_found" }, { status: 404 });
      if (u.pathname.endsWith("/result")) {
        if (gate.hold && u.pathname.startsWith("/runs/bld-")) await gate.hold;
        return Response.json({ result: null, checkpoint: null });
      }
      if (req.method === "POST" && /^\/volumes\/[^/]+\/trim$/.test(u.pathname)) return Response.json({ trimmed: true });
      if (req.method === "POST" && u.pathname === "/pkg-cache/cap") return Response.json({ trimmed: true });
      const img = /^\/images\/(.+)$/.exec(u.pathname);
      if (req.method === "DELETE" && img) return inUse.has(decodeURIComponent(img[1] ?? "")) ? Response.json({ error: "in_use" }, { status: 409 }) : Response.json({ removed: img[1] });
      const v = /^\/volumes\/(.+)$/.exec(u.pathname);
      if (v && gate.volumes) await gate.volumes;
      if (req.method === "DELETE" && u.pathname.startsWith("/runs/") && u.search.includes("purge=1") && gate.purge) await gate.purge;
      if (req.method === "DELETE" && failing.has(u.pathname.slice("/runs/".length))) return Response.json({ error: "purge_failed" }, { status: 500 });
      if (req.method === "DELETE" && v) {
        if (inUse.has(v[1] ?? "")) return Response.json({ error: "in_use" }, { status: 409 });
        disk.free += disk.each;
        return Response.json({ removed: v[1] });
      }
      return req.method === "DELETE" || u.pathname.endsWith("/context") ? Response.json({ ok: true }) : new Response("{}", { status: 503 });
    },
  });
  cleanup.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, calls, inUse, running, failing, gate, disk, files };
}

// The world's data folder: the kernel's git cache lives under it.
let dataDir = "";
async function setup(launcher: ReturnType<typeof stubLauncher>) {
  const dir = mkdtempSync(join(tmpdir(), "hk-"));
  dataDir = dir;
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
  await w.core.sandbox?.idle();
  // Retention releases the reconciler's lock and kicks a pass: let it finish before a test seeds rows and watches launcher calls.
  await w.core.sandbox?.pass();
  return w;
}

// Each row is one task on its own: whether its volume is reclaimed at `now`. A closed task's volume goes after an hour (a reopen or a
// run started since keeps it); an idle open task's after three days; never one a live box mounts, and a volume Docker refuses
// (`busy`) is asked for but stays on its row.
const reclaimRows: { name: string; task: SeedTask; busy?: boolean; reclaimed: boolean }[] = [
  { name: "closed two days ago", task: { status: "done", closed: 2 * DAY, boxes: [{ state: "collected", ended: 2 * DAY }] }, reclaimed: true },
  { name: "closed 61 minutes ago", task: { status: "done", closed: 61 * MIN, boxes: [{ state: "collected", ended: 66 * MIN }] }, reclaimed: true },
  { name: "closed 55 minutes ago", task: { status: "done", closed: 55 * MIN, boxes: [{ state: "collected", ended: 60 * MIN }] }, reclaimed: false },
  { name: "just closed", task: { status: "done", closed: 0.02 * DAY, boxes: [{ state: "collected", ended: 0.02 * DAY }] }, reclaimed: false },
  { name: "idle four days", task: { boxes: [{ state: "collected", ended: 4 * DAY }] }, reclaimed: true },
  { name: "recent, open", task: { boxes: [{ state: "collected", ended: DAY }] }, reclaimed: false },
  { name: "reopened after its box ended", task: { status: "open", boxes: [{ state: "collected", ended: 66 * MIN }] }, reclaimed: false },
  // A run started after the task closed: the closed rule no longer applies, and the box's end is recent.
  { name: "resumed after it closed", task: { status: "done", closed: 2 * DAY, boxes: [{ state: "collected", ended: 3 * DAY }, { state: "collected", ended: 0.2 * DAY, created: DAY }] }, reclaimed: false },
  { name: "run started a minute after it closed", task: { status: "done", closed: 61 * MIN, boxes: [{ state: "collected", ended: 60 * MIN }] }, reclaimed: false },
  { name: "a box still stopping", task: { status: "done", closed: 5 * DAY, boxes: [{ state: "collected", ended: 5 * DAY }, { state: "stopping", ended: 0, created: 4 * DAY }] }, reclaimed: false },
  { name: "Docker keeps it (in use)", task: { status: "done", closed: 5 * DAY, boxes: [{ state: "collected", ended: 5 * DAY }] }, busy: true, reclaimed: false },
];
// The rows share one world, in order (the volume Docker refuses goes last: it stays due); each reclaims what is due on its own task.
let reclaim: { x: World; agent: AgentId; launcher: ReturnType<typeof stubLauncher>; stop: (() => void | Promise<void>)[] } | undefined;
afterAll(async () => {
  await reclaim?.x.close();
  for (const f of reclaim?.stop.reverse() ?? []) await f();
});
for (const [n, r] of reclaimRows.entries())
  test(`an agent volume is reclaimed on legacy's schedule and never while a box uses it: ${r.name}`, async () => {
    if (!reclaim) {
      const launcher = stubLauncher();
      const x = await setup(launcher);
      w = undefined;
      reclaim = { x, agent: await x.agent("eng"), launcher, stop: cleanup.splice(0) };
    }
    const { x, agent, launcher } = reclaim;
    const now = new Date();
    const volume = await seedTask(x, agent, `r${n}`, r.task, now);
    if (r.busy) launcher.inUse.add(volume);
    launcher.calls.length = 0;
    await retained(x);
    // Asked for exactly when due, or when Docker then refuses it.
    expect(removedVolumes(launcher)).toEqual(r.reclaimed || r.busy ? [volume] : []);
    // Every seeded box record is still there; its volume is cleared only by a reclaim Docker accepted.
    const ids = r.task.boxes.map((_, i) => `sbx-r${n}-${i}`).sort();
    const rows = await x.q("select id, volume from core.sandboxes where id = any($1) order by id", [ids]);
    expect(rows.map((row) => [row.id, row.volume])).toEqual(ids.map((id) => [id, r.reclaimed ? null : volume]));
  });

test("a closed task's volume is trimmed once, after its boxes are done, and again after a reopen and a second closing", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const mk = (name: string, c: { status: "done" | "open"; state: string }) =>
    seedTask(x, a, name, { status: c.status, closed: 0.01 * DAY, boxes: [{ state: c.state, ended: 0.02 * DAY }] }, now);
  const closed = await mk("closed", { status: "done", state: "collected" });
  await mk("open", { status: "open", state: "collected" });
  launcher.running.add("sbx-running-0");
  await mk("running", { status: "done", state: "running" });
  const trims = () => launcher.calls.filter((c) => c.call.startsWith("POST /volumes/")).map((c) => c.call.replace(/^POST \/volumes\/|\/trim.*$/g, ""));
  await retained(x);
  expect(trims()).toEqual([closed]);
  expect(launcher.calls.find((c) => c.call.includes("/trim"))?.call).toContain("image=aidenhq-computer%3Atest");
  // Nothing more while it stays closed, and the volume is not removed (an hour's grace).
  await retained(x);
  expect(trims()).toEqual([closed]);
  // Reopened: a new run on the volume; closed again later, it is trimmed again.
  await x.db.owner.tx(async (t) => {
    await t.query(
      "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen) select workspace_id, 'sbx-closed-2', 'session', work_item, agent_id, task_id, 'collected', '{}', $2, $3, $3, volume, 1 from core.sandboxes where workspace_id = $1 and id = 'sbx-closed-0'",
      [x.ws, ago(0.005), ago(0.005)],
    );
  });
  await retained(x);
  expect(trims()).toEqual([closed]);
  await x.db.owner.tx((t) => t.query("update core.tasks set updated_at = $2 where workspace_id = $1 and status = 'done' and id in (select task_id from core.sandboxes where id = 'sbx-closed-0')", [x.ws, now]));
  await retained(x);
  expect(trims()).toEqual([closed, closed]);
});

test("the shared package cache is capped only while no session runs, and once an hour", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const capped = () => launcher.calls.filter((c) => c.call.startsWith("POST /pkg-cache/cap")).length;
  // The world's first retention may have capped it already: every step below starts an hour on.
  const nextHour = () => (x.clock.offsetMs += 60 * MIN + MIN);
  const task: TaskId = await x.task(a, { title: "live" });
  await x.settled(task);
  launcher.running.add("sbx-live");
  await x.db.owner.tx(async (t) => {
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, 'wi-live', $2, $3, 0, 1, 'wi-live', 'open')", [x.ws, a, task]);
    await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, gen) values ($1, 'sbx-live', 'session', 'wi-live', $2, $3, 'running', '{}', 1)", [x.ws, a, task]);
  });
  nextHour();
  launcher.calls.length = 0;
  await retained(x);
  expect(capped()).toBe(0);
  // A session with its own cache (the plan login) does not hold the shared one back.
  launcher.running.delete("sbx-live");
  launcher.running.add("sbx-plan");
  await x.db.owner.tx(async (t) => {
    await t.query("update core.sandboxes set state = 'collected', ended_at = now() where id = 'sbx-live'");
    await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, gen) values ($1, 'sbx-plan', 'session', 'wi-live', $2, $3, 'running', '{\"plan\":{}}', 1)", [x.ws, a, task]);
  });
  launcher.calls.length = 0;
  await retained(x);
  expect(capped()).toBe(1);
  expect(launcher.calls.find((c) => c.call.includes("/pkg-cache/cap"))?.call).toContain("max=20000000000");
  // A cap that ran spends the hour; the next one is due after it.
  launcher.running.delete("sbx-plan");
  await x.db.owner.tx((t) => t.query("update core.sandboxes set state = 'collected', ended_at = now() where id = 'sbx-plan'"));
  await retained(x);
  expect(capped()).toBe(1);
  nextHour();
  await retained(x);
  expect(capped()).toBe(2);
});

test("a nearly full disk reclaims closed tasks' volumes, then the longest idle, early; never a live one; and stops once there is room", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const a: AgentId = await x.agent("eng");
  const now = new Date();
  const mk = (name: string, c: { status?: "done" | "open"; closed?: number; state: string; ended: number }) =>
    seedTask(x, a, name, { status: c.status, closed: (c.closed ?? 0) * DAY, boxes: [{ state: c.state, ended: c.ended * DAY }] }, now);
  // Every one of these is inside its days: with room, none would go.
  const closedNew = await mk("closed-new", { status: "done", closed: 0.01, state: "collected", ended: 0.01 });
  const closedOld = await mk("closed-old", { status: "done", closed: 0.02, state: "collected", ended: 0.02 });
  const idleLong = await mk("idle-long", { state: "collected", ended: 2 });
  const idleShort = await mk("idle-short", { state: "collected", ended: 0.3 });
  const idleNewest = await mk("idle-newest", { state: "collected", ended: 0.2 });
  // Past its idle days, so it would go if a live box's volume could: its box is running as far as the launcher says.
  launcher.running.add("sbx-live-0");
  const live = await mk("live", { state: "running", ended: 5 });
  const volumesOf = async () => Object.fromEntries((await x.q("select id, volume from core.sandboxes")).map((r) => [r.id, r.volume]));
  const removed = () => removedVolumes(launcher);

  await retained(x);
  expect(removed()).toEqual([]);

  // A 400 GB disk reserves 40 GB. With 30 GB free it is short, and each removal frees 10 GB: the closed volumes go first (the
  // older close first), then the longest idle, and the pass stops at 1.5 x the reserve (60 GB) with the newest idle one kept.
  // The oldest closed volume is one Docker keeps (a container still mounts it): the pass goes on past it.
  launcher.inUse.add(closedOld);
  launcher.disk.free = 30e9;
  launcher.disk.each = 10e9;
  await retained(x);
  expect(removed()).toEqual([closedOld, closedNew, idleLong, idleShort]);
  const after = await volumesOf();
  expect(after["sbx-closed-old-0"]).toBe(closedOld);
  expect(after["sbx-idle-newest-0"]).toBe(idleNewest);
  expect(after["sbx-live-0"]).toBe(live);
  expect(launcher.disk.free).toBe(60e9);

  // Room again: nothing more goes, though a volume is still unreclaimed.
  await retained(x);
  expect(removed()).toHaveLength(4);

  // Short of room again, each removal now freeing too little to reach it: every volume is looked at, the one Docker keeps and the
  // newest idle one asked for, and the live box's never.
  launcher.disk.free = 30e9;
  launcher.disk.each = 1e9;
  await retained(x);
  expect(removed().slice(4)).toEqual([closedOld, idleNewest]);
  expect((await volumesOf())["sbx-live-0"]).toBe(live);
});

test("the branches a run uploaded and never published go when its volume is reclaimed, and not before", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  // A cached repository with a commit in the kernel's cache (under the world's data folder), and branches staged under two runs' boxes (`stagedRef`).
  const bare = join(dataDir, "git", "local", "demo.git");
  const git = (...args: string[]) => execFileSync("git", ["--git-dir", bare, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  execFileSync("git", ["init", "--bare", "-q", bare]);
  const commit = git("commit-tree", "-m", "x", git("mktree"));
  const a: AgentId = await x.agent("eng");
  const mk = async (name: string, endedDays: number) => {
    const task: TaskId = await x.task(a, { title: name });
    await x.settled(task);
    const volume = volumeOf(task);
    // The stale run's volume is one Docker keeps for now.
    if (name === "stale") launcher.inUse.add(volume);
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
  // While both volumes stand nothing goes; once the idle run's is reclaimed its branches go, the recent run's stay, and a retention after a lost one makes it up.
  await retained(x);
  expect(staged()).toHaveLength(4);
  launcher.inUse.clear();
  await retained(x);
  await retained(x);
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
    for (let i = 0; i < n; i++) await t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, queued_at, started_at, deadline_at) values ($1, $2, 'check', 'running', '{}', $3, $3, now() + interval '1 hour')", [x.ws, `bld-${String(i).padStart(2, "0")}`, old]);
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
  const volume = volumeOf(task);
  launcher.inUse.add(volume);
  await x.db.owner.tx(async (t) => {
    await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state, ended_at) values ($1, 'wi-old', $2, $3, 0, 1, 'wi-old', 'done', $4)", [x.ws, a, task, old]);
    await t.query("insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, volume, gen) values ($1, 'sbx-old', 'session', 'wi-old', $2, $3, 'collected', '{}', $4, $5, 1)", [x.ws, a, task, old, volume]);
  });
  const left = async () => (await x.q("select volume from core.sandboxes where id = 'sbx-old'")).map((r) => r.volume);
  // Docker keeps the volume: the record stays with it.
  await retained(x);
  expect(await left()).toEqual([volume]);
  launcher.inUse.delete(volume);
  // Once the volume is gone the record goes: not in the pass that removed the volume, which read the record's volume as still set.
  await retained(x);
  await retained(x);
  expect(await left()).toEqual([]);
  expect(launcher.calls.filter((c) => c.call.startsWith("DELETE /volumes/")).map((c) => c.call)).toEqual([`DELETE /volumes/${volume}`, `DELETE /volumes/${volume}`]);
});

test("retention removes the retired repo images and their records; one a container still uses stays for the next pass", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  await x.db.owner.tx(async (t) => {
    for (const [key, image, state] of [["k1", "aidenhq-repo/a:111", "ready"], ["k2", "aidenhq-repo/a:222", "ready"], ["k3", null, "failed"]] as const)
      await t.query(
        "insert into core.repo_images (workspace_id, repo, cache_key, image, base_image, state, built_at) values ($1, 'o/a', $2, $3, 'base', $4, case when $3::text is null then null else now() end)",
        [x.ws, key, image, state],
      );
  });
  launcher.inUse.add("aidenhq-repo/a:222");
  const left = async () => (await x.q("select cache_key from core.repo_images order by cache_key")).map((r) => r.cache_key);
  await retained(x);
  expect(await left()).toEqual(["k2"]);
  launcher.inUse.delete("aidenhq-repo/a:222");
  await retained(x);
  expect(await left()).toEqual([]);
  expect(launcher.calls.filter((c) => c.call.startsWith("DELETE /images/")).map((c) => decodeURIComponent(c.call))).toEqual(["DELETE /images/aidenhq-repo/a:111", "DELETE /images/aidenhq-repo/a:222", "DELETE /images/aidenhq-repo/a:222"]);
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
  // A check record retention deletes: it ended 15 days ago.
  await x.db.owner.tx((t) => t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, gen, ended_at) values ($1, 'chk-old', 'check', 'exited', '{}', 1, now() - interval '15 days')", [x.ws]));
  const release = Promise.withResolvers<void>();
  launcher.gate.purge = release.promise;
  launcher.calls.length = 0;
  const retained = x.core.sandbox?.retain();
  await until("retention holds the lock", async () => launcher.calls.some((c) => c.call.startsWith("DELETE /runs/chk-old")));
  await commit();
  // The box's own pass finds the lock held and does nothing.
  await x.core.sandbox?.pass();
  expect(launcher.calls.some((c) => c.call.startsWith("GET /runs/sbx-new"))).toBe(false);
  release.resolve();
  await retained;
  await until("the new box is looked at", async () => launcher.calls.some((c) => c.call.startsWith("GET /runs/sbx-new")));
});

// The EX44 backlog (2026-12-10): ~640 volumes a day against 25 an hour left ~1,280 finished tasks' volumes on disk. One retention
// takes every due volume, outside the launcher lock, so a box's pass is never held behind a slow removal.
test("retention reclaims every due volume at once, and a box's pass never waits on a removal", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  const commit = await tracked(x, 1);
  const [wi] = await x.q("select agent_id from core.work_items where id = 'wi-new'");
  const a = AgentId.parse(wi?.agent_id);
  const N = 30;
  const volumes: string[] = [];
  for (let i = 0; i < N; i++) {
    const task: TaskId = await x.task(a, { title: `old-${i}` });
    await x.settled(task);
    const volume = volumeOf(task);
    volumes.push(volume);
    await x.db.owner.tx(async (t) => {
      await t.query("update core.tasks set status = 'done', updated_at = now() - interval '2 days' where workspace_id = $1 and id = $2", [x.ws, task]);
      await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'open')", [x.ws, `wi-old-${i}`, a, task]);
      await t.query(
        "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen, removed_at) values ($1, $2, 'session', $3, $4, $5, 'collected', '{}', now() - interval '3 days', now() - interval '3 days', now() - interval '3 days', $6, 1, now())",
        [x.ws, `sbx-old-${i}`, `wi-old-${i}`, a, task, volume],
      );
    });
  }
  const release = Promise.withResolvers<void>();
  launcher.gate.volumes = release.promise;
  launcher.calls.length = 0;
  await x.core.sandbox?.retain();
  await until("a removal is under way", async () => launcher.calls.some((c) => c.call.startsWith("DELETE /volumes/")));
  // Held on its first removal, the reclaim keeps no lock a box's pass needs.
  await commit();
  await until("the new box is looked at", async () => launcher.calls.some((c) => c.call.startsWith("GET /runs/sbx-new")));
  release.resolve();
  await until("every due volume is gone", async () => (await x.q("select 1 from core.sandboxes where id like 'sbx-old-%' and volume is not null")).length === 0);
  expect(new Set(launcher.calls.filter((c) => c.call.startsWith("DELETE /volumes/")).map((c) => c.call.replace("DELETE /volumes/", "")))).toEqual(new Set(volumes));
});

test("retention drains every volume that is due, a batch at a time, not one batch an hour", async () => {
  const launcher = stubLauncher();
  const x = await setup(launcher);
  await tracked(x, 1);
  const [wi] = await x.q("select agent_id from core.work_items where id = 'wi-new'");
  const agent = AgentId.parse(wi?.agent_id);
  const N = 60;
  // Each task settled first: the engine's own write to a new task would move its close time past the backdated one.
  const tasks: TaskId[] = [];
  for (let i = 0; i < N; i++) {
    const task: TaskId = await x.task(agent, { title: `old ${i}` });
    await x.settled(task);
    tasks.push(task);
  }
  await x.db.owner.tx(async (t) => {
    for (let i = 0; i < N; i++) {
      const task = tasks[i];
      await t.query("update core.tasks set status = 'done', updated_at = now() - interval '2 days' where workspace_id = $1 and id = $2", [x.ws, task]);
      await t.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key, state) values ($1, $2, $3, $4, 0, 1, $2, 'open')", [x.ws, `wi-old-${i}`, agent, task]);
      await t.query(
        "insert into core.sandboxes (workspace_id, id, kind, work_item, agent_id, task_id, state, spec, ended_at, created_at, updated_at, volume, gen, removed_at) values ($1, $2, 'session', $3, $4, $5, 'collected', '{}', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days', $6, 1, now())",
        [x.ws, `sbx-old-${i}`, `wi-old-${i}`, agent, task, `vol-old-${i}`],
      );
    }
  });
  const gone = async () => Number((await x.q("select count(*)::int as n from core.sandboxes where volume is null and id like 'sbx-old-%'"))[0]?.n);
  await x.core.sandbox?.retain();
  await until("every due volume is reclaimed", async () => (await gone()) === N);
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
      ["chk-new", "check", "exited", null], ["chk-recent", "check", "exited", 30], ["chk-old", "check", "exited", 90], ["chk-bare", "check", "exited", 90], ["bld-old", "build", "exited", 90],
    ] as const)
      await t.query("insert into core.sandboxes (workspace_id, id, kind, state, spec, gen, ended_at, removed_at) values ($1, $2, $3, $4, '{}', 1, now(), now() - make_interval(mins => $5::int))", [x.ws, id, kind, state, removed]);
  });
  // Sessions: an agent's collected run, and retired coding sessions' rows of an open task and of one closed two hours ago.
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
  // A retired build's folder goes like a check's; a retired coding session of an open task keeps its folder (it may hold unpublished work).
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
  // A pass that finds the lock held by retention does nothing and the release kicks the next one, which can start after `pass` resolved.
  await until("the new box is reached and the second folder purged", async () => launcher.calls.some((c) => c.call.includes("sbx-new")) && launcher.calls.filter((c) => c.call.includes("purge=1")).length === 2);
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
