import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { identityKeys } from "../../src/modhost/index.ts";
import { BuildFailed, appImages, type Pulls } from "../../src/apps/index.ts";
import type { GitCache } from "../../src/sandbox/index.ts";
import { replaceAsk } from "../../modules/apps-platform/src/main.ts";
import type { ReviewHook } from "../../src/writes/index.ts";
import { until } from "../until.ts";

// The vault name of an app's own token.
const appTokenSecret = (app: string) => `apps/${app}/AIDENHQ_APP_TOKEN`;
import { appsRunWorlds, WATCH_MS, branch, makeRunWorld, digest, healthTicks, mod, pushed, raised, runImages, waitedDeploys, work, workPass } from "../apps-world.ts";

// Phase 3b Task 9, the run path: the real apps-platform module deploys, restarts and rolls back a local module's app on
// the deploy port, with its spec assembled by the kernel from the app's declaration and the vault; an app deploys itself when
// its branch moves, and the reconcile pass and the post-deploy watch ride the health tick (apps-health: the outages it judges).

const runWorld = appsRunWorlds();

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
  // Its first healthy serve, said once (the build funnel's end); a later restart or deploy is not first.
  expect((await a.events("app.deployed"))[0]?.body).toMatchObject({ first: true });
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

test("app_list and app_status expose each app's declared repository, before and after it has a generation", async () => {
  const a = await runWorld();
  // dash declares own_repo, which wins over a repo it also declares; pad declares repo only and has no generation yet.
  await a.q(`update core.apps set decl = decl || '{"repo": "example-org/dash-repo"}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  await a.q(`update core.apps set decl = decl || '{"repo": "example-org/pad"}'::jsonb where workspace_id = $1 and name = 'pad'`, [a.ws]);
  const listed = await a.read("app_list", {});
  if (!Array.isArray(listed)) throw new Error("no list");
  expect(listed).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "dash", repo: "example-org/dash", status: null }),
    expect.objectContaining({ name: "pad", repo: "example-org/pad", status: null }),
  ]));
  expect(await a.read("app_status", { name: "dash" })).toMatchObject({ name: "dash", repo: "example-org/dash", status: null, pending_first_deploy: true });
  expect(await a.read("app_status", { name: "pad" })).toMatchObject({ name: "pad", repo: "example-org/pad", status: null, pending_first_deploy: true });
  // Once deployed, the status keeps its shape beside the repo.
  await a.write("app_deploy", { name: "dash" });
  expect(await a.read("app_status", { name: "dash" })).toMatchObject({
    name: "dash",
    repo: "example-org/dash",
    status: { gen: 1, state: "running", healthy: true, restarts: 0, exitCode: null, oom: false },
  });
  // An app with no declared repository has no repo.
  await a.q(`update core.apps set decl = decl - 'repo' where workspace_id = $1 and name = 'pad'`, [a.ws]);
  expect(await a.read("app_status", { name: "pad" })).not.toHaveProperty("repo");
  const without = await a.read("app_list", {});
  if (!Array.isArray(without)) throw new Error("no list");
  const pad = without.find((r: { name?: string }) => r.name === "pad");
  if (!pad) throw new Error("pad is not listed");
  expect(pad).not.toHaveProperty("repo");
  // A declaration whose health url apps.facts rejects (https) still answers app_status with its repo and status.
  await a.q(`update core.apps set decl = decl || '{"health": {"url": "https://app:8080/health"}}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  expect(await a.read("app_status", { name: "dash" })).toMatchObject({ name: "dash", repo: "example-org/dash", status: { gen: 1 } });
}, 60_000);

test("a deploy whose image is still building deploys by itself once built, a newer ask wins, and a failed build raises an incident", async () => {
  const SHA = "c".repeat(40), LOCAL = `sha256:${"d".repeat(64)}`;
  let phase: "building" | "ready" | "failed" = "building";
  const kept: string[][] = [];
  const images = runImages(async (_app, sha, o) => {
    if (phase === "failed" && o?.retry === false) throw new BuildFailed("app dash's image didn't build: npm ci failed");
    return phase === "ready" ? { image: LOCAL, sha: sha ?? SHA } : { building: true, sha: sha ?? SHA };
  }, { commit: async (_app, sha) => sha ?? SHA, state: async () => ({ state: phase }), keep: async (_name, keep) => void kept.push(keep) });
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
  const images = runImages(async (_app, sha) => (phase === "ready" ? { image: LOCAL, sha: sha ?? "c".repeat(40) } : { building: true, sha: sha ?? "c".repeat(40) }), { commit: async (_app, sha) => sha ?? "c".repeat(40), state: async () => ({ state: phase }) });
  const a = await runWorld({ images });
  const since = new Date();
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ building: true });
  // Another operation holds the app.
  await a.db.owner.pool.query("insert into \"mod_apps_platform\".ops (app) values ('dash')");
  phase = "ready";
  await until("the busy deploy re-armed for the tick", async () => ((await a.db.owner.pool.query('select tries from "mod_apps_platform".pending_deploys')).rows[0]?.tries === 2 ? true : undefined), 30_000);
  // Not filed again until a tick: no loop while the app stays busy (a loop would file again within a few watch periods).
  await waitedDeploys(a, 1, since);
  // sleep: the absence of a re-filing cannot be waited for; a loop would file again within a few watch periods
  await Bun.sleep(5 * WATCH_MS);
  expect((await a.db.owner.pool.query('select tries from "mod_apps_platform".pending_deploys')).rows).toEqual([{ tries: 2 }]);
  await a.db.owner.pool.query("delete from \"mod_apps_platform\".ops where app = 'dash'");
  await a.tick();
  await until("the deploy once the app is free", async () => (a.fake.starts.length === 1 ? true : undefined), 30_000);
  expect(a.fake.starts[0]?.spec.image).toBe(LOCAL);
}, 90_000);

