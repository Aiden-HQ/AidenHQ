import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { AppPort, AppSpec, AppStatus } from "../../launcher/protocol.ts";
import { keptPort } from "../fakes/app-port.ts";
import { appTokenSecret, identityKeys } from "../../src/modhost/index.ts";
import { HELD_APPS_MAX_AGE_MS } from "../../src/kinds/index.ts";
import { appImages, appsPart, BuildFailed, retireApps, type AppImages } from "../../src/apps/index.ts";
import type { GitCache } from "../../src/sandbox/index.ts";
import { replaceAsk } from "../../modules/apps-platform/src/main.ts";
import type { ReviewHook } from "../../src/writes/index.ts";
import { fixtures, hostWorld } from "../modhost-world.ts";
import { eventsBase, sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";

// Phase 3b Task 9, the run path: the real apps-platform module deploys, restarts and rolls back a local module's app on
// the deploy port, with its spec assembled by the kernel from the app's declaration and the vault.

const MODULES = join(import.meta.dir, "../../modules");
const RUN = join(fixtures, "apps-run");
// The deploys a watch on a build has filed (`waited`), once `n` of them have ended: each is filed in the background, whatever the engine holds.
const waitedDeploys = (a: { q: (sql: string, params?: unknown[]) => Promise<{ state: unknown }[]> }, n: number, since: Date) =>
  until(`${n} deploys filed by a build watch have ended`, async () => {
    const rows = await a.q("select state from core.writes where connection = 'apps' and tool = 'app_deploy' and args->>'waited' = 'true' and created_at > $1", [since]);
    return rows.length >= n && rows.every((r) => r.state !== "intent" && r.state !== "sending") ? true : undefined;
  }, 30_000);
// Writes filed in the background (a build watch's deploy, the pass's) that have not ended yet.
const filing = (a: { backgroundFilings(): Promise<void> }) => a.backgroundFilings();
// The build watch's poll in these worlds.
const WATCH_MS = 100;
const digest = (n: number) => `example.test/dash@sha256:${String(n).repeat(64).slice(0, 64)}`;

// The deploy port: records each start; an image in `bad` never answers healthy, one in `refused` is refused at start
// (the running generation stays, at its fixed address), one in `lost` starts but its answer is lost.
function fakePort() {
  const starts: { name: string; gen: number; spec: AppSpec }[] = [];
  const stops: [string, number][] = [];
  const bad = new Set<string>();
  // An image in `crashing` starts and exits at once, over and over: the deploy sees a crash loop, without waiting out its grace.
  const crashing = new Set<string>();
  const refused = new Set<string>();
  const lost = new Set<string>();
  const now = new Map<string, AppStatus>();
  // The launcher itself cannot answer a status read (Docker is down).
  const down = { on: false };
  const used = new Map<string, { cpu_pct: number; mem_bytes: number; mem_limit_bytes: number }>();
  // Lines the app wrote to its log since the last read.
  const logged: string[] = [];
  const port: AppPort = keptPort({
    async start(name, gen, spec) {
      const cur = now.get(name);
      if (cur && cur.gen > gen) throw new Error(`app ${name} is at generation ${cur.gen}`);
      if (refused.has(spec.image)) throw new Error(`docker refused ${spec.image}`);
      starts.push({ name, gen, spec });
      const crash = crashing.has(spec.image);
      const s: AppStatus = { gen, state: crash ? "exited" : "running", healthy: !bad.has(spec.image) && !crash, restarts: crash ? 4 : 0, exitCode: crash ? 1 : null, oom: false, address: `10.232.0.2:${spec.port}`, startedAt: new Date().toISOString() };
      now.set(name, s);
      if (lost.has(spec.image)) throw new Error("the launcher's answer was lost");
      return s;
    },
    async stop(name, gen) {
      stops.push([name, gen]);
    },
    async status(name) {
      if (down.on) throw new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock");
      return now.get(name) ?? null;
    },
    async logs(name, o) {
      return [[`${name} log`, o?.service, o?.tail].filter(Boolean).join(" "), ...logged].join("\n");
    },
    async stats() {
      return Object.fromEntries(used);
    },
  }, now, {
    // A kept generation whose image crashes crashes again when restored.
    restoreAs: (name, gen) => (crashing.has(starts.find((x) => x.name === name && x.gen === gen)?.spec.image ?? "") ? { state: "exited", healthy: false, restarts: 4, exitCode: 1 } : {}),
  });
  const reset = () => {
    for (const x of [starts, stops]) x.length = 0;
    for (const x of [bad, crashing, refused, lost, now, used]) x.clear();
    logged.length = 0;
    down.on = false;
  };
  return { port, starts, stops, bad, crashing, refused, lost, now, down, used, logged, reset };
}

// The fakes' branch head: a push moves it (as the code host's branch moves before it announces the move).
const branch = { head: "a".repeat(40) };

type RunOpts = { launcher?: boolean; images?: AppImages; review?: ReviewHook };
// What the tests of a world hand it, read by the fakes it was built with (its first boot is the only one).
type Use = { images: AppImages; review: ReviewHook | undefined };

// The default build: each image the next digest, at the branch's head.
function defaultImages(): AppImages {
  let built = 0;
  return {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    async image(_app, sha) {
      built++;
      return { image: digest(built), sha: sha ?? branch.head };
    },
  };
}

async function makeWorld(o: { launcher?: boolean; thirdParty?: string[] }) {
  branch.head = "a".repeat(40);
  const use: Use = { images: defaultImages(), review: undefined };
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-run-"));
  cpSync(join(RUN, "official"), official, { recursive: true });
  cpSync(join(MODULES, "apps-platform"), join(official, "apps-platform"), { recursive: true });
  const dataDir = mkdtempSync(join(tmpdir(), "ahq-apps-data-"));
  const fake = fakePort();
  // The world's one AppImages port, which answers as the images the running test chose.
  const images: AppImages = {
    state: (...a) => use.images.state(...a),
    keep: (...a) => use.images.keep(...a),
    commit: (...a) => use.images.commit(...a),
    image: (...a) => use.images.image(...a),
    get change() {
      return use.images.change?.bind(use.images);
    },
    get noAutoRollback() {
      return use.images.noAutoRollback?.bind(use.images);
    },
  } as AppImages;
  // With none chosen, the reviewer answers as the kernel's own default does when none is wired in.
  const review: ReviewHook = (...a) => (use.review ?? (async () => ({ decision: "escalate" as const, reason: "no reviewer is wired in this build" })))(...a);
  // The writes the kernel files for the platform in the background, until they end.
  const filings = new Set<Promise<unknown>>();
  const onFiling = (p: Promise<unknown>) => {
    const ended = p.then(() => undefined, () => undefined).finally(() => filings.delete(ended));
    filings.add(ended);
  };
  const w = await hostWorld({ review, livenessMs: 30_000, dirs: { official, local: join(RUN, "local"), ...(o.thirdParty ? { thirdParty: o.thirdParty } : {}) }, ...(o.launcher === false ? {} : { parts: { apps: appsPart }, apps: { port: fake.port, images, dataDir, toolsUrl: "http://gate:3130/apps/v1", watchMs: WATCH_MS, onFiling } }) });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  w.vault.put("apps/dash/DASH_SALT", "salt-value");
  // The scheduler's own minute tick would land at a wall-clock minute inside a test and re-arm what it waits on: `tick()` is the only tick here.
  await w.db.owner.pool.query("update core.module_ticks set next_at = now() + interval '1 day'");
  let n = 0;
  // The app builder's own write, through its grants, the write record and the executor, as any module write.
  const write = async (tool: string, args: Record<string, unknown>, as = { module: "apps-platform", agent: "app-maintainer" }) => {
    const r = await w.core.writes.moduleWrite(w.ws, { ...as, authority: "external", key: `t${n++}`, connection: "apps", tool, args });
    // A refusal the module documents as changing nothing is a failed write, in the module's words.
    if (r.kind === "failed") return { ok: false, error: r.error };
    if (r.kind !== "ok") throw new Error(`${tool}: ${JSON.stringify(r)}`);
    return r.result;
  };
  const read = async (tool: string, args: Record<string, unknown>, as = { module: "apps-platform", agent: "app-maintainer" }) => {
    const r = await w.host.readAs(as, { connection: "apps", tool, args }, "external");
    if (r.kind !== "ok") throw new Error(`${tool}: ${JSON.stringify(r)}`);
    return r.result;
  };
  // The platform's minute tick, as the scheduler delivers it: the effects it files.
  const tick = async () => {
    const r = await w.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: `tick-${n++}`, kind: "apps-platform.tick", body: { name: "previews" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(`tick: ${JSON.stringify(r)}`);
    return r.value as { kind: string; connection: string; tool: string; args: Record<string, unknown> }[];
  };
  // Each test starts from the setup's state: its own images and review, the launcher as it began, and no run left waiting from an earlier test.
  const autonomy0 = JSON.stringify(w.core.view.get(w.ws, "autonomy"));
  const reset = async () => {
    branch.head = "a".repeat(40);
    use.images = defaultImages();
    use.review = undefined;
    fake.reset();
    rmSync(join(dataDir, "held-apps.json"), { force: true });
    w.bodies.clear();
    await w.db.owner.pool.query("update core.modules set enabled = true where workspace_id = $1 and name in ('dash', 'pad')", [w.ws]);
    w.vault.put("apps/dash/DASH_SALT", "salt-value");
    await w.db.owner.pool.query("delete from core.settings where workspace_id = $1 and key = 'autonomy'", [w.ws]);
    await w.db.owner.pool.query("select pg_notify('core_settings', $1)", [w.ws]);
    await until("the autonomy setting is back to its default", async () => JSON.stringify(w.core.view.get(w.ws, "autonomy")) === autonomy0);
  };
  const events = (kind: string) => w.q("select * from events.log where kind = $1 and position > $2 order by position", [kind, eventsBase(self)]);
  const backgroundFilings = async () => {
    while (filings.size) await Promise.all([...filings]);
  };
  const self = { ...w, fake, dataDir, write, read, tick, events, reset, use, backgroundFilings };
  return self;
}
// No run left waiting from an earlier test.
const settle = async (w: Awaited<ReturnType<typeof makeWorld>>) => {
  await filing(w);
  const open = await w.q("select task_id, task_name, state from absurd.t_runs where state not in ('completed', 'failed', 'cancelled')");
  for (const r of open) await w.core.store.tx((tx) => w.core.engine.cancel(tx, String(r.task_id)));
};
const worlds = {
  plain: sharedWorld(() => makeWorld({}), (w) => w.reset(), { settle }),
  bare: sharedWorld(() => makeWorld({ launcher: false }), (w) => w.reset(), { single: true, settle }),
};
async function runWorld(o: RunOpts = {}) {
  const w = await (o.launcher === false ? worlds.bare : worlds.plain)();
  if (o.images) w.use.images = o.images;
  if (o.review) w.use.review = o.review;
  return w;
}

test("an app declared by a local module deploys with the spec the kernel assembles", async () => {
  const a = await runWorld();
  expect(await a.write("app_deploy", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 1, image: digest(1) });
  const [first] = a.fake.starts;
  if (!first) throw new Error("nothing started");
  const login = await a.host.apps.login("dash");
  const db = String((await a.q("select current_database() as d"))[0]?.d);
  expect(first).toEqual({
    name: "dash",
    gen: 1,
    spec: {
      image: digest(1),
      // The container side of health.url, not the host port.
      port: 8080,
      health: "/api/health?deep=1",
      limits: { memoryMb: 1024, cpus: 2, pids: 300 },
      stateful: true,
      startBy: expect.any(Number),
      env: { AIDENHQ_APP: "dash", AIDENHQ_TOOLS_URL: "http://gate:3130/apps/v1" },
      secrets: {
        DASH_SALT: "salt-value",
        DATABASE_URL: `postgres://${login}:${encodeURIComponent(await a.host.apps.password("dash"))}@postgres:5432/${db}`,
        AIDENHQ_APP_TOKEN: a.vault.vault.get(appTokenSecret("dash")) ?? "",
        // The gate's and the platform's public keys: the app verifies X-AidenHQ-Identity with them.
        AIDENHQ_IDENTITY_KEYS: identityKeys(a.vault.vault),
      },
    },
  });
  expect(first.spec.secrets.AIDENHQ_APP_TOKEN).toStartWith("ahqa_");
  // The gate reaches the generation that proved healthy.
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.2:8080", gen: 1 }]);
  expect(await a.events("app.deployed")).toHaveLength(1);
  expect(await a.read("app_status", { name: "dash" })).toMatchObject({ name: "dash", status: { gen: 1, healthy: true }, deploys: [{ gen: 1, image: digest(1), kind: "deploy", state: "healthy" }] });
  expect(await a.read("app_list", {})).toMatchObject([{ name: "dash", module: "dash", owner: "dash-bot", status: { gen: 1 } }, { name: "pad", owner: "pad-bot", status: null }]);
  expect(await a.read("app_logs", { name: "dash" })).toEqual({ log: "dash log" });

  // A restart is the same image at the next generation, with a fresh credential: the old one stops working once the new
  // generation is healthy.
  const before = a.vault.vault.get(appTokenSecret("dash"));
  expect(await a.write("app_restart", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 2 });
  expect(a.fake.starts[1]?.spec.image).toBe(digest(1));
  expect(a.fake.starts[1]?.spec.secrets.AIDENHQ_APP_TOKEN).not.toBe(before);
  expect(await a.host.apps.caller(undefined, before ?? "")).toBeUndefined();
}, 60_000);

test("a deploy whose image is still building deploys by itself once built, a newer ask wins, and a failed build raises an incident", async () => {
  const SHA = "c".repeat(40), LOCAL = `sha256:${"d".repeat(64)}`;
  let phase: "building" | "ready" | "failed" = "building";
  const kept: string[][] = [];
  const images: AppImages = {
    async image(_app, sha, o) {
      if (phase === "failed" && o?.retry === false) throw new BuildFailed("app dash's image didn't build: npm ci failed");
      return phase === "ready" ? { image: LOCAL, sha: sha ?? SHA } : { building: true, sha: sha ?? SHA };
    },
    commit: async (_app, sha) => sha ?? SHA,
    state: async () => ({ state: phase }),
    keep: async (_name, keep) => void kept.push(keep),
  };
  const a = await runWorld({ images });
  expect(await a.write("app_deploy", { name: "dash", grace_sec: 30 })).toMatchObject({ ok: true, app: "dash", building: true, sha: SHA });
  expect(a.fake.starts).toHaveLength(0);
  // A tick while it builds re-arms the kernel's watch, and nothing starts.
  expect(await a.tick()).toEqual([]);
  expect(a.fake.starts).toHaveLength(0);
  // Built: the kernel files the deploy as the app builder; it runs the built image, by its id, with the asked grace, and keeps it.
  phase = "ready";
  await until("the built image deployed", async () => a.fake.starts.length === 1 && (await a.events("app.deployed")).length === 1, 30_000);
  expect(a.fake.starts[0]?.spec.image).toBe(LOCAL);
  expect(kept).toEqual([[LOCAL]]);
  expect((await a.db.owner.pool.query('select app from "mod_apps_platform".pending_deploys')).rows).toEqual([]);

  // An older ask whose build ends after a newer deploy never deploys over it.
  phase = "building";
  const since = new Date();
  expect(await a.write("app_deploy", { name: "dash", sha: "e".repeat(40) })).toMatchObject({ building: true });
  expect(await a.write("app_deploy", { name: "dash", image: `example.test/dash@sha256:${"9".repeat(64)}` })).toMatchObject({ ok: true, gen: 2 });
  phase = "ready";
  await waitedDeploys(a, 1, since);
  expect(a.fake.starts).toHaveLength(2);

  // A build that fails: its incident, once, and nothing deploys.
  phase = "building";
  expect(await a.write("app_deploy", { name: "dash", sha: "f".repeat(40) })).toMatchObject({ building: true });
  phase = "failed";
  await until("the build's incident", async () => ((await a.events("app.incident")).length === 1 ? true : undefined), 30_000);
  expect(JSON.stringify((await a.events("app.incident"))[0])).toContain("build_failed");
  expect(a.fake.starts).toHaveLength(2);
}, 90_000);

test("a built deploy that finds the app busy waits for the next tick, then deploys", async () => {
  let phase: "building" | "ready" = "building";
  const LOCAL = `sha256:${"e".repeat(64)}`;
  const images: AppImages = {
    image: async (_app, sha) => (phase === "ready" ? { image: LOCAL, sha: sha ?? "c".repeat(40) } : { building: true, sha: sha ?? "c".repeat(40) }),
    commit: async (_app, sha) => sha ?? "c".repeat(40),
    state: async () => ({ state: phase }),
    keep: async () => undefined,
  };
  const a = await runWorld({ images });
  const since = new Date();
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ building: true });
  // Another operation holds the app.
  await a.db.owner.pool.query("insert into \"mod_apps_platform\".ops (app) values ('dash')");
  phase = "ready";
  await until("the busy deploy re-armed for the tick", async () => ((await a.db.owner.pool.query('select tries from "mod_apps_platform".pending_deploys')).rows[0]?.tries === 2 ? true : undefined), 30_000);
  // Not filed again until a tick: no loop while the app stays busy (a loop would file again within a few watch periods).
  await waitedDeploys(a, 1, since);
  await Bun.sleep(5 * WATCH_MS);
  expect((await a.db.owner.pool.query('select tries from "mod_apps_platform".pending_deploys')).rows).toEqual([{ tries: 2 }]);
  await a.db.owner.pool.query("delete from \"mod_apps_platform\".ops where app = 'dash'");
  await a.tick();
  await until("the deploy once the app is free", async () => (a.fake.starts.length === 1 ? true : undefined), 30_000);
  expect(a.fake.starts[0]?.spec.image).toBe(LOCAL);
}, 90_000);

