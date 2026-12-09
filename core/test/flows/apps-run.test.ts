import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { AppPort, AppSpec, AppStatus } from "../../launcher/protocol.ts";
import { appTokenSecret, identityKeys } from "../../src/modhost/index.ts";
import { BuildFailed, retireApps, type AppImages } from "../../src/runtime/index.ts";
import type { ReviewHook } from "../../src/writes/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// Phase 3b Task 9, the run path: the real apps-platform module deploys, restarts and rolls back a local module's app on
// the deploy port, with its spec assembled by the kernel from the app's declaration and the vault.

const MODULES = join(import.meta.dir, "../../modules");
const RUN = join(fixtures, "apps-run");
const digest = (n: number) => `example.test/dash@sha256:${String(n).repeat(64).slice(0, 64)}`;

// The deploy port: records each start; an image in `bad` never answers healthy, one in `refused` is refused at start
// (the running generation stays, its container restarted at a new address), one in `lost` starts but its answer is lost.
function fakePort() {
  const starts: { name: string; gen: number; spec: AppSpec }[] = [];
  const stops: [string, number][] = [];
  const bad = new Set<string>();
  const refused = new Set<string>();
  const lost = new Set<string>();
  const now = new Map<string, AppStatus>();
  // The launcher itself cannot answer a status read (Docker is down).
  const down = { on: false };
  const used = new Map<string, { cpu_pct: number; mem_bytes: number; mem_limit_bytes: number }>();
  const port: AppPort = {
    async start(name, gen, spec) {
      const cur = now.get(name);
      if (cur && cur.gen > gen) throw new Error(`app ${name} is at generation ${cur.gen}`);
      if (refused.has(spec.image)) {
        if (cur) now.set(name, { ...cur, address: `10.232.0.9:${spec.port}` });
        throw new Error(`docker refused ${spec.image}`);
      }
      starts.push({ name, gen, spec });
      const s: AppStatus = { gen, state: "running", healthy: !bad.has(spec.image), restarts: 0, exitCode: null, oom: false, address: `10.232.0.2:${spec.port}`, startedAt: new Date().toISOString() };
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
      return [`${name} log`, o?.service, o?.tail].filter(Boolean).join(" ");
    },
    async stats() {
      return Object.fromEntries(used);
    },
  };
  return { port, starts, stops, bad, refused, lost, now, down, used };
}

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

// The fakes' branch head: a push moves it (as the code host's branch moves before it announces the move).
const branch = { head: "a".repeat(40) };

async function runWorld(o: { launcher?: boolean; images?: AppImages; review?: ReviewHook } = {}) {
  branch.head = "a".repeat(40);
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-run-"));
  cpSync(join(RUN, "official"), official, { recursive: true });
  cpSync(join(MODULES, "apps-platform"), join(official, "apps-platform"), { recursive: true });
  const fake = fakePort();
  let built = 0;
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? branch.head,
    async image(app, sha) {
      built++;
      return { image: digest(built), sha: sha ?? branch.head };
    },
  };
  const w = await hostWorld({ ...(o.review ? { review: o.review } : {}), livenessMs: 30_000, dirs: { official, local: join(RUN, "local") }, ...(o.launcher === false ? {} : { apps: { port: fake.port, images: o.images ?? images, toolsUrl: "http://gate:3130/apps/v1" } }) });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  w.vault.put("apps/dash/DASH_SALT", "salt-value");
  // The scheduler's own minute tick would land at a wall-clock minute inside a test and re-arm what it waits on: `tick()` is the only tick here.
  await w.db.owner.pool.query("update core.module_ticks set next_at = now() + interval '1 day'");
  let n = 0;
  // The app builder's own write, through its grants, the write record and the executor, as any module write.
  const write = async (tool: string, args: Record<string, unknown>, as = { module: "apps-platform", agent: "app-maintainer" }) => {
    const r = await w.core.writes.moduleWrite(w.ws, { ...as, authority: "external", key: `t${n++}`, connection: "apps", tool, args });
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
  return { ...w, fake, write, read, tick };
}

test("an app declared by a local module deploys with the spec the kernel assembles", async () => {
  const a = await runWorld();
  h = a;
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
        DATABASE_URL: `postgres://${login}:${encodeURIComponent(a.host.apps.password("dash"))}@postgres:5432/${db}`,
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
  expect(await a.read("app_list", {})).toMatchObject([{ name: "dash", module: "dash", owner: "dash-bot", status: { gen: 1 } }, { name: "pad", owner: "pad-bot", status: { state: "pending", detail: expect.stringContaining("awaiting its first deploy") } }]);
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
  h = a;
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
  expect((await a.db.owner.pool.query('select app from "mod_apps-platform".pending_deploys')).rows).toEqual([]);

  // An older ask whose build ends after a newer deploy never deploys over it.
  phase = "building";
  expect(await a.write("app_deploy", { name: "dash", sha: "e".repeat(40) })).toMatchObject({ building: true });
  expect(await a.write("app_deploy", { name: "dash", image: `example.test/dash@sha256:${"9".repeat(64)}` })).toMatchObject({ ok: true, gen: 2 });
  phase = "ready";
  await Bun.sleep(7_000);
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
  h = a;
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ building: true });
  // Another operation holds the app.
  await a.db.owner.pool.query("insert into \"mod_apps-platform\".ops (app) values ('dash')");
  phase = "ready";
  await until("the busy deploy re-armed for the tick", async () => ((await a.db.owner.pool.query('select tries from "mod_apps-platform".pending_deploys')).rows[0]?.tries === 2 ? true : undefined), 30_000);
  // Not filed again until a tick: no loop while the app stays busy.
  await Bun.sleep(6_000);
  expect((await a.db.owner.pool.query('select tries from "mod_apps-platform".pending_deploys')).rows).toEqual([{ tries: 2 }]);
  await a.db.owner.pool.query("delete from \"mod_apps-platform\".ops where app = 'dash'");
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
  h = a;
  // Autonomy off: the ask itself went through it; its continuation is not held again.
  await a.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'autonomy', $2) on conflict (workspace_id, key) do update set value = excluded.value", [a.ws, JSON.stringify("off")]);
  // As the call left it: the commit pinned, never handed, its call long over.
  await a.db.owner.pool.query("insert into \"mod_apps-platform\".pending_deploys (app, req, sha, since) values ('dash', $2, $1, now() - interval '7 minutes')", ["d".repeat(40), crypto.randomUUID()]);
  await a.tick();
  await until("the cut-off deploy once built", async () => (a.fake.starts.length === 1 ? true : undefined), 30_000);
  expect(a.fake.starts[0]?.spec.image).toBe(LOCAL);
}, 60_000);