test("a pinned deploy a restart cut off before its hand-off is handed by the tick and deploys once built, never held for the owner a second time", async () => {
  const LOCAL = `sha256:${"f".repeat(64)}`;
  const images = runImages(async (_app, sha) => ({ image: LOCAL, sha: sha ?? "d".repeat(40) }), { commit: async (_app, sha) => sha ?? "d".repeat(40), state: async () => ({ state: "ready" }) });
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
  const images = runImages(async (_app, sha) => ({ building: true, sha: sha ?? "c".repeat(40) }), { commit: async (_app, sha) => sha ?? "c".repeat(40), state: async () => ({ state: "building" }) });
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
  const images = runImages(async (_app, sha) => {
    built++;
    return { image: digest(built), sha: sha ?? branch.head, run: { env: { BUILD: String(built) }, command: ["serve", String(built)] } };
  });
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
  const images = runImages(async (_app, sha) => {
    built++;
    return {
      image: local("a", built), sha: sha ?? branch.head,
      run: { env: { BUILD: String(built) }, port: 3000, service: "web", services: [{ name: "app", image: local("b", built), env: { ROLE: "health" }, command: ["health", String(built)] }, { name: "cache", image: `redis@sha256:${"c".repeat(64)}`, env: {}, restart: "on-failure", volumes: [{ name: "cache", target: "/data" }] }] },
    };
  }, { keep: async (_name, keep) => void kept.push(keep) });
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
  // The apps_host power is open to every tier: the owner's install decides.
  const r = parseManifest({ protocol: 2, version: "1.0.0", core: "^3.0.0", name: "m", title: "M", description: "A module.", powers: ["apps_host"] }, "local");
  expect(r.ok ? [] : r.errors).toEqual([]);
}, 60_000);

test("the owner turns a running app's module off: the app stops at once, not at the next minute's check", async () => {
  const a = await runWorld();
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ ok: true, app: "dash" });
  const subject = { kind: "module" as const, module: "dash" };
  const save = async (on: boolean) => {
    const cur = (await a.core.settings.read(a.ws, [subject]))[0];
    const r = await a.core.settings.ownerSave(a.ws, a.ownerId, [{ subject, value: { on }, base: cur?.rev ?? 0 }], "board");
    if ("code" in r) throw new Error(`${r.code}: ${r.why}`);
  };
  await save(false);
  try {
    // Well inside the minute between the scheduler's checks: only the module's own change can have stopped it.
    const retired = async () => a.fake.stops.some((s) => s.name === "dash") && (await a.q("select address from core.apps where workspace_id = $1 and name = 'dash'", [a.ws]))[0]?.address === null;
    await until("the app stops and leaves the gate", retired, 10_000);
    // Stopped, not removed: its data is kept.
    expect(a.fake.stops).toEqual([{ name: "dash", gen: 1, remove: false }]);
  } finally {
    await save(true);
    await until("the module runs again", async () => a.host.registry.modules.has("dash"));
  }
}, 60_000);