test("a pinned deploy a restart cut off before its hand-off is handed by the tick and deploys once built, never held for the owner a second time", async () => {
  const LOCAL = `sha256:${"f".repeat(64)}`;
  const images: AppImages = {
    image: async (_app, sha) => ({ image: LOCAL, sha: sha ?? "d".repeat(40) }),
    commit: async (_app, sha) => sha ?? "d".repeat(40),
    state: async () => ({ state: "ready" }),
    keep: async () => undefined,
  };
  const a = await runWorld({ images });
  // Autonomy off: the ask itself went through it; its continuation is not held again.
  await a.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'autonomy', $2) on conflict (workspace_id, key) do update set value = excluded.value", [a.ws, JSON.stringify("off")]);
  // As the call left it: the commit pinned, never handed, its call long over.
  await a.db.owner.pool.query("insert into \"mod_apps_platform\".pending_deploys (app, req, sha, since) values ('dash', $2, $1, now() - interval '7 minutes')", ["d".repeat(40), crypto.randomUUID()]);
  await a.tick();
  await until("the cut-off deploy once built", async () => (a.fake.starts.length === 1 ? true : undefined), 30_000);
  expect(a.fake.starts[0]?.spec.image).toBe(LOCAL);
}, 60_000);

test("an agent that may not act on an app never touches its waiting deploy", async () => {
  const images: AppImages = { image: async (_app, sha) => ({ building: true, sha: sha ?? "c".repeat(40) }), commit: async (_app, sha) => sha ?? "c".repeat(40), state: async () => ({ state: "building" }), keep: async () => undefined };
  const a = await runWorld({ images });
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ building: true });
  const asked = (await a.db.owner.pool.query('select req from "mod_apps_platform".pending_deploys')).rows;
  expect(asked).toHaveLength(1);
  const r = await a.core.writes.moduleWrite(a.ws, { module: "pad", agent: "pad-bot", authority: "external", key: "intruder", connection: "apps", tool: "app_deploy", args: { name: "dash" } });
  expect(JSON.stringify(r)).toMatch(/owner|refus|grant/);
  expect((await a.db.owner.pool.query('select req from "mod_apps_platform".pending_deploys')).rows).toEqual(asked);
}, 60_000);