test("an agent that may not act on an app never touches its waiting deploy", async () => {
  const images: AppImages = { image: async (_app, sha) => ({ building: true, sha: sha ?? "c".repeat(40) }), commit: async (_app, sha) => sha ?? "c".repeat(40), state: async () => ({ state: "building" }), keep: async () => undefined };
  const a = await runWorld({ images });
  h = a;
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ building: true });
  const asked = (await a.db.owner.pool.query('select req from "mod_apps-platform".pending_deploys')).rows;
  expect(asked).toHaveLength(1);
  const r = await a.core.writes.moduleWrite(a.ws, { module: "pad", agent: "pad-bot", authority: "external", key: "intruder", connection: "apps", tool: "app_deploy", args: { name: "dash" } });
  expect(JSON.stringify(r)).toMatch(/owner|refus|grant/);
  expect((await a.db.owner.pool.query('select req from "mod_apps-platform".pending_deploys')).rows).toEqual(asked);
}, 60_000);

test("a deploy that never answers healthy rolls back to the last healthy image, and rollback runs the one before, each with the compose settings it was built with", async () => {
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
  h = a;
  await a.write("app_deploy", { name: "dash" });
  await a.write("app_deploy", { name: "dash" });
  a.fake.bad.add(digest(3));
  const r = await a.write("app_deploy", { name: "dash", grace_sec: 1 });
  expect(r).toMatchObject({ ok: false, gen: 3, rolled_back: { gen: 4, to: 2, healthy: true } });
  expect(a.fake.starts.map((s) => [s.gen, s.spec.image, s.spec.command?.[1], s.spec.env.BUILD, s.spec.env.AIDENHQ_APP])).toEqual([[1, digest(1), "1", "1", "dash"], [2, digest(2), "2", "2", "dash"], [3, digest(3), "3", "3", "dash"], [4, digest(2), "2", "2", "dash"]]);
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.2:8080", gen: 4 }]);
  // The healthy rollback raised no incident.
  expect(await a.events("app.incident")).toHaveLength(0);
  expect(await a.write("app_rollback", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 5, image: digest(1) });
  expect(await a.write("app_restart", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 6 });
  expect(a.fake.starts.slice(4).map((s) => [s.gen, s.spec.image, s.spec.command])).toEqual([[5, digest(1), ["serve", "1"]], [6, digest(1), ["serve", "1"]]]);
  // A pinned image deploys as given; one that fails with nothing healthy before it raises an incident.
  a.fake.bad.add(digest(1));
  a.fake.bad.add(digest(2));
  const pinned = `example.test/dash@sha256:${"f".repeat(64)}`;
  a.fake.bad.add(pinned);
  expect(await a.write("app_deploy", { name: "dash", image: pinned, grace_sec: 1 })).toMatchObject({ ok: false, rolled_back: { healthy: false } });
  expect(await a.events("app.incident")).toHaveLength(1);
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
  h = a;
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
  a.fake.bad.add(local("a", 3));
  expect(await a.write("app_deploy", { name: "dash", grace_sec: 1 })).toMatchObject({ ok: false, gen: 3, rolled_back: { gen: 4, to: 2, healthy: true } });
  expect(await a.write("app_rollback", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 5, image: local("a", 1) });
  expect(await a.write("app_restart", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 6 });
  // Each generation ran its own build's services, exactly: the automatic rollback build 2's, the rollback and restart build 1's.
  expect(a.fake.starts.map((x) => [x.gen, x.spec.image, x.spec.services?.[0]?.image, x.spec.services?.[0]?.command?.[1]])).toEqual([
    [1, local("a", 1), local("b", 1), "1"], [2, local("a", 2), local("b", 2), "2"], [3, local("a", 3), local("b", 3), "3"],
    [4, local("a", 2), local("b", 2), "2"], [5, local("a", 1), local("b", 1), "1"], [6, local("a", 1), local("b", 1), "1"],
  ]);
  // The prune after the restart keeps the serving generation's images and its rollback target's, every service's.
  expect(new Set(kept.at(-1))).toEqual(new Set([local("a", 1), local("b", 1), local("a", 2), local("b", 2)]));
  // app_logs names one service, or reads them all.
  expect(await a.read("app_logs", { name: "dash", service: "cache", tail: 20 })).toEqual({ log: "dash log cache 20" });
}, 60_000);

test("a failed generation keeps the serving credential and route, and a second operation on the same app is busy", async () => {
  const a = await runWorld();
  h = a;
  await a.write("app_deploy", { name: "dash" });
  const serving = a.vault.vault.get(appTokenSecret("dash")) ?? "";
  a.fake.bad.add(digest(2));
  a.fake.refused.add(digest(1));
  expect(await a.write("app_deploy", { name: "dash", grace_sec: 1 })).toMatchObject({ ok: false, gen: 2, rolled_back: { gen: 3, healthy: false } });
  // Generation 2 replaced generation 1, so gen 1's credential went with it; the failed generation's and the refused
  // rollback's do not answer either, and the failed generation (the last one that started) was stopped.
  expect(await a.host.apps.caller(undefined, serving)).toBeUndefined();
  expect(await a.host.apps.caller(undefined, a.vault.vault.get(appTokenSecret("dash")) ?? "")).toBeUndefined();
  expect(await a.host.apps.caller(undefined, a.fake.starts[1]?.spec.secrets.AIDENHQ_APP_TOKEN ?? "")).toBeUndefined();
  expect(a.fake.stops).toEqual([["dash", 2]]);
  expect(await a.q("select address from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: null }]);
  // A replacement the launcher refuses leaves the serving generation running, routed at the address it restarted on.
  a.fake.refused.clear();
  a.fake.bad.clear();
  await a.write("app_deploy", { name: "dash", image: digest(1) });
  const routed = await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws]);
  expect(routed).toEqual([{ address: "10.232.0.2:8080", gen: 4 }]);
  const gen4 = a.vault.vault.get(appTokenSecret("dash")) ?? "";
  a.fake.refused.add(digest(5));
  // A start that never ran replaced nothing: no rollback, no incident.
  const incidents = (await a.events("app.incident")).length;
  expect(await a.write("app_deploy", { name: "dash", image: digest(5) })).toEqual({ ok: false, app: "dash", gen: 5, detail: `docker refused ${digest(5)}` });
  expect(await a.events("app.incident")).toHaveLength(incidents);
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.9:8080", gen: 4 }]);
  expect(await a.host.apps.caller(undefined, gen4)).toMatchObject({ app: "dash" });
  // A start whose answer was lost after the cutover is judged and routed like any other.
  a.fake.refused.clear();
  a.fake.lost.add(digest(6));
  expect(await a.write("app_deploy", { name: "dash", image: digest(6) })).toEqual({ ok: true, app: "dash", gen: 6, image: digest(6) });
  expect(await a.q("select gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ gen: 6 }]);
  expect(await a.host.apps.caller(undefined, gen4)).toBeUndefined();
  expect(a.fake.stops).toEqual([["dash", 2]]);
  // An operation already running on the app (its claim is fresh) turns the next one away before anything starts.
  await a.db.owner.pool.query("insert into \"mod_apps-platform\".ops (app) values ('dash')");
  const starts = a.fake.starts.length;
  expect(await a.write("app_restart", { name: "dash" })).toMatchObject({ ok: false, busy: true });
  expect(a.fake.starts).toHaveLength(starts);
}, 60_000);

test("a missing secret or a disabled app starts nothing, a switched-off app stops, and only the apps platform runs apps", async () => {
  const a = await runWorld();
  h = a;
  a.vault.vault.remove("apps/dash/DASH_SALT");
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ ok: false, detail: expect.stringContaining("secret DASH_SALT is not set") });
  expect(a.fake.starts).toEqual([]);
  a.vault.put("apps/dash/DASH_SALT", "salt-value");
  await a.db.owner.pool.query("update core.modules set enabled = false where workspace_id = $1 and name = 'dash'", [a.ws]);
  // A declared app whose module is switched off is not ready, never "does not exist".
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ ok: false, detail: expect.stringContaining("app dash is not ready: its module dash is disabled") });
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
  const r = parseManifest({ protocol: 2, name: "m", title: "M", description: "A module.", apps_host: true }, "local");
  expect(r.ok ? [] : r.errors).toEqual(["apps_host: true is on the product-only list (PRODUCT_ONLY): only an official module may declare it, so remove it"]);
}, 60_000);