test("turning a module off stops a degraded app's services that still run, and leaves a stopped one alone", async () => {
  const a = await runWorld();
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ ok: true, app: "dash", gen: 1 });
  const subject = { kind: "module" as const, module: "dash" };
  const save = async (on: boolean) => {
    const cur = (await a.core.settings.read(a.ws, [subject]))[0];
    const r = await a.core.settings.ownerSave(a.ws, a.ownerId, [{ subject, value: { on }, base: cur?.rev ?? 0 }], "board");
    if ("code" in r) throw new Error(`${r.code}: ${r.why}`);
  };
  const svc = (name: string, state: "running" | "exited") => ({ name, state, restarts: 0, exitCode: state === "exited" ? 1 : null, oom: false });
  const as = (services: ReturnType<typeof svc>[]) => {
    const s = a.fake.now.get("dash");
    if (!s) throw new Error("dash is not running");
    a.fake.now.set("dash", { ...s, state: "exited", healthy: false, services });
  };
  const unrouted = async () => (await a.q("select address from core.apps where workspace_id = $1 and name = 'dash'", [a.ws]))[0]?.address === null;
  try {
    // Every service already stopped: the route goes, and nothing is stopped again.
    as([svc("web", "exited"), svc("cache", "exited")]);
    await save(false);
    await until("the stopped app leaves the gate", unrouted, 10_000);
    expect(a.fake.stops).toEqual([]);
    await save(true);
    // Switched off again before the host converged on this "on", the module would never count as changed.
    await until("the module runs again", async () => a.host.registry.modules.has("dash"));
    // A failed sidecar makes the generation read as exited while its web and worker still run: they are stopped.
    as([svc("web", "running"), svc("cache", "exited"), svc("writer", "running")]);
    await save(false);
    await until("the degraded app's running services stop", async () => a.fake.stops.length > 0, 10_000);
    expect(a.fake.stops).toEqual([{ name: "dash", gen: 1, remove: false }]);
  } finally {
    await save(true);
    await until("the module runs again", async () => a.host.registry.modules.has("dash"));
  }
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