test("a deploy that never answers healthy restores the generation it replaced, and rollback runs the image before, each with the compose settings it was built with", async () => {
  // Each build's compose file says what its container runs (its environment beside the platform's own values, its command).
  let built = 0;
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    async image(_app, sha) {
      built++;
      return { image: digest(built), sha: sha ?? branch.head, run: { env: { BUILD: String(built) }, command: ["serve", String(built)] } };
    },
  };
  const a = await runWorld({ images });
  await a.write("app_deploy", { name: "dash" });
  await a.write("app_deploy", { name: "dash" });
  const serving = a.vault.vault.get(appTokenSecret("dash")) ?? "";
  a.fake.bad.add(digest(3));
  const r = await a.write("app_deploy", { name: "dash", grace_sec: 1 });
  expect(r).toMatchObject({ ok: false, gen: 3, restored: true, detail: expect.stringContaining("generation 2 serves again") });
  // No image runs again: the kept generation itself comes back, at its address, under its own credential.
  expect(a.fake.starts.map((s) => [s.gen, s.spec.image, s.spec.command?.[1], s.spec.env.BUILD, s.spec.env.AIDENHQ_APP])).toEqual([[1, digest(1), "1", "1", "dash"], [2, digest(2), "2", "2", "dash"], [3, digest(3), "3", "3", "dash"]]);
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.2:8080", gen: 2 }]);
  expect(await a.host.apps.caller(undefined, serving)).toMatchObject({ app: "dash" });
  expect(await a.host.apps.caller(undefined, a.fake.starts[2]?.spec.secrets.AIDENHQ_APP_TOKEN ?? "")).toBeUndefined();
  // A call outside an agent's run (as here, and as an auto-deploy or the owner's press) has nobody reading its answer: the app's
  // agent hears of it as an incident. (An agent's own call reads it in the answer instead.)
  expect((await a.events("app.incident")).map((e) => e.body)).toEqual([expect.objectContaining({ app: "dash" })]);
  expect(await a.write("app_rollback", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 4, image: digest(1) });
  expect(await a.write("app_restart", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 5 });
  expect(a.fake.starts.slice(3).map((s) => [s.gen, s.spec.image, s.spec.command])).toEqual([[4, digest(1), ["serve", "1"]], [5, digest(1), ["serve", "1"]]]);
  // A failed deploy whose replaced generation doesn't come back healthy either (the failed start may have changed its data): the fix
  // goes forward, and an incident opens.
  a.fake.crashing.add(digest(1));
  const pinned = `example.test/dash@sha256:${"f".repeat(64)}`;
  a.fake.crashing.add(pinned);
  expect(await a.write("app_deploy", { name: "dash", image: pinned, grace_sec: 1 })).toMatchObject({ ok: false, gen: 6, restored: true, detail: expect.stringContaining("the fix goes forward") });
  expect(await mod(a, "select kind, detail from <m>.incidents where closed_at is null")).toEqual([{ kind: "deploy_failed", detail: expect.stringContaining("the fix goes forward") }]);
}, 60_000);

test("a multi-service app starts every service with its image and settings, is probed where health.url names, and a restart and rollbacks bring back the whole generation", async () => {
  // Each build: the web service (the main one, serving on 3000), a health listener named `app` (dash's health.url host) and a
  // pulled cache, pinned by digest. Every image of the kept generations survives the prune.
  let built = 0;
  const local = (c: string, n: number) => `sha256:${c.repeat(63)}${n}`;
  const kept: string[][] = [];
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), commit: async (_app, sha) => sha ?? branch.head,
    keep: async (_name, keep) => void kept.push(keep),
    async image(_app, sha) {
      built++;
      return {
        image: local("a", built), sha: sha ?? branch.head,
        run: { env: { BUILD: String(built) }, port: 3000, service: "web", services: [{ name: "app", image: local("b", built), env: { ROLE: "health" }, command: ["health", String(built)] }, { name: "cache", image: `redis@sha256:${"c".repeat(64)}`, env: {}, restart: "on-failure", volumes: [{ name: "cache", target: "/data" }] }] },
      };
    },
  };
  const a = await runWorld({ images });
  await a.write("app_deploy", { name: "dash" });
  const [first] = a.fake.starts;
  expect(first?.spec).toMatchObject({
    image: local("a", 1), port: 3000, health: "/api/health?deep=1", healthPort: 8080, healthService: "app", service: "web",
    env: { BUILD: "1", AIDENHQ_APP: "dash", AIDENHQ_TOOLS_URL: "http://gate:3130/apps/v1" },
    services: [
      { name: "app", image: local("b", 1), env: { ROLE: "health", AIDENHQ_APP: "dash", AIDENHQ_TOOLS_URL: "http://gate:3130/apps/v1" }, command: ["health", "1"] },
      { name: "cache", image: `redis@sha256:${"c".repeat(64)}`, env: { AIDENHQ_APP: "dash", AIDENHQ_TOOLS_URL: "http://gate:3130/apps/v1" }, restart: "on-failure", volumes: [{ name: "cache", target: "/data" }] },
    ],
  });
  await a.write("app_deploy", { name: "dash" });
  a.fake.crashing.add(local("a", 3));
  // The whole kept generation comes back.
  expect(await a.write("app_deploy", { name: "dash", grace_sec: 1 })).toMatchObject({ ok: false, gen: 3, restored: true, detail: expect.stringContaining("generation 2 serves again") });
  expect(await a.write("app_rollback", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 4, image: local("a", 1) });
  expect(await a.write("app_restart", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 5 });
  // Each generation ran its own build's services, exactly: the rollback and restart build 1's.
  expect(a.fake.starts.map((x) => [x.gen, x.spec.image, x.spec.services?.[0]?.image, x.spec.services?.[0]?.command?.[1]])).toEqual([
    [1, local("a", 1), local("b", 1), "1"], [2, local("a", 2), local("b", 2), "2"], [3, local("a", 3), local("b", 3), "3"],
    [4, local("a", 1), local("b", 1), "1"], [5, local("a", 1), local("b", 1), "1"],
  ]);
  // The prune after the restart keeps the serving generation's images and its rollback target's, every service's.
  expect(new Set(kept.at(-1))).toEqual(new Set([local("a", 1), local("b", 1), local("a", 2), local("b", 2)]));
  // app_logs names one service, or reads them all.
  expect(await a.read("app_logs", { name: "dash", service: "cache", tail: 20 })).toEqual({ log: "dash log cache 20" });
}, 60_000);

test("a failed generation leaves the serving credential and route in place, and a second operation on the same app is busy", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  const serving = a.vault.vault.get(appTokenSecret("dash")) ?? "";
  a.fake.crashing.add(digest(2));
  expect(await a.write("app_deploy", { name: "dash", grace_sec: 1 })).toMatchObject({ ok: false, gen: 2, restored: true });
  // Generation 1 serves again under its own credential; the failed generation's never answers.
  expect(await a.host.apps.caller(undefined, serving)).toMatchObject({ app: "dash" });
  expect(await a.host.apps.caller(undefined, a.fake.starts[1]?.spec.secrets.AIDENHQ_APP_TOKEN ?? "")).toBeUndefined();
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.2:8080", gen: 1 }]);
  // A replacement the launcher refuses leaves the serving generation running and routed (its address is fixed).
  a.fake.refused.add(digest(5));
  // A start that never ran replaced nothing: no restore, no incident.
  const incidents = (await a.events("app.incident")).length;
  expect(await a.write("app_deploy", { name: "dash", image: digest(5) })).toEqual({ ok: false, app: "dash", gen: 3, detail: `docker refused ${digest(5)}` });
  expect(await a.events("app.incident")).toHaveLength(incidents);
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.2:8080", gen: 1 }]);
  expect(await a.host.apps.caller(undefined, serving)).toMatchObject({ app: "dash" });
  // A start whose answer was lost after the cutover is judged and routed like any other.
  a.fake.refused.clear();
  a.fake.lost.add(digest(6));
  expect(await a.write("app_deploy", { name: "dash", image: digest(6) })).toEqual({ ok: true, app: "dash", gen: 4, image: digest(6) });
  expect(await a.q("select gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ gen: 4 }]);
  expect(await a.host.apps.caller(undefined, serving)).toBeUndefined();
  // An operation already running on the app (its claim is fresh) turns the next one away before anything starts.
  await a.db.owner.pool.query("insert into \"mod_apps_platform\".ops (app) values ('dash')");
  const starts = a.fake.starts.length;
  expect(await a.write("app_restart", { name: "dash" })).toEqual({ ok: false, error: expect.stringMatching(/^another deploy, restart or rollback of dash is running.*"busy":true/) });
  expect(a.fake.starts).toHaveLength(starts);
}, 60_000);

test("a missing secret or a disabled app starts nothing, a switched-off app stops, and only the apps platform runs apps", async () => {
  const a = await runWorld();
  a.vault.vault.remove("apps/dash/DASH_SALT");
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ ok: false, detail: expect.stringContaining("secret DASH_SALT is not set") });
  expect(a.fake.starts).toEqual([]);
  a.vault.put("apps/dash/DASH_SALT", "salt-value");
  await a.db.owner.pool.query("update core.modules set enabled = false where workspace_id = $1 and name = 'dash'", [a.ws]);
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ ok: false, detail: expect.stringContaining("no enabled app dash") });
  expect(a.fake.starts).toEqual([]);
  // A running app whose module is switched off is stopped and leaves the gate (its data kept).
  await a.db.owner.pool.query("update core.modules set enabled = true where workspace_id = $1 and name = 'dash'", [a.ws]);
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update core.modules set enabled = false where workspace_id = $1 and name = 'dash'", [a.ws]);
  await retireApps({ ws: a.ws, store: a.db.owner, port: a.fake.port });
  // Generation 1 was the refused start above (it never ran, so nothing stopped it).
  expect(a.fake.stops).toEqual([["dash", 2]]);
  expect(await a.q("select address from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: null }]);
  // apps_host is product-only.
  const r = parseManifest({ protocol: 2, version: "1.0.0", core: "^2.0.0", name: "m", title: "M", description: "A module.", apps_host: true }, "local");
  expect(r.ok ? [] : r.errors).toEqual(["apps_host: true is on the product-only list (PRODUCT_ONLY): only an official module may declare it, so remove it"]);
}, 60_000);