test("an agent acts only on the apps it owns, an app only on itself", async () => {
  const a = await runWorld();
  h = a;
  const dashBot = { module: "dash", agent: "dash-bot" };
  // No health path: proven by staying up through its grace (shortened here).
  expect(await a.write("app_deploy", { name: "pad", grace_sec: 1 })).toMatchObject({ ok: true, app: "pad" });
  const starts = a.fake.starts.length;
  // dash-bot holds app_restart and app_status, but pad is pad-bot's.
  expect(await a.write("app_restart", { name: "pad" }, dashBot)).toMatchObject({ ok: false, detail: expect.stringContaining("only app pad's owner (pad-bot)") });
  await expect(a.read("app_status", { name: "pad" }, dashBot)).rejects.toThrow("only app pad's owner (pad-bot)");
  expect(await a.read("app_status", { name: "dash" }, dashBot)).toMatchObject({ name: "dash" });
  // Each caller lists the apps it may act on.
  expect(await a.read("app_list", {}, dashBot)).toMatchObject([{ name: "dash" }]);
  // A write filed for an app (an app's own call) acts on that app alone.
  const asApp = await a.core.writes.moduleWrite(a.ws, { ...dashBot, authority: "external", key: "app-call", connection: "apps", tool: "app_restart", args: { name: "pad" }, app: { name: "dash", live: async () => undefined } });
  expect(asApp).toMatchObject({ kind: "ok", result: { ok: false, detail: expect.stringContaining("app dash acts only on itself") } });
  expect(a.fake.starts).toHaveLength(starts);
}, 60_000);

test("who may act on an app is decided before its module's readiness, so a stranger never learns why it is not ready", async () => {
  const a = await runWorld();
  h = a;
  // pad's module (dash) is mid-rebuild: its not-ready reason names the module, and only pad's owner (or the platform's own
  // agents) sees it.
  await a.q("update core.modules set state = 'refused', why = 'rebuilding' where workspace_id = $1 and name = 'dash'", [a.ws]);
  // dash-bot may hold app_status, but pad is pad-bot's: the ownership refusal comes first, never the module's reason.
  await expect(a.read("app_status", { name: "pad" }, { module: "dash", agent: "dash-bot" })).rejects.toThrow("only app pad's owner (pad-bot)");
  // The platform's own agent still reads the reason, never a bare "does not exist".
  expect(await a.read("app_status", { name: "pad" })).toMatchObject({ name: "pad", status: { state: "unknown", detail: expect.stringContaining("its module dash is not loaded (refused)") } });
}, 60_000);

test("an install with no deploy port answers a deploy without starting anything", async () => {
  const a = await runWorld({ launcher: false });
  h = a;
  expect(await a.write("app_deploy", { name: "dash", image: digest(1) })).toMatchObject({ ok: false, app: "dash", detail: expect.stringContaining("apps.status") });
  expect(a.fake.starts).toEqual([]);
}, 60_000);

test("the owner's own page lists, reads and deploys every app, never as an agent, and a member's key reaches nothing", async () => {
  const a = await runWorld();
  h = a;
  // The Board's page route: a read through the host's owner path, a write as the owner's own press (record, executor, receipt).
  const press = (tool: string, args: Record<string, unknown>, key: string) => a.core.writes.ownerWrite(a.ws, { connection: "apps", tool, args, user: a.ownerId, key });
  const deployed = await press("app_deploy", { name: "dash" }, "press-1");
  expect(deployed).toMatchObject({ kind: "ok", result: { ok: true, app: "dash", gen: 1 } });
  // The same press again answers the recorded outcome and starts nothing.
  expect(await press("app_deploy", { name: "dash" }, "press-1")).toEqual(deployed);
  expect(a.fake.starts).toHaveLength(1);
  const listed = await a.host.readOwner({ connection: "apps", tool: "app_list", args: {} });
  // Each row carries what the module declares for the page's Details (calls here), and no address while nothing shares or exposes it.
  expect(listed).toMatchObject({ kind: "ok", result: [{ name: "dash", owner: "dash-bot", description: expect.any(String), calls: { apps: ["app_list"] }, status: { gen: 1 } }, { name: "pad", owner: "pad-bot", status: { state: "pending" } }] });
  if (listed.kind !== "ok" || !Array.isArray(listed.result)) throw new Error("no list");
  expect(listed.result.map((r: { url?: string }) => r.url)).toEqual([undefined, undefined]);
  expect(await a.host.readOwner({ connection: "apps", tool: "app_status", args: { name: "pad" } })).toMatchObject({ kind: "ok", result: { name: "pad", status: { state: "pending" }, deploys: [] } });
  expect(await a.host.readOwner({ connection: "apps", tool: "app_logs", args: { name: "dash" } })).toMatchObject({ kind: "ok", result: { log: "dash log" } });
  expect(await press("app_restart", { name: "dash" }, "press-2")).toMatchObject({ kind: "ok", result: { ok: true, gen: 2 } });
  // An agent still acts only on what it owns: the owner's reach is not an agent's.
  await expect(a.read("app_status", { name: "pad" }, { module: "dash", agent: "dash-bot" })).rejects.toThrow("only app pad's owner (pad-bot)");
}, 60_000);

