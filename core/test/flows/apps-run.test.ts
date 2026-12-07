import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import type { AppPort, AppSpec, AppStatus } from "../../launcher/protocol.ts";
import { appTokenSecret, identityKeys } from "../../src/modhost/index.ts";
import { BuildFailed, retireApps, type AppImages } from "../../src/runtime/index.ts";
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
      return now.get(name) ?? null;
    },
    async logs(name) {
      return `${name} log`;
    },
  };
  return { port, starts, stops, bad, refused, lost };
}

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

async function runWorld(o: { launcher?: boolean; images?: AppImages } = {}) {
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-run-"));
  cpSync(join(RUN, "official"), official, { recursive: true });
  cpSync(join(MODULES, "apps-platform"), join(official, "apps-platform"), { recursive: true });
  const fake = fakePort();
  let built = 0;
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? "a".repeat(40),
    async image(app, sha) {
      built++;
      return { image: digest(built), sha: sha ?? "a".repeat(40) };
    },
  };
  const w = await hostWorld({ livenessMs: 5_000, dirs: { official, local: join(RUN, "local") }, ...(o.launcher === false ? {} : { apps: { port: fake.port, images: o.images ?? images, toolsUrl: "http://gate:3130/apps/v1" } }) });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  w.vault.put("apps/dash/DASH_SALT", "salt-value");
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

test("a pinned deploy a restart cut off before its hand-off is handed by the tick, and deploys once built", async () => {
  const LOCAL = `sha256:${"f".repeat(64)}`;
  const images: AppImages = {
    image: async (_app, sha) => ({ image: LOCAL, sha: sha ?? "d".repeat(40) }),
    commit: async (_app, sha) => sha ?? "d".repeat(40),
    state: async () => ({ state: "ready" }),
    keep: async () => undefined,
  };
  const a = await runWorld({ images });
  h = a;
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

test("a deploy that never answers healthy rolls back to the last healthy image, and rollback runs the one before", async () => {
  const a = await runWorld();
  h = a;
  await a.write("app_deploy", { name: "dash" });
  await a.write("app_deploy", { name: "dash" });
  a.fake.bad.add(digest(3));
  const r = await a.write("app_deploy", { name: "dash", grace_sec: 1 });
  expect(r).toMatchObject({ ok: false, gen: 3, rolled_back: { gen: 4, to: 2, healthy: true } });
  expect(a.fake.starts.map((s) => [s.gen, s.spec.image])).toEqual([[1, digest(1)], [2, digest(2)], [3, digest(3)], [4, digest(2)]]);
  expect(await a.q("select address, gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ address: "10.232.0.2:8080", gen: 4 }]);
  // The healthy rollback raised no incident.
  expect(await a.events("app.incident")).toHaveLength(0);
  expect(await a.write("app_rollback", { name: "dash" })).toEqual({ ok: true, app: "dash", gen: 5, image: digest(1) });
  // A pinned image deploys as given; one that fails with nothing healthy before it raises an incident.
  a.fake.bad.add(digest(1));
  a.fake.bad.add(digest(2));
  const pinned = `example.test/dash@sha256:${"f".repeat(64)}`;
  a.fake.bad.add(pinned);
  expect(await a.write("app_deploy", { name: "dash", image: pinned, grace_sec: 1 })).toMatchObject({ ok: false, rolled_back: { healthy: false } });
  expect(await a.events("app.incident")).toHaveLength(1);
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
  expect(listed).toMatchObject({ kind: "ok", result: [{ name: "dash", owner: "dash-bot", description: expect.any(String), calls: { apps: ["app_list"] }, status: { gen: 1 } }, { name: "pad", owner: "pad-bot", status: null }] });
  if (listed.kind !== "ok" || !Array.isArray(listed.result)) throw new Error("no list");
  expect(listed.result.map((r: { url?: string }) => r.url)).toEqual([undefined, undefined]);
  expect(await a.host.readOwner({ connection: "apps", tool: "app_status", args: { name: "pad" } })).toMatchObject({ kind: "ok", result: { name: "pad", status: null } });
  expect(await a.host.readOwner({ connection: "apps", tool: "app_logs", args: { name: "dash" } })).toMatchObject({ kind: "ok", result: { log: "dash log" } });
  expect(await press("app_restart", { name: "dash" }, "press-2")).toMatchObject({ kind: "ok", result: { ok: true, gen: 2 } });
  // An agent still acts only on what it owns: the owner's reach is not an agent's.
  await expect(a.read("app_status", { name: "pad" }, { module: "dash", agent: "dash-bot" })).rejects.toThrow("only app pad's owner (pad-bot)");
}, 60_000);