test("an agent reads every app, acts only on the apps it owns, and an app only on itself", async () => {
  const a = await runWorld();
  const dashBot = { module: "dash", agent: "dash-bot" };
  // No health path: proven by staying up through its grace (shortened here).
  expect(await a.write("app_deploy", { name: "pad", grace_sec: 1 })).toMatchObject({ ok: true, app: "pad" });
  // A failed build's incident carries its output, which may be the app's own configuration: only a caller that may act on the app reads it.
  const buildLog = "npm ci failed: DASH_SALT=private-value";
  await mod(a, "insert into <m>.incidents (app, kind, detail) values ('pad', 'build_failed', $1)", [buildLog]);
  const starts = a.fake.starts.length;
  // dash-bot holds every read and operational grant here, but pad is pad-bot's: reads work, operations are refused.
  expect(await a.write("app_restart", { name: "pad" }, dashBot)).toMatchObject({ ok: false, detail: expect.stringContaining("only app pad's owner (pad-bot)") });
  expect(await a.read("app_status", { name: "pad" }, dashBot)).toMatchObject({ name: "pad", status: { gen: 1 }, deploys: [{ gen: 1, kind: "deploy" }] });
  expect(await a.read("app_status", { name: "dash" }, dashBot)).toMatchObject({ name: "dash" });
  expect(await a.write("app_deploy", { name: "pad", image: digest(1) }, dashBot)).toMatchObject({ ok: false, detail: expect.stringContaining("only app pad's owner (pad-bot)") });
  await expect(a.read("app_logs", { name: "pad" }, dashBot)).rejects.toThrow("only app pad's owner (pad-bot)");
  // A granted reader lists every app, with owner and operational details only on the app it may act on.
  const listed = await a.read("app_list", {}, dashBot);
  if (!Array.isArray(listed)) throw new Error("no list");
  expect(listed.map((r: { name?: string }) => r.name)).toEqual(["dash", "pad"]);
  expect(listed.some((r: { not_listed?: number }) => r.not_listed !== undefined)).toBe(false);
  expect(listed.find((r: { name?: string }) => r.name === "dash")).toMatchObject({ owner: "dash-bot", calls: { apps: ["app_list"] } });
  const pad = listed.find((r: { name?: string }) => r.name === "pad");
  expect(pad).toMatchObject({ module: "dash", description: expect.any(String), status: { gen: 1 }, last: { gen: 1, kind: "deploy" } });
  expect(pad).not.toHaveProperty("owner");
  expect(pad).not.toHaveProperty("calls");
  expect(pad).not.toHaveProperty("actions");
  const padIncident = pad?.incident;
  expect(padIncident).toMatchObject({ kind: "build_failed", at: expect.any(String) });
  expect(padIncident?.detail).toContain("build failed");
  expect(padIncident?.detail).not.toContain("DASH_SALT");
  // A caller that may act on pad (here the apps platform's own agent) still reads the incident's raw detail.
  const all = await a.read("app_list", {});
  if (!Array.isArray(all)) throw new Error("no list");
  expect(all.find((r: { name?: string }) => r.name === "pad")).toMatchObject({ incident: { kind: "build_failed", detail: buildLog } });
  // A write filed for an app (an app's own call) acts on that app alone.
  const asApp = await a.core.writes.moduleWrite(a.ws, { ...dashBot, authority: "external", key: "app-call", connection: "apps", tool: "app_restart", args: { name: "pad" }, app: { name: "dash", live: async () => undefined } });
  expect(asApp).toMatchObject({ kind: "ok", result: { ok: false, detail: expect.stringContaining("app dash acts only on itself") } });
  expect(a.fake.starts).toHaveLength(starts);
}, 60_000);

test("an install with no deploy port answers a deploy without starting anything", async () => {
  const a = await runWorld({ launcher: false });
  expect(await a.write("app_deploy", { name: "dash", image: digest(1) })).toMatchObject({ ok: false, app: "dash", detail: expect.stringContaining("apps.actionable") });
  expect(a.fake.starts).toEqual([]);
}, 60_000);

test("the owner's own page lists, reads and deploys every app, never as an agent, and a member's key reaches nothing", async () => {
  const a = await runWorld();
  // The Board's page route: a read through the host's owner path, a write as the owner's own press (record, executor, receipt).
  const press = (tool: string, args: Record<string, unknown>, key: string) => a.core.writes.ownerWrite(a.ws, { connection: "apps", tool, args, user: a.ownerId, key });
  const deployed = await press("app_deploy", { name: "dash" }, "press-1");
  expect(deployed).toMatchObject({ kind: "ok", result: { ok: true, app: "dash", gen: 1 } });
  // The same press again answers the recorded outcome and starts nothing.
  expect(await press("app_deploy", { name: "dash" }, "press-1")).toEqual(deployed);
  expect(a.fake.starts).toHaveLength(1);
  const listed = await a.host.readOwner({ connection: "apps", tool: "app_list", args: {} });
  // Each row carries what the module declares for the page's Details (calls here), and no address while nothing shares or exposes it.
  expect(listed).toMatchObject({ kind: "ok", result: [{ name: "dash", owner: "dash-bot", description: expect.any(String), calls: { apps: ["app_list"] }, status: { gen: 1 } }, { name: "pad", owner: "pad-bot", status: null }] });
  if (listed.kind !== "ok" || !Array.isArray(listed.result)) throw new Error("no list");
  expect(listed.result.map((r: { url?: string }) => r.url)).toEqual([undefined, undefined]);
  expect(await a.host.readOwner({ connection: "apps", tool: "app_status", args: { name: "pad" } })).toMatchObject({ kind: "ok", result: { name: "pad", status: null } });
  expect(await a.host.readOwner({ connection: "apps", tool: "app_logs", args: { name: "dash" } })).toMatchObject({ kind: "ok", result: { log: "dash log" } });
  expect(await press("app_restart", { name: "dash" }, "press-2")).toMatchObject({ kind: "ok", result: { ok: true, gen: 2 } });
  // An agent reads every app, but still acts only on what it owns: the owner's reach is not an agent's.
  expect(await a.read("app_status", { name: "pad" }, { module: "dash", agent: "dash-bot" })).toMatchObject({ name: "pad", status: null });
  expect(await a.write("app_restart", { name: "pad" }, { module: "dash", agent: "dash-bot" })).toMatchObject({ ok: false, detail: expect.stringContaining("only app pad's owner (pad-bot)") });
}, 60_000);

// The periodic health tick (apps-platform `health`): an outage of a running app opens one incident, a healthy look closes it, and a
// look that could not be made (the launcher or Docker is down) is the platform's fault, never an unhealthy app.
test("the health tick opens one incident per outage, closes it when the app answers again, and treats a failed look as the platform's fault", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  // The tick's subscriber answers the calls it owes; the kernel runs each as the module's own write, as here.
  const tick = async () => {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(++n), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    const all = z.array(z.object({ kind: z.literal("call"), tool: z.string(), args: z.record(z.string(), z.unknown()) })).parse(r.value);
    for (const c of all) await a.write(c.tool, c.args);
    const owed = all.filter(work);
    expect(owed.every((c) => typeof c.args.gen === "number")).toBe(true);
    return owed;
  };
  let n = 0;
  const incidents = async () => (await a.db.owner.pool.query('select kind, closed_at is not null as closed from "mod_apps_platform".incidents order by id')).rows;
  const ago = (minutes: number) => a.db.owner.pool.query(`update "mod_apps_platform".deploys set at = now() - interval '${minutes} minutes'`);
  const status = () => a.fake.now.get("dash") ?? (() => { throw new Error("dash is not running"); })();
  const set = (change: Partial<AppStatus>) => a.fake.now.set("dash", { ...status(), ...change });
  // Inside its grace the app is not judged.
  set({ healthy: false });
  await tick();
  expect(await incidents()).toEqual([]);
  await ago(10);
  set({ healthy: true });
  await tick();
  expect(await incidents()).toEqual([]);
  // Running but not answering: one incident, and a second look joins it instead of opening another.
  set({ healthy: false });
  await tick();
  await tick();
  expect(await incidents()).toEqual([{ kind: "unhealthy", closed: false }]);
  expect(await a.events("app.incident")).toHaveLength(1);
  // The event reaches the consumer and starts the app builder's incident routine (not just an appended event).
  const routineTask = await until("the app-incident routine to start a task", async () => (await a.q("select t.id from core.tasks t join core.agents g on g.id = t.assignee_agent_id where g.key = 'app-maintainer' and t.title ilike '%incident%'"))[0]);
  expect(routineTask).toBeDefined();
  // The container went down meanwhile: still the same incident.
  set({ state: "exited", exitCode: 1 });
  await tick();
  expect(await a.events("app.incident")).toHaveLength(1);
  // A look that could not be made opens nothing and closes nothing.
  a.fake.down.on = true;
  await tick();
  expect(await incidents()).toEqual([{ kind: "unhealthy", closed: false }]);
  a.fake.down.on = false;
  // It answers again: the incident closes; a later outage is a new one.
  set({ state: "running", healthy: true, exitCode: null });
  await tick();
  expect(await incidents()).toEqual([{ kind: "unhealthy", closed: true }]);
  set({ state: "exited", healthy: false });
  await tick();
  expect(await incidents()).toEqual([{ kind: "unhealthy", closed: true }, { kind: "exited", closed: false }]);
  expect(await a.events("app.incident")).toHaveLength(2);
  // A healthy deploy is the fix: it closes whatever incident is open.
  set({ state: "running", healthy: true });
  await a.write("app_deploy", { name: "dash" });
  expect((await incidents()).map((i) => i.closed)).toEqual([true, true]);
  // A container that is gone altogether is an outage too (the launcher answered: nothing runs).
  await ago(10);
  a.fake.now.delete("dash");
  await tick();
  expect((await incidents()).at(-1)).toEqual({ kind: "exited", closed: false });
  expect(await a.events("app.incident")).toHaveLength(3);
}, 60_000);

// The reconcile pass and the post-deploy watch ride the health tick: the look's calls are filed as the module's own writes, as
// here; the pass's deploys, rollbacks and raises the kernel files itself in the background (`apps.file`), awaited here.
async function healthTicks(a: Awaited<ReturnType<typeof runWorld>>) {
  let n = 1000;
  const seen = new Set<string>();
  // Only the pass files these: a deploy carrying a token, a rollback, a raise of a build that never ran.
  const filings = () =>
    a.q(
      `select id, tool, args, state from core.writes where workspace_id = $1 and connection = 'apps'
         and (args ? 'auto' or tool = 'app_rollback' or (tool = 'app_incident' and args->>'kind' = 'build_failed')) order by created_at`,
      [a.ws],
    );
  return async () => {
    for (const w of await filings()) seen.add(String(w.id));
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(++n), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    const calls = z.array(z.object({ kind: z.string(), tool: z.string().optional(), args: z.record(z.string(), z.unknown()).optional() }).loose()).parse(r.value).filter((c) => c.kind === "call");
    for (const c of calls) await a.write(c.tool ?? "", c.args ?? {});
    // The background filings: each is started before the module's call returns, so waiting for the ones under way is all there is.
    await a.backgroundFilings();
    const rows = (await filings()).filter((w) => !seen.has(String(w.id)));
    for (const w of rows) seen.add(String(w.id));
    // The pass's ask token is its own secret: shown here only as present.
    // A look's note that the Apps page should read again is not the pass's work.
    const work = calls.filter((c) => c.args?.kind !== "changed");
    return [...work.map((c) => ({ tool: c.tool, args: c.args })), ...rows.map((w) => ({ tool: String(w.tool), args: w.args as Record<string, unknown> }))].map((c) =>
      c.tool === "app_deploy" && typeof c.args?.auto === "string" ? { ...c, args: { ...c.args, auto: "token" } } : c,
    );
  };
}
// A handler's returned `apps-platform.due` is the ask for the work pass: it reaches `on_previews`, which reconciles and files the deploys.
const workPass = async (a: Awaited<ReturnType<typeof runWorld>>, r: { ok?: unknown; value?: unknown }): Promise<unknown[]> => {
  const emits = (Array.isArray(r.value) ? r.value : []).filter((e): e is { position: string; kind: string } => typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "emit");
  for (const e of emits) await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: `due-${e.position}-${Math.random()}`, kind: "apps-platform.due", body: null }] }, 30_000);
  return emits;
};
// A push records the ask and wakes the work pass one event later: that pass files the deploys owed (no wait for the minute's tick).
const pushed = async (a: Awaited<ReturnType<typeof runWorld>>, position: number, sha: string, ref = "refs/heads/main") => {
  if (ref === "refs/heads/main") branch.head = sha;
  const ids = async () => (await a.q("select id from core.writes where workspace_id = $1 and connection = 'apps' and args ? 'auto'", [a.ws])).map((w) => String(w.id));
  const before = new Set(await ids());
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_github", { events: [{ position: String(position), kind: "push", body: { resource: "Example-Org/Dash", data: { ref, before: "0".repeat(40), after: sha } } }] }, 30_000);
  if (!("ok" in r)) throw new Error(`push: ${JSON.stringify(r)}`);
  await workPass(a, r);
  await a.backgroundFilings();
  return (await ids()).filter((id) => !before.has(id)).map(() => ({ tool: "app_deploy", args: { name: "dash", auto: "token" } }));
};
// The kernel incidents the platform raised (lane H's marked tasks), oldest first.
const raised = (a: Awaited<ReturnType<typeof runWorld>>) =>
  a.q(
    `select t.title, t.status, t.body from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
     where t.workspace_id = $1 and m.marker like 'incident:apps-platform|%' order by t.number`,
    [a.ws],
  ).then((rs) => rs.map((r) => ({ title: String(r.title), status: String(r.status), body: String(r.body) })));