// The periodic health tick (apps-platform `health`): an outage of a running app opens one incident, a healthy look closes it, and a
// look that could not be made (the launcher or Docker is down) is the platform's fault, never an unhealthy app.
test("the health tick opens one incident per outage, closes it when the app answers again, and treats a failed look as the platform's fault", async () => {
  const a = await runWorld();
  h = a;
  await a.write("app_deploy", { name: "dash" });
  // The tick's subscriber answers the calls it owes; the kernel runs each as the module's own write, as here.
  const tick = async () => {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(++n), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    const owed = z.array(z.object({ kind: z.literal("call"), tool: z.string(), args: z.record(z.string(), z.unknown()) })).parse(r.value);
    expect(owed.every((c) => typeof c.args.gen === "number")).toBe(true);
    for (const c of owed) await a.write(c.tool, c.args);
    return owed;
  };
  let n = 0;
  const incidents = async () => (await a.db.owner.pool.query('select kind, closed_at is not null as closed from "mod_apps-platform".incidents order by id')).rows;
  const ago = (minutes: number) => a.db.owner.pool.query(`update "mod_apps-platform".deploys set at = now() - interval '${minutes} minutes'`);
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
    // The background filings: settled once none is under way and none has appeared for a while.
    let last = -1;
    let rows: Record<string, unknown>[] = [];
    for (let stable = 0; stable < 4; ) {
      await Bun.sleep(200);
      rows = (await filings()).filter((w) => !seen.has(String(w.id)));
      const open = rows.some((w) => ["intent", "sending"].includes(String(w.state)));
      stable = !open && rows.length === last ? stable + 1 : 0;
      last = rows.length;
    }
    for (const w of rows) seen.add(String(w.id));
    // The pass's ask token is its own secret: shown here only as present.
    return [...calls.map((c) => ({ tool: c.tool, args: c.args })), ...rows.map((w) => ({ tool: String(w.tool), args: w.args as Record<string, unknown> }))].map((c) =>
      c.tool === "app_deploy" && typeof c.args?.auto === "string" ? { ...c, args: { ...c.args, auto: "token" } } : c,
    );
  };
}
const pushed = async (a: Awaited<ReturnType<typeof runWorld>>, position: number, sha: string, ref = "refs/heads/main") => {
  if (ref === "refs/heads/main") branch.head = sha;
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_github", { events: [{ position: String(position), kind: "push", body: { resource: "Example-Org/Dash", data: { ref, before: "0".repeat(40), after: sha } } }] }, 30_000);
  if (!("ok" in r)) throw new Error(`push: ${JSON.stringify(r)}`);
};
const mod = (a: Awaited<ReturnType<typeof runWorld>>, sql: string, params: unknown[] = []) => a.db.owner.pool.query(sql.replaceAll("<m>", '"mod_apps-platform"'), params).then((r) => r.rows);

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
  h = a;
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
  // A move of its branch deploys the new head; a move of another branch, or of another repository, is not its.
  await pushed(a, 2001, "b".repeat(40), "refs/heads/feature");
  expect(await tick()).toEqual([]);
  await pushed(a, 2002, "b".repeat(40));
  expect(await tick()).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("b".repeat(40));
  // A commit that never builds: filed again at each tick, three tries in all (legacy's cap), then one incident.
  failing.add("c".repeat(40));
  await pushed(a, 2003, "c".repeat(40));
  const deploy = { tool: "app_deploy", args: { name: "dash", auto: "token" } };
  for (let i = 1; i <= 3; i++) {
    expect(await tick()).toEqual([deploy]);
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
  // An older move delivered late never replaces a newer one.
  await pushed(a, 2004, "d".repeat(40));
  await pushed(a, 1999, "e".repeat(40));
  branch.head = "d".repeat(40);
  expect(await mod(a, "select sha from <m>.auto_deploys")).toEqual([{ sha: "d".repeat(40) }]);
  // The deploy takes the branch's head as it is then.
  expect(await tick()).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("d".repeat(40));
  // A branch reset to a commit that ran before deploys nothing (legacy: that commit's deploys settle it), and ends the ask a newer
  // head made; one reset to a commit that never ran is deployed.
  await pushed(a, 2005, "e".repeat(40));
  expect(await mod(a, "select sha from <m>.auto_deploys")).toEqual([{ sha: "e".repeat(40) }]);
  await pushed(a, 2006, "b".repeat(40));
  expect(await mod(a, "select sha from <m>.auto_deploys")).toEqual([]);
  branch.head = "b".repeat(40);
  expect(await tick()).toEqual([]);
  await pushed(a, 2007, "f".repeat(40));
  branch.head = "f".repeat(40);
  expect(await tick()).toEqual([deploy]);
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
  h = a;
  const tick = await healthTicks(a);
  await a.q(`update core.apps set decl = decl || '{"stateful": false}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  const deploy = { tool: "app_deploy", args: { name: "dash", auto: "token" } };
  for (let i = 1; i <= 3; i++) expect(await tick()).toEqual([deploy]);
  expect((await tick()).map((c) => c.tool)).toEqual(["app_incident"]);
  expect(await tick()).toEqual([]);
  // The fix is pushed: the first deploy is tried again, on the new head.
  await pushed(a, 3001, "b".repeat(40));
  expect(await tick()).toEqual([deploy]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("b".repeat(40));
}, 120_000);

test("an auto-deploy whose build a newer push overtook never goes live, and its waiting ask holds nothing up", async () => {
  const a = await runWorld();
  h = a;
  await a.q(`update core.apps set decl = decl || '{"auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  const tick = await healthTicks(a);
  // A's build outlasted its call: its ask waits, carrying the token of an ask the newer push replaced.
  const req = crypto.randomUUID();
  await mod(a, "insert into <m>.pending_deploys (app, req, sha, auto, handed) values ('dash', $1, $2, 'old-token', true)", [req, "a".repeat(40)]);
  await pushed(a, 4001, "b".repeat(40));
  expect(await tick()).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("b".repeat(40));
  // A's build ends: its deploy is told a newer one runs instead.
  expect(await a.write("app_deploy", { name: "dash", sha: "a".repeat(40), waited: true, req })).toMatchObject({ ok: false, superseded: true });
  expect(a.fake.starts).toHaveLength(1);
}, 120_000);