test("an app deploys itself once declared and whenever its branch moves; a commit that never gets running is tried three times, then raised once and left until a new commit", async () => {
  const failing = new Set<string>();
  let built = 0;
  const images = runImages(async (_app, sha) => {
    if (sha && failing.has(sha)) throw new BuildFailed(`the build of ${sha.slice(0, 12)} failed`);
    built++;
    return { image: digest(built), sha: sha ?? branch.head };
  });
  const a = await runWorld({ images });
  const tick = await healthTicks(a);
  // A stateful app gets no first deploy, even with auto_deploy on: dash waits. Made stateless, its first deploy is filed once.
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
  // A commit that never builds: tried at the push, then again at each tick, three tries in all, then one incident.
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
  // A branch reset to a commit that ran before deploys nothing (that commit's deploys settle it); one reset to a commit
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
  const images = runImages(async (_app, sha) => {
    if (sha && failing.has(sha)) throw new BuildFailed(`the build of ${sha.slice(0, 12)} failed`);
    built++;
    return { image: digest(built), sha: sha ?? branch.head };
  });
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

test("a fix pushed while a stateless app's first build fails is its first deploy, though pushes after that deploy nothing", async () => {
  // The first build of a fails the same way every try; b is pushed while it builds.
  let pushB: (() => Promise<void>) | undefined;
  const images = runImages(async (_app, sha) => {
    if (sha === "a".repeat(40)) {
      await pushB?.();
      throw new BuildFailed("npm ci failed", true);
    }
    return { image: digest(1), sha: sha ?? branch.head };
  });
  const a = await runWorld({ images });
  const push = async (position: number, sha: string) => {
    branch.head = sha;
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_github", { events: [{ position: String(position), kind: "push", body: { resource: "Example-Org/Dash", data: { ref: "refs/heads/main", before: "0".repeat(40), after: sha } } }] }, 30_000);
    if (!("ok" in r)) throw new Error(`push: ${JSON.stringify(r)}`);
  };
  pushB = () => push(5001, "b".repeat(40));
  const tick = await healthTicks(a);
  await a.q(`update core.apps set decl = decl || '{"stateful": false, "auto_deploy": false}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  const deploy = { tool: "app_deploy", args: { name: "dash", auto: "token" } };
  expect(await tick()).toEqual([deploy]);
  expect(await mod(a, "select kind from <m>.incidents where closed_at is null")).toEqual([]);
  // The next pass deploys the fix as the app's first deploy, not the failure's incident.
  expect(await tick()).toEqual([deploy]);
  expect(await mod(a, "select sha, state from <m>.deploys order by gen")).toEqual([{ sha: "b".repeat(40), state: "healthy" }]);
  // Deployed once, it deploys only when asked: a push files nothing.
  await push(5002, "c".repeat(40));
  expect(await tick()).toEqual([]);
  expect(a.fake.starts).toHaveLength(1);
}, 120_000);

test("a fix pushed while a stateless app's first generation proves itself replaces it before it is routed", async () => {
  const a = await runWorld();
  await a.q(`update core.apps set decl = decl || '{"stateful": false, "auto_deploy": false}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  const tick = await healthTicks(a);
  const start = a.fake.port.start;
  a.fake.port.start = async (name, gen, spec) => {
    const s = await start(name, gen, spec);
    if (gen === 1) {
      branch.head = "b".repeat(40);
      const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_github", { events: [{ position: "5101", kind: "push", body: { resource: "Example-Org/Dash", data: { ref: "refs/heads/main", before: "0".repeat(40), after: "b".repeat(40) } } }] }, 30_000);
      if (!("ok" in r)) throw new Error(`push: ${JSON.stringify(r)}`);
    }
    return s;
  };
  const deploy = { tool: "app_deploy", args: { name: "dash", auto: "token" } };
  try {
    expect(await tick()).toEqual([deploy]);
  } finally {
    a.fake.port.start = start;
  }
  expect(await a.q("select gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ gen: null }]);
  expect(await tick()).toEqual([deploy]);
  expect(await mod(a, "select gen, sha, state from <m>.deploys order by gen")).toMatchObject([{ gen: 1, sha: "a".repeat(40), state: "failed" }, { gen: 2, sha: "b".repeat(40), state: "healthy" }]);
  expect(await a.q("select gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ gen: 2 }]);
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

test("an auto-deploy a newer push replaced while it proved itself is never routed: the serving generation stays, and the newer push deploys", async () => {
  const a = await runWorld();
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ ok: true, gen: 1 });
  await a.q(`update core.apps set decl = decl || '{"auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  const tick = await healthTicks(a);
  // b is pushed while c's generation starts: c passed its ask check before the start and its health after it.
  const start = a.fake.port.start;
  a.fake.port.start = async (name, gen, spec) => {
    const s = await start(name, gen, spec);
    if (gen === 2) {
      branch.head = "b".repeat(40);
      const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_github", { events: [{ position: "7002", kind: "push", body: { resource: "Example-Org/Dash", data: { ref: "refs/heads/main", before: "0".repeat(40), after: "b".repeat(40) } } }] }, 30_000);
      if (!("ok" in r)) throw new Error(`push: ${JSON.stringify(r)}`);
    }
    return s;
  };
  try {
    expect(await pushed(a, 7001, "c".repeat(40))).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  } finally {
    a.fake.port.start = start;
  }
  // c never took the route: generation 1 serves again, and a replaced ask is no incident.
  expect(await a.q("select gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ gen: 1 }]);
  expect(await mod(a, "select gen, sha, state from <m>.deploys order by gen")).toMatchObject([{ gen: 1, state: "healthy" }, { gen: 2, sha: "c".repeat(40), state: "failed" }]);
  expect(await mod(a, "select kind from <m>.incidents where closed_at is null")).toEqual([]);
  // The newer push is still owed, and deploys.
  expect(await tick()).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect(await a.q("select gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ gen: 3 }]);
  expect((await mod(a, "select sha from <m>.deploys order by gen desc limit 1"))[0]?.sha).toBe("b".repeat(40));
  // c never ran: the branch moved back to it deploys it.
  expect(await pushed(a, 7003, "c".repeat(40))).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect(await a.q("select gen from core.apps where workspace_id = $1 and name = 'dash'", [a.ws])).toEqual([{ gen: 4 }]);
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
  const images = runImages(async (_app, sha) => {
    built++;
    return { image: digest(built), sha: sha ?? branch.head };
  }, { noAutoRollback: async (_app, sha) => optOut.has(sha) });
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

test("a stateful app's deploy by an agent is the reviewed one: the hook pins the commit and the change, a migration is labelled; its rollback is the owner's", async () => {
  const change = { diff: "diff --git a/src/app.ts b/src/app.ts\n+x\n", truncated: false, subject: "Add the\u0007 ledger\nsecond line" };
  const images = runImages(async (_app, sha) => {
    return { image: digest(1), sha: sha ?? branch.head };
  }, { change: async () => change });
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
  const reviewed = async (sha: string) => (await hook("app_deploy_stateful", { name: "dash", sha }))?.args ?? {};
  expect(await call("app_deploy_stateful", await reviewed("a".repeat(40)), { ref })).toMatchObject({ ok: true, value: { ok: true, app: "dash", gen: 1 } });
  // Already running and healthy: nothing to deploy.
  expect((await hook("app_deploy_stateful", { name: "dash", sha: "a".repeat(40) }))?.refuse).toContain("already runs");
  expect(await call("app_deploy", { name: "dash", sha: "a".repeat(40) })).toMatchObject({ ok: true, value: { ok: true } });
}, 120_000);

test("a reviewed stateful deploy runs only over the generation its review read, also once its build has waited", async () => {
  let building = false;
  const images = runImages(async (_app, sha) => (building ? { building: true, sha: sha ?? branch.head } : { image: digest(sha === "c".repeat(40) ? 3 : 1), sha: sha ?? branch.head }), {
    state: async () => ({ state: building ? "building" : "ready" }),
    change: async () => ({ diff: "diff --git a/migrations/004.sql b/migrations/004.sql\n+alter table t add column d int;\n", truncated: false, subject: "Add d" }),
  });
  const a = await runWorld({ images });
  const as = { module: "apps-platform", agent: "app-maintainer" };
  const agent = String((await a.q("select id from core.agents where workspace_id = $1 and key = 'app-maintainer'", [a.ws]))[0]?.id);
  const task = String((await a.q("insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), 'deploy', $2, '{\"kind\":\"system\"}', 'owner') returning id", [a.ws, agent]))[0]?.id);
  await a.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'w-2', $2, $3, 0, 1, 'w-2')", [a.ws, agent, task]);
  await a.q("insert into core.pending (workspace_id, agent_id, task_id, revision, item, live_run) values ($1, $2, $3, 1, 'w-2', 'run-2')", [a.ws, agent, task]);
  await a.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-2', $2, $3, 'run-2', 'w-2', 'owner', 1)", [a.ws, agent, task]);
  const ref = { ws: a.ws, agent, task, attempt: "run-2", fence: 1, authority: "owner" };
  const reviewed = async (sha: string) => {
    const r = await a.host.workers.invoke("apps-platform", "hook:args", { connection: "apps", tool: "app_deploy_stateful", args: { name: "dash", sha } }, 30_000, { by: as });
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    return (r.value as { args: Record<string, unknown> }).args;
  };
  const call = async (args: Record<string, unknown>) => {
    const r = await a.host.workers.invoke("apps-platform", "tool:apps.app_deploy_stateful", args, 300_000, { by: as, bound: { connection: "apps", account: "default" }, ref: ref as never });
    if (!("ok" in r)) throw new Error(JSON.stringify(r));
    return r.value;
  };
  expect(await a.write("app_deploy", { name: "dash", sha: "a".repeat(40) })).toMatchObject({ ok: true, gen: 1 });
  // Reviewed over generation 1; the owner then deploys b: the reviewed change no longer starts from what runs.
  const overA = await reviewed("c".repeat(40));
  expect(await a.write("app_deploy", { name: "dash", sha: "b".repeat(40), image: digest(2) })).toMatchObject({ ok: true, gen: 2 });
  expect(await call(overA)).toMatchObject({ ok: false, detail: expect.stringContaining("changed since its deploy was reviewed") });
  expect(a.fake.starts).toHaveLength(2);
  // Its build outlasts the call: the review's generation rides the waiting ask, and a restart since is caught when it is built.
  building = true;
  const since = new Date();
  expect(await call(await reviewed("c".repeat(40)))).toMatchObject({ ok: true, building: true });
  expect(await a.write("app_restart", { name: "dash" })).toMatchObject({ ok: true, gen: 3 });
  building = false;
  await waitedDeploys(a, 1, since);
  expect(a.fake.starts).toHaveLength(3);
  expect(await a.q("select outcome from core.writes where workspace_id = $1 and args->>'waited' = 'true' and created_at > $2", [a.ws, since])).toEqual([{ outcome: expect.objectContaining({ ok: false, detail: expect.stringContaining("changed since its deploy was reviewed") }) }]);
  // Reviewed over what runs now, it deploys.
  expect(await call(await reviewed("c".repeat(40)))).toMatchObject({ ok: true, gen: 4 });
}, 120_000);

test("an agent's stateful deploy goes through the reviewer with the pinned diff; a rejection starts nothing, an approval deploys", async () => {
  const seen: { tool: string; args: Record<string, unknown> }[] = [];
  let verdict: "approve" | "reject" = "reject";
  const review: ReviewHook = async (r) => (seen.push({ tool: r.write.tool, args: r.write.args as Record<string, unknown> }), { decision: verdict, reason: "read the change" });
  const images = runImages(async (_app, sha) => {
    return { image: digest(1), sha: sha ?? branch.head };
  }, { change: async () => ({ diff: "diff --git a/migrations/003.sql b/migrations/003.sql\n+alter table t add column c int;\n", truncated: false, subject: "Add c" }) });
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
  const images = runImages(async (_app, sha) => ({ image: digest(1), sha: sha ?? branch.head }));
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
  const images = runImages(async (_app, sha) => {
    builds++;
    if (sha === "c".repeat(40)) throw new BuildFailed("app dash's image didn't build: a step exited 1", true);
    return { image: digest(builds), sha: sha ?? branch.head };
  });
  const a = await runWorld({ images });
  await a.q(`update core.apps set decl = decl || '{"auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'dash'`, [a.ws]);
  const tick = await healthTicks(a);
  expect(await pushed(a, 5001, "c".repeat(40))).toEqual([{ tool: "app_deploy", args: { name: "dash", auto: "token" } }]);
  expect(await mod(a, "select tries from <m>.auto_deploys")).toEqual([{ tries: 3 }]);
  expect((await tick()).map((c) => c.tool)).toEqual(["app_incident"]);
  expect(await tick()).toEqual([]);
  expect(builds).toBe(1);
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
  const images = runImages(async (_app, sha, o) => {
    if (phase === "failed" && o?.retry === false) throw new BuildFailed("app dash's image didn't build: npm ci failed");
    return phase === "ready" ? { image: LOCAL, sha: sha ?? branch.head } : { building: true, sha: sha ?? branch.head };
  }, { state: async () => ({ state: phase }), change: async () => ({ diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n", truncated: false, subject: "Change" }) });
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
    expect(await replaceAsk(client, "dash", "new-ask", null, null, null)).toBe("old-ask");
    // The waited deploy's own claim deletes the row before the newer ask's statement: nothing is displaced, so no wait ends.
    await mod(a, "delete from <m>.pending_deploys where app = $1 and req = $2", ["dash", "new-ask"]);
    expect(await replaceAsk(client, "dash", "next-ask", null, null, null)).toBeNull();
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
  writeFileSync(join(tp, "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: tp-mod\ntitle: Third\ndescription: A third-party module with an app that names a repository.\nagents:\n  tp-bot:\n    name: TP bot\n    description: Owns tp-app.\napps:\n  - name: tp-app\n    description: Names a repository it may not build from.\n    owner: tp-bot\n    repo: example-org/tp-app\n    port: 8080\n");
  const a = await makeRunWorld({ thirdParty: [tp] });
  try {
    // The real image source over a git cache and a launcher that nothing may touch.
    const touched: string[] = [];
    const never = <T extends object>(what: string) => new Proxy({} as T, { get: (_t, k) => (touched.push(`${what}.${String(k)}`), () => Promise.reject(new Error("touched"))) });
    a.use.images = appImages({ ws: a.ws, git: never<GitCache>("git"), builds: never<Parameters<typeof appImages>[0]["builds"]>("builds"), pulls: never<Pulls>("pulls"), buildable: () => true });
    // The reconcile pass gives it no first deploy.
    expect(await (await healthTicks(a))()).toEqual([]);
    expect(await a.write("app_deploy", { name: "tp-app" })).toMatchObject({ ok: false, detail: expect.stringContaining("digest-pinned images only") });
    const pinned = `example.test/tp@sha256:${"7".repeat(64)}`;
    expect(await a.write("app_deploy", { name: "tp-app", image: pinned, grace_sec: 1 })).toMatchObject({ ok: true, app: "tp-app", gen: 1, image: pinned });
    expect(a.fake.starts.at(-1)?.spec).toMatchObject({ image: pinned, untrusted: true });
    // Nor does the previews pass build a preview of its repository's branches.
    expect(await a.tick()).toEqual([]);
    // Only the image cleanup after a deploy reaches the launcher's builds; nothing reads git or builds.
    expect(touched.filter((t) => t !== "builds.prune")).toEqual([]);
  } finally {
    await a.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("a local module's app gets the capabilities and isolation it declares, and no more", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-apps-caps-"));
  const mod = join(root, "caps-mod");
  mkdirSync(join(mod, "agents/caps-bot"), { recursive: true });
  writeFileSync(join(mod, "agents/caps-bot/AGENTS.md"), "Owns caps-app.\n");
  const decl = (name: string, extra: string) => `  - name: ${name}\n    description: An app that declares its confinement.\n    owner: caps-bot\n    port: 8080\n${extra}`;
  writeFileSync(join(mod, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: caps-mod\ntitle: Caps\ndescription: A local module whose apps declare their confinement.\nagents:\n  caps-bot:\n    name: Caps bot\n    description: Owns the apps.\napps:\n${decl("caps-app", "    caps: [NET_ADMIN]\n    isolation: untrusted\n")}${decl("plain-app", "")}`);
  const a = await makeRunWorld({ local: root });
  try {
    const pinned = `example.test/caps@sha256:${"8".repeat(64)}`;
    expect(await a.write("app_deploy", { name: "caps-app", image: pinned, grace_sec: 1 })).toMatchObject({ ok: true, app: "caps-app" });
    expect(a.fake.starts.at(-1)?.spec).toMatchObject({ image: pinned, caps: ["NET_ADMIN"], untrusted: true });
    expect(await a.write("app_deploy", { name: "plain-app", image: pinned, grace_sec: 1 })).toMatchObject({ ok: true, app: "plain-app" });
    const plain = a.fake.starts.at(-1)?.spec;
    expect(plain?.caps).toBeUndefined();
    expect(plain?.untrusted).toBeUndefined();
  } finally {
    await a.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("every image of a generation is on the host before its start: a given digest before the claim, a rollback's and its services' before the start", async () => {
  const images = runImages(async (_app, sha) => ({ image: digest(1), sha: sha ?? branch.head, run: { env: {}, service: "web", services: [{ name: "cache", image: "example.test/cache@sha256:" + "c".repeat(64), env: {} }] } }));
  const a = await runWorld({ images });
  expect(await a.write("app_deploy", { name: "dash" })).toMatchObject({ ok: true, gen: 1 });
  expect(await a.write("app_deploy", { name: "dash", image: digest(2) })).toMatchObject({ ok: true, gen: 2 });
  expect(await a.write("app_rollback", { name: "dash" })).toMatchObject({ ok: true, gen: 3, image: digest(1) });
  const refs = a.fake.pulls;
  // The digest given to app_deploy, before its claim and again at its start; the built generation's image and its sidecar at each of its starts.
  expect(refs.filter((r) => r === digest(2))).toHaveLength(2);
  expect(refs.filter((r) => r === digest(1))).toHaveLength(2);
  expect(refs.filter((r) => r.startsWith("example.test/cache@"))).toHaveLength(2);
  for (const s of a.fake.starts.filter((x) => x.name === "dash")) expect(refs).toContain(s.spec.image);
}, 60_000);