// A look's own note that the Apps page should read again (`app_incident` kind changed) is not what a test of the pass counts.
const work = (c: { args?: Record<string, unknown> }) => c.args?.kind !== "changed";
const mod = (a: Awaited<ReturnType<typeof runWorld>>, sql: string, params: unknown[] = []) => a.db.owner.pool.query(sql.replaceAll("<m>", '"mod_apps_platform"'), params).then((r) => r.rows);

test("an app deploys itself once declared and whenever its branch moves; a commit that never gets running is tried three times, then raised once and left until a new commit", async () => {
  const failing = new Set<string>();
  let built = 0;
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    async image(_app, sha) {
      if (sha && failing.has(sha)) throw new BuildFailed(`the build of ${sha.slice(0, 12)} failed`);
      built++;
      return { image: digest(built), sha: sha ?? branch.head };
    },
  };
  const a = await runWorld({ images });
  const tick = await healthTicks(a);
  // A stateful app gets no first deploy, even with auto_deploy on (legacy): dash waits. Made stateless, its first deploy is filed once.
  await a.q(`update core.apps set decl = decl || '{"auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  expect(await tick()).toEqual([]);
  await a.q(`update core.apps set decl = decl || '{"stateful": false}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  expect(await tick()).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect(await mod(a, "select sha, auto from <m>.deploys order by gen")).toEqual([{ sha: "a".repeat(40), auto: true }]);
  expect(await tick()).toEqual([]);
  // A deploy naming a token that is not the pass's current ask touches nothing; one asked plainly is never the pass's own.
  expect(await a.write("app_deploy", { name: "dash", sha: "a".repeat(40), auto: "guess" })).toMatchObject({ ok: false, superseded: true });
  await a.write("app_deploy", { name: "dash", sha: "a".repeat(40) });
  expect((await mod(a, "select auto from <m>.deploys order by gen desc limit 1"))[0]?.auto).toBe(false);
  // A move of its branch deploys the new head at once; a move of another branch, or of another repository, is not its.
  const deploy = { tool: "app_deploy", args: { name: "dash", auto: "token" } };
  expect(await pushed(a, 2001, "b".repeat(40), "refs/heads/feature")).toEqual([]);
  expect(await tick()).toEqual([]);
  expect(await pushed(a, 2002, "b".repeat(40))).toEqual([deploy]);
  expect(await tick()).toEqual([]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("b".repeat(40));
  // A commit that never builds: tried at the push, then again at each tick, three tries in all (legacy's cap), then one incident.
  failing.add("c".repeat(40));
  expect(await pushed(a, 2003, "c".repeat(40))).toEqual([deploy]);
  for (let i = 1; i <= 3; i++) {
    if (i > 1) expect(await tick()).toEqual([deploy]);
    // Each failed build counts against the ask, raising nothing itself.
    expect(await mod(a, "select tries from <m>.auto_deploys")).toEqual([{ tries: i }]);
    expect(await mod(a, "select kind from <m>.incidents where closed_at is null")).toEqual([]);
  }
  // After the third failure the pass raises it once and files no more retries of that commit.
  expect((await tick()).map((c) => c.tool)).toEqual(["app_incident"]);
  expect(await mod(a, "select kind from <m>.incidents where closed_at is null")).toEqual([{ kind: "build_failed" }]);
  for (let i = 0; i < 3; i++) {
    expect(await tick()).toEqual([]);
    expect(await mod(a, "select tries from <m>.auto_deploys")).toEqual([{ tries: 3 }]);
  }
  // A move deploys the branch's head as it is then; an older move delivered late never replaces a newer one.
  expect(await pushed(a, 2004, "d".repeat(40))).toEqual([deploy]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("d".repeat(40));
  expect(await pushed(a, 1999, "e".repeat(40))).toEqual([]);
  branch.head = "d".repeat(40);
  expect(await tick()).toEqual([]);
  // A branch reset to a commit that ran before deploys nothing (legacy: that commit's deploys settle it); one reset to a commit
  // that never ran is deployed.
  expect(await pushed(a, 2006, "b".repeat(40))).toEqual([]);
  expect(await mod(a, "select sha from <m>.auto_deploys")).toEqual([]);
  expect(await tick()).toEqual([]);
  expect(await pushed(a, 2007, "f".repeat(40))).toEqual([deploy]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("f".repeat(40));
}, 120_000);

test("a first deploy that failed three times starts over when the branch moves, whatever the app's auto_deploy", async () => {
  const failing = new Set<string>(["a".repeat(40)]);
  let built = 0;
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    async image(_app, sha) {
      if (sha && failing.has(sha)) throw new BuildFailed(`the build of ${sha.slice(0, 12)} failed`);
      built++;
      return { image: digest(built), sha: sha ?? branch.head };
    },
  };
  const a = await runWorld({ images });
  const tick = await healthTicks(a);
  await a.q(`update core.apps set decl = decl || '{"stateful": false}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  const deploy = { tool: "app_deploy", args: { name: "dash", auto: "token" } };
  for (let i = 1; i <= 3; i++) expect(await tick()).toEqual([deploy]);
  expect((await tick()).map((c) => c.tool)).toEqual(["app_incident"]);
  expect(await tick()).toEqual([]);
  // The fix is pushed: the first deploy is tried again, on the new head.
  expect(await pushed(a, 3001, "b".repeat(40))).toEqual([deploy]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("b".repeat(40));
}, 120_000);

test("an auto-deploy whose build a newer push overtook never goes live, and its waiting ask holds nothing up", async () => {
  const a = await runWorld();
  await a.q(`update core.apps set decl = decl || '{"auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  // A's build outlasted its call: its ask waits, carrying the token of an ask the newer push replaced.
  const req = crypto.randomUUID();
  await mod(a, "insert into <m>.pending_deploys (app, req, sha, auto, handed) values ('dash', $1, $2, 'old-token', true)", [req, "a".repeat(40)]);
  expect(await pushed(a, 4001, "b".repeat(40))).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("b".repeat(40));
  // A's build ends: its deploy is told a newer one runs instead.
  expect(await a.write("app_deploy", { name: "dash", sha: "a".repeat(40), waited: true, req })).toMatchObject({ ok: false, superseded: true });
  expect(a.fake.starts).toHaveLength(1);
}, 120_000);

test("both code hosts' branch moves are subscribed, and a deploy under way never settles the ask it serves", async () => {
  const a = await runWorld();
  // The change feed's push rides its PR subscription; the local code host's merge has its own (the event's connection).
  const subs = await a.q("select handler, filter from core.subscriptions where owner_kind = 'module' and module = 'apps-platform' and handler in ('on_github', 'on_push') order by handler");
  expect(subs).toEqual([
    { handler: "on_github", filter: expect.objectContaining({ connection: "github", kind: expect.arrayContaining(["push"]) }) },
    { handler: "on_push", filter: expect.objectContaining({ connection: "codehost_local", kind: ["push"] }) },
  ]);
  // The ask they emit is delivered to the work pass.
  const [work] = await a.q("select filter from core.subscriptions where owner_kind = 'module' and module = 'apps-platform' and handler = 'on_previews'");
  expect(work?.filter).toEqual(expect.objectContaining({ kind: expect.arrayContaining(["apps-platform.due"]) }));
  await a.q(`update core.apps set decl = decl || '{"auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  // Another operation holds the app: the push's ask waits (the pass files nothing for a busy app).
  await mod(a, "insert into <m>.ops (app) values ('dash')");
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_push", { events: [{ position: "7", kind: "push", body: { resource: "example-org/dash", data: { ref: "refs/heads/main", before: "0".repeat(40), after: "c".repeat(40) } } }] }, 30_000);
  // The handler only records the ask and emits the due event (no outbound call); the work pass files nothing for a busy app.
  expect("ok" in r && r.value).toEqual([{ position: "7", kind: "emit", event: "apps-platform.due", body: {} }]);
  expect("ok" in r && (await workPass(a, r))).toHaveLength(1);
  const ask = () => mod(a, "select sha from <m>.auto_deploys where app = 'dash'");
  expect(await ask()).toEqual([{ sha: "c".repeat(40) }]);
  // A generation of that commit still starting is a deploy under way: the ask stays for the deploy to mark as the pass's own.
  await mod(a, "update <m>.auto_deploys set filed_at = now() - interval '7 minutes'");
  await mod(a, "insert into <m>.deploys (app, gen, image, sha, kind, state) values ('dash', 9, $1, $2, 'deploy', 'starting')", [digest(9), "c".repeat(40)]);
  const tick = await healthTicks(a);
  expect(await tick()).toEqual([]);
  expect(await ask()).toEqual([{ sha: "c".repeat(40) }]);
  // The same commit announced again leaves its ask; a newer head's ask, then a reset to the commit still starting, ends the newer one.
  const push = (position: number, sha: string) => a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_push", { events: [{ position: String(position), kind: "push", body: { resource: "example-org/dash", data: { ref: "refs/heads/main", before: "0".repeat(40), after: sha } } }] }, 30_000);
  await push(8, "c".repeat(40));
  expect(await ask()).toEqual([{ sha: "c".repeat(40) }]);
  await push(9, "d".repeat(40));
  expect(await ask()).toEqual([{ sha: "d".repeat(40) }]);
  await push(10, "c".repeat(40));
  expect(await ask()).toEqual([]);
}, 120_000);

test("a first deploy that has not landed after half an hour raises one kernel incident, since no app incident can open for an app with no record", async () => {
  const a = await runWorld();
  await a.q(`update core.apps set decl = decl || '{"stateful": false}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  // A claim keeps the pass from filing the deploy: the ask is made and waits.
  await mod(a, "insert into <m>.ops (app) values ('dash')");
  const tick = (position: number) => a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(position), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
  await tick(2001);
  expect(await raised(a)).toEqual([]);
  expect(await mod(a, "select sha from <m>.auto_deploys where app = 'dash'")).toEqual([{ sha: null }]);
  await mod(a, "update <m>.auto_deploys set asked_at = now() - interval '40 minutes'");
  await tick(2002);
  await tick(2003);
  expect(await raised(a)).toEqual([expect.objectContaining({ title: "App first deploy stalled: dash", status: "open" })]);
}, 120_000);

test("a healthy auto-deploy that fails three looks over five minutes is rolled back, marked, and raised; a stateful app or a No-Auto-Rollback commit is only raised", async () => {
  const optOut = new Set<string>();
  let built = 0;
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    noAutoRollback: async (_app, sha) => optOut.has(sha),
    async image(_app, sha) {
      built++;
      return { image: digest(built), sha: sha ?? branch.head };
    },
  };
  const a = await runWorld({ images });
  const tick = await healthTicks(a);
  await a.q(`update core.apps set decl = decl || '{"stateful": false}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  await tick();
  await pushed(a, 3001, "b".repeat(40));
  await tick();
  expect(await mod(a, "select gen, sha, state, auto from <m>.deploys order by gen")).toEqual([
    { gen: 1, sha: "a".repeat(40), state: "healthy", auto: true },
    { gen: 2, sha: "b".repeat(40), state: "healthy", auto: true },
  ]);
  await mod(a, "update <m>.deploys set at = now() - interval '2 minutes'");
  const dash = () => a.fake.now.get("dash") ?? (() => { throw new Error("dash is not running"); })();
  a.fake.now.set("dash", { ...dash(), healthy: false });
  // Three failing looks, the first five minutes back: the watch files the rollback once.
  expect((await tick()).map((c) => c.tool)).toEqual(["app_incident"]);
  expect(await tick()).toEqual([]);
  await mod(a, "update <m>.watch_streaks set first = now() - interval '6 minutes'");
  expect(await tick()).toEqual([{ tool: "app_rollback", args: { name: "dash", gen: 2, watch: true } }]);
  expect(await mod(a, "select gen, state from <m>.deploys order by gen")).toEqual([{ gen: 1, state: "healthy" }, { gen: 2, state: "rolled_back" }, { gen: 3, state: "healthy" }]);
  expect(await mod(a, "select kind from <m>.incidents where closed_at is null")).toEqual([{ kind: "rolled_back" }]);
  expect(a.fake.now.get("dash")?.gen).toBe(3);
  // A rollback asked for a generation no longer serving does nothing (a fix that landed since is never undone).
  expect(await a.write("app_rollback", { name: "dash", gen: 2 })).toMatchObject({ ok: false, error: expect.stringContaining("no longer serves generation 2") });
  // The rolled-back commit is no rollback target, and the watch does not act on the rollback.
  a.fake.now.set("dash", { ...dash(), healthy: false });
  await mod(a, "update <m>.deploys set at = now() - interval '2 minutes'");
  for (let i = 0; i < 3; i++) expect((await tick()).map((c) => c.tool)).not.toContain("app_rollback");
  // A fix deploys healthy and closes the incident; a commit carrying the trailer is watched but never rolled back.
  a.fake.now.set("dash", { ...dash(), healthy: true });
  optOut.add("c".repeat(40));
  await pushed(a, 3002, "c".repeat(40));
  await tick();
  expect(await mod(a, "select kind from <m>.incidents where closed_at is null")).toEqual([]);
  expect((await mod(a, "select no_auto_rollback from <m>.deploys order by gen desc limit 1"))[0]?.no_auto_rollback).toBe(true);
  await mod(a, "update <m>.deploys set at = now() - interval '2 minutes'");
  a.fake.now.set("dash", { ...dash(), healthy: false });
  for (let i = 0; i < 3; i++) {
    expect((await tick()).map((c) => c.tool)).not.toContain("app_rollback");
    await mod(a, "update <m>.watch_streaks set first = now() - interval '6 minutes'");
  }
}, 120_000);

test("an incident open half an hour, or an app's third in a day, and an app near its memory limit each raise one kernel incident, closed by the recovery a look sees", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  let n = 100;
  const tick = async () => {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(++n), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    const owed = z.array(z.object({ kind: z.string(), tool: z.string().optional(), args: z.record(z.string(), z.unknown()).optional() }).loose()).parse(r.value);
    for (const c of owed) if (c.kind === "call" && c.tool && c.args) await a.write(c.tool, c.args);
  };
  // App status shows the app's CPU and memory now.
  a.fake.used.set("dash", { cpu_pct: 3.5, mem_bytes: 100, mem_limit_bytes: 1000 });
  expect(await a.read("app_status", { name: "dash" })).toMatchObject({ status: { stats: { cpu_pct: 3.5, mem_bytes: 100 } } });
  // An incident just opened is the app builder's alone.
  const dash = a.fake.now.get("dash");
  if (!dash) throw new Error("dash is not running");
  a.fake.now.set("dash", { ...dash, healthy: false });
  await tick();
  expect(await raised(a)).toEqual([]);
  // Open half an hour: one kernel incident, once.
  await a.db.owner.pool.query("update \"mod_apps_platform\".incidents set opened_at = now() - interval '31 minutes'");
  await tick();
  await tick();
  expect(await raised(a)).toEqual([{ title: "App incident: dash (unhealthy)", status: "open", body: expect.stringContaining("open 31 minutes") }]);
  // Healthy again: the app's incident closes, and with it the kernel's.
  a.fake.now.set("dash", { ...dash, healthy: true });
  await tick();
  await tick();
  expect((await raised(a)).map((t) => t.status)).toEqual(["done"]);
  // A third incident in a day is escalated on the look after it opens, as a new one.
  a.fake.now.set("dash", { ...dash, healthy: false });
  await tick();
  a.fake.now.set("dash", { ...dash, healthy: true });
  await tick();
  a.fake.now.set("dash", { ...dash, healthy: false });
  await tick();
  await tick();
  expect((await raised(a)).map((t) => [t.title, t.status])).toEqual([["App incident: dash (unhealthy)", "done"], ["App incident: dash (unhealthy)", "open"]]);
  // Over 90% of its memory limit: one incident while it stays over.
  a.fake.used.set("dash", { cpu_pct: 1, mem_bytes: 950, mem_limit_bytes: 1000 });
  await tick();
  await tick();
  expect((await raised(a)).map((t) => t.title).slice(2)).toEqual(["App resources: dash is using 95% of its memory limit"]);
}, 60_000);

test("an outage seen before a redeploy, or one whose event was never published, is handled as the app now stands", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const incidents = async () => (await a.db.owner.pool.query('select kind, published, closed_at is not null as closed from "mod_apps_platform".incidents order by id')).rows;
  // The write the tick queued for generation 1 runs after the app was redeployed (generation 2): that look is stale, nothing opens.
  await a.write("app_deploy", { name: "dash" });
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "health check failing", gen: 1 })).toEqual({ opened: false });
  expect(await incidents()).toEqual([]);
  // A deploy claim that is fresh keeps the app out of the look; one that is long stale does not.
  await a.db.owner.pool.query("insert into \"mod_apps_platform\".ops (app, since) values ('dash', now())");
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "x", gen: 2 })).toEqual({ opened: false });
  await a.db.owner.pool.query("update \"mod_apps_platform\".ops set since = now() - interval '1 hour'");
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "health check failing", gen: 2 })).toEqual({ opened: true });
  expect(await incidents()).toEqual([{ kind: "unhealthy", published: true, closed: false }]);
  // An incident row whose event was never appended is published by the next look, once, under the same event id.
  await a.db.owner.pool.query("update \"mod_apps_platform\".incidents set published = false");
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "again", gen: 2 })).toEqual({ opened: false });
  expect(await a.events("app.incident")).toHaveLength(1);
  expect(await incidents()).toEqual([{ kind: "unhealthy", published: true, closed: false }]);
  // A restart that proves healthy ends a failed deploy's incident, so the next outage wakes the maintainer again.
  await a.db.owner.pool.query("update \"mod_apps_platform\".incidents set kind = 'deploy_failed'");
  await a.write("app_restart", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: "90", kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
  expect("ok" in r && Array.isArray(r.value) && r.value.filter(work)).toEqual([]);
  expect((await incidents()).map((i) => i.closed)).toEqual([true]);
}, 60_000);

test("a platform fault with no incident open opens none: every app reads unknown", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  a.fake.down.on = true;
  for (let i = 1; i <= 2; i++) {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(i), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    expect("ok" in r && Array.isArray(r.value) && r.value.filter(work)).toEqual([]);
  }
  expect((await a.db.owner.pool.query('select 1 from "mod_apps_platform".incidents')).rowCount).toBe(0);
  expect(await a.events("app.incident")).toHaveLength(0);
}, 60_000);

test("a health tick delivered again answers with the calls it first owed, not a list shrunk by what already ran", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const dash = a.fake.now.get("dash");
  if (!dash) throw new Error("dash is not running");
  a.fake.now.set("dash", { ...dash, healthy: false });
  const raw = () => a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: "7", kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
  const first = await raw();
  if (!("ok" in first)) throw new Error(JSON.stringify(first));
  const owed = z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()) })).parse(first.value);
  expect(owed.filter(work)).toHaveLength(1);
  for (const c of owed) await a.write(c.tool, c.args);
  // Its incident is open and published now, which would leave a fresh look with nothing to say.
  const second = await raw();
  expect("ok" in second && second.value).toEqual(first.value);
}, 60_000);

test("an app with no health path is judged by staying up: restarted between two looks is a crash loop, and the incident shows on app_list", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "pad", grace_sec: 1 });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  let n = 0;
  const tick = async () => {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(++n), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    for (const c of z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()) })).parse(r.value)) await a.write(c.tool, c.args);
  };
  const pad = () => a.fake.now.get("pad") ?? (() => { throw new Error("pad is not running"); })();
  await tick();
  expect(await a.events("app.incident")).toHaveLength(0);
  a.fake.now.set("pad", { ...pad(), restarts: pad().restarts + 3 });
  await tick();
  expect(await a.events("app.incident")).toHaveLength(1);
  const listed = z.array(z.object({ name: z.string(), incident: z.object({ kind: z.string() }).optional() }).loose()).parse(await a.read("app_list", {}));
  expect(listed.find((x) => x.name === "pad")?.incident?.kind).toBe("unhealthy");
  expect(listed.find((x) => x.name === "dash")?.incident).toBeUndefined();
  // No further restarts: the next look finds it steady, and the incident closes.
  await tick();
  expect((await a.db.owner.pool.query('select closed_at is not null as closed from "mod_apps_platform".incidents')).rows).toEqual([{ closed: true }]);
}, 60_000);

test("an app an update holds down is not judged while an exited app it does not hold is; once the marker clears the outage is raised", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.write("app_deploy", { name: "pad", grace_sec: 1 });
  await a.db.owner.pool.query(`update "mod_apps_platform".deploys set at = now() - interval '10 minutes'`);
  const tick = await healthTicks(a);
  await tick();
  const before = (await a.events("app.incident")).length;
  // The updater stops both app boxes and records dash as held: only pad is judged.
  writeFileSync(join(a.dataDir, "held-apps.json"), JSON.stringify({ at: Date.now(), apps: ["dash"] }));
  a.fake.now.delete("dash");
  a.fake.now.delete("pad");
  await tick();
  expect(await mod(a, "select app, kind, closed_at is not null as closed from <m>.incidents order by id")).toEqual([{ app: "pad", kind: "exited", closed: false }]);
  expect(await a.events("app.incident")).toHaveLength(before + 1);
  // dash keeps the last real look the Apps page shows, and opens no rollback watch.
  expect(await mod(a, "select app, state, healthy from <m>.health_seen order by app")).toEqual([
    { app: "dash", state: "running", healthy: true },
    { app: "pad", state: "missing", healthy: false },
  ]);
  expect(await mod(a, "select app from <m>.watch_streaks")).toEqual([]);
  // The update ends and the marker goes: dash's own outage is judged again.
  rmSync(join(a.dataDir, "held-apps.json"), { force: true });
  await tick();
  expect(await mod(a, "select app, kind, closed_at is not null as closed from <m>.incidents order by id")).toEqual([
    { app: "pad", kind: "exited", closed: false },
    { app: "dash", kind: "exited", closed: false },
  ]);
  expect(await a.events("app.incident")).toHaveLength(before + 2);
}, 60_000);

test("a held-apps marker older than an update can run is ignored: an updater that died hides no outage", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query(`update "mod_apps_platform".deploys set at = now() - interval '10 minutes'`);
  const tick = await healthTicks(a);
  await tick();
  const before = (await a.events("app.incident")).length;
  writeFileSync(join(a.dataDir, "held-apps.json"), JSON.stringify({ at: Date.now() - HELD_APPS_MAX_AGE_MS - 1, apps: ["dash"] }));
  a.fake.now.delete("dash");
  await tick();
  expect(await a.events("app.incident")).toHaveLength(before + 1);
}, 60_000);

test("an app the update started back is held through its own startup grace, then judged once it passes", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query(`update "mod_apps_platform".deploys set at = now() - interval '10 minutes'`);
  const tick = await healthTicks(a);
  await tick();
  const before = (await a.events("app.incident")).length;
  // The updater brought dash back and recorded when: its old deploy's grace has expired, but it is still starting up.
  writeFileSync(join(a.dataDir, "held-apps.json"), JSON.stringify({ at: Date.now(), apps: [], started: { at: Date.now(), apps: ["dash"] } }));
  a.fake.now.delete("dash");
  await tick();
  expect(await a.events("app.incident")).toHaveLength(before);
  // Past its startup grace the box is judged again: a real outage is not hidden.
  writeFileSync(join(a.dataDir, "held-apps.json"), JSON.stringify({ at: Date.now(), apps: [], started: { at: Date.now() - 61_000, apps: ["dash"] } }));
  await tick();
  expect(await a.events("app.incident")).toHaveLength(before + 1);
  expect(await mod(a, "select app, kind from <m>.incidents order by id")).toEqual([{ app: "dash", kind: "exited" }]);
}, 60_000);

test("after a refused deploy the generation still in service is the one judged", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  const serving = a.fake.now.get("dash");
  if (!serving) throw new Error("dash is not running");
  // Generation 2 is recorded failed (its image never started) while generation 1 keeps serving.
  await a.db.owner.pool.query("insert into \"mod_apps_platform\".deploys (app, gen, image, kind, state) values ('dash', 2, 'x', 'deploy', 'failed')");
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  a.fake.now.set("dash", { ...serving, healthy: false });
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: "5", kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
  expect("ok" in r && Array.isArray(r.value) ? r.value.filter(work).length : -1).toBe(1);
}, 60_000);

test("a stateful app's deploy by an agent is the reviewed one: the hook pins the commit and the change, a migration is labelled; its rollback is the owner's", async () => {
  const change = { diff: "diff --git a/src/app.ts b/src/app.ts\n+x\n", truncated: false, subject: "Add the\u0007 ledger\nsecond line" };
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    change: async () => change,
    async image(_app, sha) {
      return { image: digest(1), sha: sha ?? branch.head };
    },
  };
  const a = await runWorld({ images });
  const as = { module: "apps-platform", agent: "app-maintainer" };
  // A task held by a live attempt of the app builder, as the loop runs one.
  const agent = String((await a.q("select id from core.agents where workspace_id = $1 and key = 'app-maintainer'", [a.ws]))[0]?.id);
  const task = String((await a.q("insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), 'deploy', $2, '{\"kind\":\"system\"}', 'owner') returning id", [a.ws, agent]))[0]?.id);
  await a.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'w-1', $2, $3, 0, 1, 'w-1')", [a.ws, agent, task]);
  await a.q("insert into core.pending (workspace_id, agent_id, task_id, revision, item, live_run) values ($1, $2, $3, 1, 'w-1', 'run-1')", [a.ws, agent, task]);
  await a.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-1', $2, $3, 'run-1', 'w-1', 'owner', 1)", [a.ws, agent, task]);
  const ref = { ws: a.ws, agent, task, attempt: "run-1", fence: 1, authority: "owner" };
  const hook = async (tool: string, args: Record<string, unknown>) => {
    const r = await a.host.workers.invoke("apps-platform", "hook:args", { connection: "apps", tool, args }, 30_000, { by: as });
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    return r.value as { args?: Record<string, unknown>; refuse?: string } | undefined;
  };
  // Other tools are left alone.
  expect(await hook("app_deploy", { name: "dash" })).toBeNull();
  // The pinned commit, what the reviewer reads, and the commit's subject as one clean line.
  const pinned = await hook("app_deploy_stateful", { name: "dash" });
  expect(pinned?.args).toMatchObject({ name: "dash", sha: "a".repeat(40), migration: false, changes_since: null, diff: change.diff, commit_subject_written_by_the_app_author: "Add the ledger second line" });
  // A migration, schema or .sql file in the diff says so; a diff too large to review is refused.
  change.diff = "diff --git a/migrations/002.sql b/migrations/002.sql\n+create table t (id int);\n";
  expect((await hook("app_deploy_stateful", { name: "dash", sha: "b".repeat(40) }))?.args).toMatchObject({ sha: "b".repeat(40), migration: true });
  change.truncated = true;
  expect((await hook("app_deploy_stateful", { name: "dash" }))?.refuse).toContain("too large");
  change.truncated = false;
  // An agent's app_deploy of a stateful app is told to use the reviewed tool, and its rollback is the owner's; no attempt (the Board's
  // owner, the pass's own filings) deploys as before.
  const call = (tool: string, args: Record<string, unknown>, o: { ref?: unknown } = {}) =>
    a.host.workers.invoke("apps-platform", `tool:apps.${tool}`, args, 300_000, { by: as, bound: { connection: "apps", account: "default" }, ...(o.ref ? { ref: o.ref as never } : {}) });
  expect(await call("app_deploy", { name: "dash" }, { ref })).toMatchObject({ ok: true, value: { ok: false, detail: expect.stringContaining("use app_deploy_stateful") } });
  expect(a.fake.starts).toHaveLength(0);
  expect(await call("app_rollback", { name: "dash" }, { ref })).toMatchObject({ ok: true, value: { ok: false, detail: expect.stringContaining("rollback needs the owner's approval") } });
  expect(await call("app_deploy_stateful", { name: "dash", sha: "a".repeat(40) }, { ref })).toMatchObject({ ok: true, value: { ok: true, app: "dash", gen: 1 } });
  // Already running and healthy: nothing to deploy.
  expect((await hook("app_deploy_stateful", { name: "dash", sha: "a".repeat(40) }))?.refuse).toContain("already runs");
  expect(await call("app_deploy", { name: "dash", sha: "a".repeat(40) })).toMatchObject({ ok: true, value: { ok: true } });
}, 120_000);

test("an agent's stateful deploy goes through the reviewer with the pinned diff; a rejection starts nothing, an approval deploys", async () => {
  const seen: { tool: string; args: Record<string, unknown> }[] = [];
  let verdict: "approve" | "reject" = "reject";
  const review: ReviewHook = async (r) => (seen.push({ tool: r.write.tool, args: r.write.args as Record<string, unknown> }), { decision: verdict, reason: "read the change" });
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    change: async () => ({ diff: "diff --git a/migrations/003.sql b/migrations/003.sql\n+alter table t add column c int;\n", truncated: false, subject: "Add c" }),
    async image(_app, sha) {
      return { image: digest(1), sha: sha ?? branch.head };
    },
  };
  const a = await runWorld({ images, review });
  const agent = String((await a.q("select id from core.agents where workspace_id = $1 and key = 'app-maintainer'", [a.ws]))[0]?.id);
  const results: unknown[] = [];
  a.bodies.set(agent, async (at) => {
    results.push(await at.tool("deploy", { connection: "apps", tool: "app_deploy_stateful", args: { name: "dash" } }));
    return {};
  });
  const task = await a.task(agent as never);
  await a.settled(task);
  // The reviewer read the exact commit, the migration label and the diff; its rejection stopped the deploy.
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ tool: "app_deploy_stateful", args: { name: "dash", sha: "a".repeat(40), migration: true, diff: expect.stringContaining("migrations/003.sql") } });
  expect(a.fake.starts).toHaveLength(0);
  // Approved, the same deploy runs.
  verdict = "approve";
  const task2 = await a.task(agent as never);
  await a.settled(task2);
  expect(seen).toHaveLength(2);
  expect(a.fake.starts).toHaveLength(1);
}, 120_000);

test("a deploy of what already serves, unchanged, is a no-op; a changed secret deploys; a restart still restarts", async () => {
  const images: AppImages = { state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head, image: async (_app, sha) => ({ image: digest(1), sha: sha ?? branch.head }) };
  const a = await runWorld({ images });
  expect(await a.write("app_deploy", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 1, image: digest(1) });
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ ok: true, gen: 1, unchanged: true });
  expect(a.fake.starts).toHaveLength(1);
  // The settings it runs with include its secrets: a changed one is a change.
  a.vault.put("apps/dash/DASH_SALT", "another-salt");
  expect(await a.write("app_deploy", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 2, image: digest(1) });
  expect(a.fake.starts[1]?.spec.secrets.DASH_SALT).toBe("another-salt");
  expect(await a.write("app_restart", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 3 });
  // Not serving healthy: the same image deploys again.
  const s = a.fake.now.get("dash");
  if (!s) throw new Error("dash is not running");
  a.fake.now.set("dash", { ...s, healthy: false });
  expect(await a.write("app_deploy", { name: "dash", grace_sec: 1 })).toMatchObject({ gen: 4 });
}, 60_000);

test("a build whose own step fails spends an auto-deploy's tries at once: raised on the next pass, not retried", async () => {
  let builds = 0;
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    async image(_app, sha) {
      builds++;
      if (sha === "c".repeat(40)) throw new BuildFailed("app dash's image didn't build: a step exited 1", true);
      return { image: digest(builds), sha: sha ?? branch.head };
    },
  };
  const a = await runWorld({ images });
  await a.q(`update core.apps set decl = decl || '{"auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  const tick = await healthTicks(a);
  expect(await pushed(a, 5001, "c".repeat(40))).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect(await mod(a, "select tries from <m>.auto_deploys")).toEqual([{ tries: 3 }]);
  expect((await tick()).map((c) => c.tool)).toEqual(["app_incident"]);
  expect(await tick()).toEqual([]);
  expect(builds).toBe(1);
}, 60_000);

test("an app whose health path keeps answering while its container restarts is an incident: the restart count is watched for every app", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const tick = await healthTicks(a);
  await tick();
  const s = a.fake.now.get("dash");
  if (!s) throw new Error("dash is not running");
  // Healthy at every look, yet restarted twice since the last one: a crash loop the health path hides.
  a.fake.now.set("dash", { ...s, restarts: s.restarts + 2 });
  await tick();
  expect(await mod(a, "select kind, detail from <m>.incidents where closed_at is null")).toEqual([{ kind: "unhealthy", detail: expect.stringContaining("restarted since the last look") }]);
}, 60_000);

test("an app's database login carries the platform's limits, and a query a limit stopped raises one incident for the app's agent", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  const login = await a.host.apps.login("dash");
  const [role] = await a.q("select rolconfig from pg_roles where rolname = $1", [login]);
  expect(role?.rolconfig).toEqual(expect.arrayContaining(["statement_timeout=60s", "transaction_timeout=120s", "idle_in_transaction_session_timeout=60s", "temp_file_limit=1GB", "work_mem=16MB", "max_parallel_workers_per_gather=0", "jit=off"]));
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const tick = await healthTicks(a);
  const before = (await raised(a)).length;
  await tick();
  expect(await raised(a)).toHaveLength(before);
  a.fake.logged.push("error: canceling statement due to statement timeout <script>");
  await tick();
  await tick();
  expect((await raised(a)).slice(before)).toEqual([expect.objectContaining({ title: "App query stopped by a database limit: dash", status: "open", body: expect.stringContaining("canceling statement due to statement timeout  script") })]);
}, 60_000);

test("an auto-deploy that fails and is restored is never silent: the app's agent gets an incident", async () => {
  const a = await runWorld();
  await a.write("app_deploy", { name: "dash" });
  await a.q(`update core.apps set decl = decl || '{"auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  a.fake.crashing.add(digest(2));
  expect(await pushed(a, 6001, "c".repeat(40))).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect(await a.q("select gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ gen: 1 }]);
  expect(await mod(a, "select kind from <m>.incidents where closed_at is null")).toEqual([{ kind: "deploy_failed" }]);
  // The restored generation then stops answering: that outage is what is open now, not the update's note that it serves.
  await a.db.owner.pool.query("update \"mod_apps_platform\".deploys set at = now() - interval '10 minutes'");
  const s = a.fake.now.get("dash");
  if (!s) throw new Error("dash is not running");
  a.fake.now.set("dash", { ...s, healthy: false });
  const tick = await healthTicks(a);
  await tick();
  expect(await mod(a, "select kind from <m>.incidents where closed_at is null")).toEqual([{ kind: "unhealthy" }]);
}, 60_000);

test("an agent's deploy that outlasts its call wakes its task once, when the waited deploy ends; a failed one ends the wait too", async () => {
  const LOCAL = `sha256:${"d".repeat(64)}`;
  let phase: "building" | "ready" | "failed" = "building";
  const images: AppImages = {
    state: async () => ({ state: phase }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    change: async () => ({ diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n", truncated: false, subject: "Change" }),
    async image(_app, sha, o) {
      if (phase === "failed" && o?.retry === false) throw new BuildFailed("app dash's image didn't build: npm ci failed");
      return phase === "ready" ? { image: LOCAL, sha: sha ?? branch.head } : { building: true, sha: sha ?? branch.head };
    },
  };
  const a = await runWorld({ images, review: async () => ({ decision: "approve", reason: "read the change" }) });
  const agent = String((await a.q("select id from core.agents where workspace_id = $1 and key = 'app-maintainer'", [a.ws]))[0]?.id);
  const results: unknown[] = [];
  const woken: string[] = [];
  a.bodies.set(agent, async (at) => {
    const ended = at.inputs.map((i) => i.body).filter((b): b is { kind: string; outcome: string } => typeof b === "object" && b !== null && "kind" in b && b.kind === "wait.ended" && "outcome" in b && typeof b.outcome === "string");
    if (ended.length) return woken.push(...ended.map((b) => b.outcome)), {};
    results.push(await at.tool("deploy", { connection: "apps", tool: "app_deploy_stateful", args: { name: "dash", sha: next } }));
    return {};
  });
  let next = "a".repeat(40);
  const task = await a.task(agent as never);
  await a.settled(task);
  expect(results[0]).toMatchObject({ kind: "ok", result: { building: true } });
  expect(await a.q("select 1 from core.fact_waits where workspace_id = $1 and task_id = $2 and source = 'apps-platform' and ended_at is null", [a.ws, task])).toHaveLength(1);
  // Built: the kernel files the waited deploy; its end wakes the task once, with the outcome.
  phase = "ready";
  await until("the task woken by the deploy's end", async () => (woken.length === 1 ? true : undefined), 30_000);
  expect(woken).toHaveLength(1);
  expect(woken[0]).toContain("deployed");
  expect(await a.q("select 1 from core.fact_waits where workspace_id = $1 and ended_at is null", [a.ws])).toHaveLength(0);

  // A build that fails ends the wait as well, at the point its incident is decided.
  phase = "building";
  next = "f".repeat(40);
  const task2 = await a.task(agent as never);
  await a.settled(task2);
  phase = "failed";
  await until("the task woken by the failed deploy's end", async () => (woken.length === 2 ? true : undefined), 30_000);
  expect(woken).toHaveLength(2);
  expect(woken[1]).toContain("did not run");
}, 120_000);

// The newer ask's statement names the ask it displaced, so only that ask's wait ends as superseded. A waited deploy that claimed
// (deleted) its own row first is not in conflict: the newer call must leave that running deploy's wait alone.
test("a replacement names the ask it displaced in the same statement, and names none once that ask was claimed", async () => {
  const a = await runWorld({ launcher: false });
  const client = await a.db.owner.pool.connect();
  try {
    await client.query('set search_path to "mod_apps_platform"');
    await mod(a, "insert into <m>.pending_deploys (app, req) values ($1, $2)", ["dash", "old-ask"]);
    expect(await replaceAsk(client, "dash", "new-ask", null, null)).toBe("old-ask");
    // The waited deploy's own claim deletes the row before the newer ask's statement: nothing is displaced, so no wait ends.
    await mod(a, "delete from <m>.pending_deploys where app = $1 and req = $2", ["dash", "new-ask"]);
    expect(await replaceAsk(client, "dash", "next-ask", null, null)).toBeNull();
  } finally {
    await client.query("reset search_path");
    client.release();
  }
}, 60_000);

test("a third-party module's app deploys a digest-pinned image, untrusted, and never builds from its repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-apps-tp-"));
  const tp = join(root, "tp-mod");
  mkdirSync(join(tp, "agents/tp-bot"), { recursive: true });
  writeFileSync(join(tp, "agents/tp-bot/AGENTS.md"), "Owns tp-app.\n");
  writeFileSync(join(tp, "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: tp-mod\ntitle: Third\ndescription: A third-party module with an app that names a repository.\nagents:\n  tp-bot:\n    name: TP bot\n    description: Owns tp-app.\napps:\n  - name: tp-app\n    description: Names a repository it may not build from.\n    owner: tp-bot\n    repo: example-org/tp-app\n    port: 8080\n");
  const a = await makeWorld({ thirdParty: [tp] });
  try {
    // The real image source over a git cache and a launcher that nothing may touch.
    const touched: string[] = [];
    const never = <T extends object>(what: string) => new Proxy({} as T, { get: (_t, k) => (touched.push(`${what}.${String(k)}`), () => Promise.reject(new Error("touched"))) });
    a.use.images = appImages({ ws: a.ws, git: never<GitCache>("git"), builds: never<Parameters<typeof appImages>[0]["builds"]>("builds"), buildable: () => true });
    // The reconcile pass gives it no first deploy.
    expect(await (await healthTicks(a))()).toEqual([]);
    expect(await a.write("app_deploy", { name: "tp-app" })).toMatchObject({ ok: false, detail: expect.stringContaining("digest-pinned images only") });
    const pinned = `example.test/tp@sha256:${"7".repeat(64)}`;
    expect(await a.write("app_deploy", { name: "tp-app", image: pinned })).toMatchObject({ ok: true, app: "tp-app", gen: 1, image: pinned });
    expect(a.fake.starts.at(-1)?.spec).toMatchObject({ image: pinned, untrusted: true });
    // Only the image cleanup after a deploy reaches the launcher; nothing reads git or builds.
    expect(touched.filter((t) => t !== "builds.prune")).toEqual([]);
  } finally {
    await a.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