test("both code hosts' branch moves are subscribed, and a deploy under way never settles the ask it serves", async () => {
  const a = await runWorld();
  h = a;
  // The change feed's push rides its PR subscription; the local code host's merge has its own (the event's connection).
  const subs = await a.q("select handler, filter from core.subscriptions where owner_kind = 'module' and module = 'apps-platform' and handler in ('on_github', 'on_push') order by handler");
  expect(subs).toEqual([
    { handler: "on_github", filter: expect.objectContaining({ connection: "github", kind: expect.arrayContaining(["push"]) }) },
    { handler: "on_push", filter: expect.objectContaining({ connection: "codehost_local", kind: ["push"] }) },
  ]);
  await a.q(`update core.apps set decl = decl || '{"auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_push", { events: [{ position: "7", kind: "push", body: { resource: "example-org/dash", data: { ref: "refs/heads/main", before: "0".repeat(40), after: "c".repeat(40) } } }] }, 30_000);
  expect("ok" in r && r.value).toEqual([]);
  const ask = () => mod(a, "select sha from <m>.auto_deploys where app = 'dash'");
  expect(await ask()).toEqual([{ sha: "c".repeat(40) }]);
  // A generation of that commit still starting is a deploy under way: the ask stays for the deploy to mark as the pass's own.
  await mod(a, "update <m>.auto_deploys set filed_at = now() - interval '7 minutes'");
  await mod(a, "insert into <m>.ops (app) values ('dash')");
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
  h = a;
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
  expect(await a.write("app_rollback", { name: "dash", gen: 2 })).toMatchObject({ ok: false, detail: expect.stringContaining("no longer serves generation 2") });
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

test("an incident open half an hour, or an app's third in a day, and an app near its memory limit each become one task for the chief of staff", async () => {
  const a = await runWorld();
  h = a;
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps-platform\".deploys set at = now() - interval '10 minutes'");
  let n = 100;
  const tick = async () => {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(++n), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    const owed = z.array(z.object({ kind: z.string(), tool: z.string().optional(), args: z.record(z.string(), z.unknown()).optional(), agent: z.string().optional(), title: z.string().optional(), body: z.string().optional(), markers: z.array(z.string()).optional() })).parse(r.value);
    for (const c of owed) if (c.kind === "call" && c.tool && c.args) await a.write(c.tool, c.args);
    return owed.filter((c) => c.kind === "create_task");
  };
  // App status shows the app's CPU and memory now.
  a.fake.used.set("dash", { cpu_pct: 3.5, mem_bytes: 100, mem_limit_bytes: 1000 });
  expect(await a.read("app_status", { name: "dash" })).toMatchObject({ status: { stats: { cpu_pct: 3.5, mem_bytes: 100 } } });
  // An incident just opened is the app builder's alone.
  const dash = a.fake.now.get("dash");
  if (!dash) throw new Error("dash is not running");
  a.fake.now.set("dash", { ...dash, healthy: false });
  expect(await tick()).toEqual([]);
  // Open half an hour: one task, once.
  await a.db.owner.pool.query("update \"mod_apps-platform\".incidents set opened_at = now() - interval '31 minutes'");
  const filed = await tick();
  expect(filed).toEqual([expect.objectContaining({ agent: "chief-of-staff", title: "App incident: dash (unhealthy)", body: expect.stringContaining("open 31 minutes") })]);
  expect(await tick()).toEqual([]);
  // A third incident in a day is escalated on the look after it opens.
  a.fake.now.set("dash", { ...dash, healthy: true });
  expect(await tick()).toEqual([]);
  a.fake.now.set("dash", { ...dash, healthy: false });
  await tick();
  expect(await tick()).toEqual([]);
  a.fake.now.set("dash", { ...dash, healthy: true });
  await tick();
  a.fake.now.set("dash", { ...dash, healthy: false });
  await tick();
  expect((await tick()).map((t) => t.title)).toEqual(["App incident: dash (unhealthy)"]);
  // Over 90% of its memory limit: one task a day.
  a.fake.used.set("dash", { cpu_pct: 1, mem_bytes: 950, mem_limit_bytes: 1000 });
  expect((await tick()).map((t) => t.title)).toEqual(["App resources: dash is using 95% of its memory limit"]);
  expect(await tick()).toEqual([]);
}, 60_000);

test("an outage seen before a redeploy, or one whose event was never published, is handled as the app now stands", async () => {
  const a = await runWorld();
  h = a;
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps-platform\".deploys set at = now() - interval '10 minutes'");
  const incidents = async () => (await a.db.owner.pool.query('select kind, published, closed_at is not null as closed from "mod_apps-platform".incidents order by id')).rows;
  // The write the tick queued for generation 1 runs after the app was redeployed (generation 2): that look is stale, nothing opens.
  await a.write("app_deploy", { name: "dash" });
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "health check failing", gen: 1 })).toEqual({ opened: false });
  expect(await incidents()).toEqual([]);
  // A deploy claim that is fresh keeps the app out of the look; one that is long stale does not.
  await a.db.owner.pool.query("insert into \"mod_apps-platform\".ops (app, since) values ('dash', now())");
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "x", gen: 2 })).toEqual({ opened: false });
  await a.db.owner.pool.query("update \"mod_apps-platform\".ops set since = now() - interval '1 hour'");
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "health check failing", gen: 2 })).toEqual({ opened: true });
  expect(await incidents()).toEqual([{ kind: "unhealthy", published: true, closed: false }]);
  // An incident row whose event was never appended is published by the next look, once, under the same event id.
  await a.db.owner.pool.query("update \"mod_apps-platform\".incidents set published = false");
  expect(await a.write("app_incident", { app: "dash", kind: "unhealthy", detail: "again", gen: 2 })).toEqual({ opened: false });
  expect(await a.events("app.incident")).toHaveLength(1);
  expect(await incidents()).toEqual([{ kind: "unhealthy", published: true, closed: false }]);
  // A restart that proves healthy ends a failed deploy's incident, so the next outage wakes the maintainer again.
  await a.db.owner.pool.query("update \"mod_apps-platform\".incidents set kind = 'deploy_failed'");
  await a.write("app_restart", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps-platform\".deploys set at = now() - interval '10 minutes'");
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: "90", kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
  expect("ok" in r && r.value).toEqual([]);
  expect((await incidents()).map((i) => i.closed)).toEqual([true]);
}, 60_000);

test("a platform fault with no incident open opens none: every app reads unknown", async () => {
  const a = await runWorld();
  h = a;
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps-platform\".deploys set at = now() - interval '10 minutes'");
  a.fake.down.on = true;
  for (let i = 1; i <= 2; i++) {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: String(i), kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    expect("ok" in r && r.value).toEqual([]);
  }
  expect((await a.db.owner.pool.query('select 1 from "mod_apps-platform".incidents')).rowCount).toBe(0);
  expect(await a.events("app.incident")).toHaveLength(0);
}, 60_000);

test("a health tick delivered again answers with the calls it first owed, not a list shrunk by what already ran", async () => {
  const a = await runWorld();
  h = a;
  await a.write("app_deploy", { name: "dash" });
  await a.db.owner.pool.query("update \"mod_apps-platform\".deploys set at = now() - interval '10 minutes'");
  const dash = a.fake.now.get("dash");
  if (!dash) throw new Error("dash is not running");
  a.fake.now.set("dash", { ...dash, healthy: false });
  const raw = () => a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: "7", kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
  const first = await raw();
  if (!("ok" in first)) throw new Error(JSON.stringify(first));
  const owed = z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()) })).parse(first.value);
  expect(owed).toHaveLength(1);
  for (const c of owed) await a.write(c.tool, c.args);
  // Its incident is open and published now, which would leave a fresh look with nothing to say.
  const second = await raw();
  expect("ok" in second && second.value).toEqual(first.value);
}, 60_000);

test("an app with no health path is judged by staying up: restarted between two looks is a crash loop, and the incident shows on app_list", async () => {
  const a = await runWorld();
  h = a;
  await a.write("app_deploy", { name: "pad", grace_sec: 1 });
  await a.db.owner.pool.query("update \"mod_apps-platform\".deploys set at = now() - interval '10 minutes'");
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
  expect((await a.db.owner.pool.query('select closed_at is not null as closed from "mod_apps-platform".incidents')).rows).toEqual([{ closed: true }]);
}, 60_000);

test("after a refused deploy the generation still in service is the one judged", async () => {
  const a = await runWorld();
  h = a;
  await a.write("app_deploy", { name: "dash" });
  const serving = a.fake.now.get("dash");
  if (!serving) throw new Error("dash is not running");
  // Generation 2 is recorded failed (its image never started) while generation 1 keeps serving.
  await a.db.owner.pool.query("insert into \"mod_apps-platform\".deploys (app, gen, image, kind, state) values ('dash', 2, 'x', 'deploy', 'failed')");
  await a.db.owner.pool.query("update \"mod_apps-platform\".deploys set at = now() - interval '10 minutes'");
  a.fake.now.set("dash", { ...serving, healthy: false });
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: "5", kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
  expect("ok" in r && Array.isArray(r.value) ? r.value.length : -1).toBe(1);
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
  h = a;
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
  h = a;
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

// A cutover starts a fresh deploy history (legacy-import drops the old `deploys`) and the reconcile pass files the first deploy
// a minute or so later. In that window every read used to collapse "nothing here yet" into "it stopped": these pin the
// unconfirmed/pending state instead, so a healthy app never reads as a confirmed outage.
test("an app with no deploy on this core yet reads pending, and app_check/app_restart/app_view/app_query call it unconfirmed, never an outage", async () => {
  const a = await runWorld();
  h = a;
  // `pad` is declared and enabled but has never deployed on this core.
  const pending = { state: "pending", detail: expect.stringContaining("awaiting its first deploy") };
  expect(await a.read("app_status", { name: "pad" })).toMatchObject({ name: "pad", status: pending, deploys: [] });
  const listed = (await a.read("app_list", {})) as { name: string; status: unknown }[];
  expect(listed.find((x) => x.name === "pad")).toMatchObject({ status: pending });
  // app_check is unconfirmed: no hard "isn't running" finding, whatever the renderer's availability.
  const checked = (await a.read("app_check", { name: "pad" })) as { ok: boolean; unconfirmed?: boolean; checks: { findings: { hard: boolean; what: string }[] }[] };
  expect(checked.unconfirmed).toBe(true);
  expect(checked.ok).toBe(false);
  expect(checked.checks.flatMap((c) => c.findings).filter((f) => f.hard)).toEqual([]);
  expect(JSON.stringify(checked)).toContain("awaits its first deploy");
  expect(JSON.stringify(checked)).not.toContain("isn't running");
  // app_restart refuses because the first deploy is still due, never "no healthy generation".
  expect(await a.write("app_restart", { name: "pad" })).toMatchObject({ ok: false, detail: expect.stringContaining("awaits its first deploy") });
  expect(JSON.stringify(await a.write("app_restart", { name: "pad" }))).not.toContain("no healthy generation");
  // app_view, before it reaches the (unused) renderer, answers unconfirmed, not a refusal.
  const viewed = await a.host.readAs({ module: "apps-platform", agent: "app-maintainer" }, { connection: "apps", tool: "app_view", args: { name: "pad" } }, "external");
  if (viewed.kind !== "ok") throw new Error(`app_view: ${JSON.stringify(viewed)}`);
  expect(viewed.result).toMatchObject({ app: "pad", unconfirmed: true, error: expect.stringContaining("awaits its first deploy") });
  // The same for app_query (given a read API): it names the pending state, not a bare "isn't running".
  await a.q(`update core.apps set decl = decl || '{"api":{"paths":["/api"],"callers":["dash-bot"],"reads":["/api"]}}'::jsonb where workspace_id = $1 and name = 'pad'`, [a.ws]);
  const queried = await a.host.readAs({ module: "apps-platform", agent: "app-maintainer" }, { connection: "apps", tool: "app_query", args: { name: "pad", path: "/api/items" } }, "external");
  expect(queried.kind === "refused" ? `${queried.code}: ${queried.why}` : JSON.stringify(queried)).toContain("awaits its first deploy");
  // Nothing was started, and the reconcile pass still files its first deploy.
  expect(a.fake.starts).toEqual([]);
}, 60_000);

test("a first deploy that never lands past the window raises an incident, and the first deploy that then lands closes it", async () => {
  const a = await runWorld();
  h = a;
  // `pad` becomes a stateless app with a repository: one the reconcile pass is due to deploy first. An ask already waits on it,
  // so the pass files nothing and the test drives the health look alone.
  await a.q(`update core.apps set decl = decl || '{"own_repo":"example-org/pad","stateful":false}'::jsonb where workspace_id = $1 and name = 'pad'`, [a.ws]);
  await mod(a, "insert into <m>.pending_deploys (app, req) values ('pad', 'waiting')");
  const incidents = async () => (await mod(a, "select kind, closed_at is not null as closed from <m>.incidents order by id")) as { kind: string; closed: boolean }[];
  // A first deploy still building (its ask waits, or a deploy claim is fresh) has no deploys row yet and is not stalled: a slow
  // build is the launcher's own 30-minute limit to report. Inside the window none of the three looks starts one.
  for (const position of ["p1", "p2"]) {
    const busy = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position, kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in busy)) throw new Error(JSON.stringify(busy));
  }
  expect(await mod(a, "select app from <m>.pending_first_deploy where app = 'pad'")).toEqual([]);
  // The build finishes with nothing to show (its ask goes and nothing was recorded) and the pass's own auto-deploy ask is under
  // way, so it files nothing new: the app has no deploy row and nothing in progress, and the stall is real from now on.
  await mod(a, "delete from <m>.pending_deploys where app = 'pad'");
  await mod(a, "insert into <m>.auto_deploys (app, sha, token, filed_at) values ('pad', null, 'stalled', now())");
  // The first look marks the app pending, inside the window: no incident yet, and the app still reads pending.
  const look = (position: string) => a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position, kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
  const r = await look("h1");
  if (!("ok" in r)) throw new Error(JSON.stringify(r));
  expect(await incidents()).toEqual([]);
  expect(await mod(a, "select app from <m>.pending_first_deploy where app = 'pad'")).toEqual([{ app: "pad" }]);
  expect(await a.read("app_status", { name: "pad" })).toMatchObject({ status: { state: "pending" } });
  // The window passes with no deploy: one `first_deploy_stalled` incident, and the next look does not open a second.
  await mod(a, "update <m>.pending_first_deploy set since = now() - interval '11 minutes' where app = 'pad'");
  const call = (await look("h2")) as { ok: boolean; value: { tool?: string; args?: Record<string, unknown> }[] };
  const raised = call.value.find((c) => c.tool === "app_incident" && c.args?.kind === "first_deploy_stalled");
  expect(raised).toBeDefined();
  await a.write("app_incident", raised?.args ?? {});
  expect(await incidents()).toEqual([{ kind: "first_deploy_stalled", closed: false }]);
  await look("h3");
  expect(await incidents()).toEqual([{ kind: "first_deploy_stalled", closed: false }]);
  // A stale queued raise for a stalled first deploy opens nothing once one has landed (a look made before the deploy must not
  // wake the incident routine for an app that has since deployed): the guard lives in the insert itself.
  expect(await a.write("app_incident", { app: "pad", kind: "first_deploy_stalled", detail: "stale look: the first deploy landed since" })).toMatchObject({ opened: false });
  expect(await mod(a, "select count(*)::int as n from <m>.incidents where kind = 'first_deploy_stalled'")).toEqual([{ n: 1 }]);
  // Its first deploy lands and proves healthy: the incident closes, and the pending marker is gone.
  await mod(a, "delete from <m>.pending_deploys where app = 'pad'");
  expect(await a.write("app_deploy", { name: "pad" })).toMatchObject({ ok: true, app: "pad", gen: 1 });
  const after = await look("h4");
  if (!("ok" in after)) throw new Error(JSON.stringify(after));
  expect(await incidents()).toEqual([{ kind: "first_deploy_stalled", closed: true }]);
  expect(await mod(a, "select app from <m>.pending_first_deploy where app = 'pad'")).toEqual([]);
}, 120_000);

// The registry half: `core.modules m ... m.state = 'loaded'` used to inner-join an app away, so an enabled app whose module was
// mid-rebuild read as `no enabled app` (and vanished from app_list). It is unknown/not-ready, and app_list says why.
test("an enabled app whose module is not loaded reads unknown, not 'no enabled app', and app_list lists it with the reason", async () => {
  const a = await runWorld();
  h = a;
  // A declared app that never deployed: its module is refused (mid-rebuild), not gone.
  await a.q("update core.modules set state = 'refused', why = 'rebuilding' where workspace_id = $1 and name = 'dash'", [a.ws]);
  const reason = "app pad is not ready: its module dash is not loaded (refused)";
  expect(await a.read("app_status", { name: "pad" })).toMatchObject({ name: "pad", status: { state: "unknown", detail: reason }, deploys: [] });
  const listed = (await a.read("app_list", {})) as { name: string; status: { state: string; detail: string } }[];
  expect(listed.find((x) => x.name === "pad")).toMatchObject({ status: { state: "unknown", detail: reason } });
  // It is not "does not exist": a made-up name still is.
  const ghost = await a.host.readAs({ module: "apps-platform", agent: "app-maintainer" }, { connection: "apps", tool: "app_status", args: { name: "nope" } }, "external");
  expect(ghost.kind).not.toBe("ok");
  expect(JSON.stringify(ghost)).toContain("no enabled app nope");
  // app_check reports it unconfirmed with the registry's reason, never the hard "isn't running" finding.
  const checked = (await a.host.readAs({ module: "apps-platform", agent: "app-maintainer" }, { connection: "apps", tool: "app_check", args: { name: "pad" } }, "external")) as { kind: string; result?: { unconfirmed?: boolean; checks: { findings: { hard: boolean; what: string }[] }[] } };
  if (checked.kind !== "ok" || !checked.result) throw new Error(`app_check: ${JSON.stringify(checked)}`);
  expect(checked.result.unconfirmed).toBe(true);
  expect(checked.result.checks.flatMap((c) => c.findings).filter((f) => f.hard)).toEqual([]);
  expect(JSON.stringify(checked.result)).toContain("its module dash is not loaded");
}, 60_000);

// The stall is deduped on the incident it opens, not on a queued filing: the insert rechecks the app is still due a first deploy, so a
// look made before the app changed opens nothing — and the next look raises it again instead of counting it as reported.
test("a stalled first deploy raises nothing once the app no longer owes one, and the next tick raises it again", async () => {
  const a = await runWorld();
  h = a;
  // `pad` is a stateless app with a repository, past its first-deploy window.
  await a.q(`update core.apps set decl = decl || '{"own_repo":"example-org/pad","stateful":false}'::jsonb where workspace_id = $1 and name = 'pad'`, [a.ws]);
  await mod(a, "insert into <m>.pending_first_deploy (app, since) values ('pad', now() - interval '11 minutes')");
  const incidents = async () => (await mod(a, "select kind, closed_at is not null as closed from <m>.incidents order by id")) as { kind: string; closed: boolean }[];
  const look = async (position: string) => {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position, kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    return (r.value as { tool?: string; args?: Record<string, unknown> }[]).filter((c) => c.tool === "app_incident" && c.args?.kind === "first_deploy_stalled");
  };
  // A look past the window: the tick owes one raise.
  expect(await look("h1")).toHaveLength(1);
  // Made stateful before that raise runs, it owes no first deploy: the insert declines it, and no incident opens.
  await a.q(`update core.apps set decl = decl || '{"stateful":true}'::jsonb where workspace_id = $1 and name = 'pad'`, [a.ws]);
  expect(await a.write("app_incident", { app: "pad", kind: "first_deploy_stalled", detail: "queued before the app was made stateful" })).toMatchObject({ opened: false });
  expect(await incidents()).toEqual([]);
  // A switched-off app is declined too.
  await a.q(`update core.apps set decl = decl - 'stateful', enabled = false where workspace_id = $1 and name = 'pad'`, [a.ws]);
  expect(await a.write("app_incident", { app: "pad", kind: "first_deploy_stalled", detail: "queued before the app was switched off" })).toMatchObject({ opened: false });
  expect(await incidents()).toEqual([]);
  // Enabled and stateless again, the stall is still real: the next look raises it (the declined raise was never marked filed).
  await a.q("update core.apps set enabled = true where workspace_id = $1 and name = 'pad'", [a.ws]);
  const raised = await look("h2");
  expect(raised).toHaveLength(1);
  await a.write("app_incident", raised[0]?.args ?? {});
  expect(await incidents()).toEqual([{ kind: "first_deploy_stalled", closed: false }]);
  // An open incident is the dedupe: no second raise, no second row.
  expect(await look("h3")).toEqual([]);
  expect(await incidents()).toEqual([{ kind: "first_deploy_stalled", closed: false }]);
}, 120_000);

// The six review findings on the first-deploy state: a stall cannot be raised before its window, its timer restarts when the app stops
// owing one, an incident left unpublished is raised again, and an app whose module is not loaded discloses neither its owner nor its
// read paths to a caller that may not act on it.
test("a first-deploy stall keeps its window, its timer and its publish retry", async () => {
  const a = await runWorld();
  h = a;
  await a.q(`update core.apps set decl = decl || '{"own_repo":"example-org/pad","stateful":false}'::jsonb where workspace_id = $1 and name = 'pad'`, [a.ws]);
  const incidents = async () => (await mod(a, "select kind, published, closed_at is not null as closed from <m>.incidents order by id")) as { kind: string; published: boolean; closed: boolean }[];
  const look = async (position: string) => {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position, kind: "apps-platform.tick", body: { name: "health" } }] }, 30_000);
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    return (r.value as { tool?: string; args?: Record<string, unknown> }[]).filter((c) => c.tool === "app_incident" && c.args?.kind === "first_deploy_stalled");
  };
  // Nothing yet: the first look starts the app's window and owes nothing.
  expect(await look("w1")).toEqual([]);
  // A maintainer asking inside the window opens nothing: the insert holds the app's own pending window, not just the tick's check.
  expect(await a.write("app_incident", { app: "pad", kind: "first_deploy_stalled", detail: "asked before the window ran out" })).toMatchObject({ opened: false });
  expect(await incidents()).toEqual([]);
  // Made stateful and switched back: the timer restarts, so the 11-minute-old window from before does not count.
  await mod(a, "update <m>.pending_first_deploy set since = now() - interval '11 minutes' where app = 'pad'");
  await a.q(`update core.apps set decl = decl || '{"stateful":true}'::jsonb where workspace_id = $1 and name = 'pad'`, [a.ws]);
  expect(await look("w2")).toEqual([]);
  expect(await mod(a, "select app from <m>.pending_first_deploy where app = 'pad'")).toEqual([]);
  await a.q(`update core.apps set decl = decl - 'stateful' where workspace_id = $1 and name = 'pad'`, [a.ws]);
  // Past the 10-minute window again the tick owes one raise.
  await mod(a, "insert into <m>.pending_first_deploy (app, since) values ('pad', now() - interval '11 minutes') on conflict (app) do update set since = excluded.since");
  const raised = await look("w3");
  expect(raised).toHaveLength(1);
  await a.write("app_incident", raised[0]?.args ?? {});
  expect(await incidents()).toEqual([{ kind: "first_deploy_stalled", published: true, closed: false }]);
  // A row the worker left unpublished (it stopped between the insert and the event) is raised again, so its event is appended.
  await mod(a, "update <m>.incidents set published = false where kind = 'first_deploy_stalled'");
  expect(await look("w4")).toHaveLength(1);
}, 120_000);

test("an app whose module is not loaded discloses neither its owner nor its read paths to a caller that may not act on it", async () => {
  const a = await runWorld();
  h = a;
  // pad is pad-bot's, and its module is mid-rebuild. dash-bot may hold app_status but not act on pad.
  await a.q(`update core.apps set decl = decl || '{"api":{"paths":["/api"],"callers":["pad-bot"],"reads":["/api/secret"]}}'::jsonb where workspace_id = $1 and name = 'pad'`, [a.ws]);
  await a.q("update core.modules set state = 'refused', why = 'rebuilding' where workspace_id = $1 and name = 'dash'", [a.ws]);
  const stranger = await a.host.readAs({ module: "dash", agent: "dash-bot" }, { connection: "apps", tool: "app_status", args: { name: "pad" } }, "external");
  expect(stranger.kind).not.toBe("ok");
  // Reads as if the app were not there: not the ownership line that names the owner, and not the module's name.
  expect(JSON.stringify(stranger)).toContain("no enabled app pad");
  expect(JSON.stringify(stranger)).not.toContain("pad-bot");
  expect(JSON.stringify(stranger)).not.toContain("not loaded");
  // app_query: the not-ready refusal, never the read path the declaration would grant.
  const queried = await a.host.readAs({ module: "apps-platform", agent: "app-maintainer" }, { connection: "apps", tool: "app_query", args: { name: "pad", path: "/api/items" } }, "external");
  expect(queried.kind).not.toBe("ok");
  expect(JSON.stringify(queried)).toContain("its module dash is not loaded");
  expect(JSON.stringify(queried)).not.toContain("/api/secret");
}, 120_000);
