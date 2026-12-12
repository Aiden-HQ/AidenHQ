import { expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModuleServiceSpec } from "../../src/kinds/index.ts";
import { CheckDeferred, createUpdateLoop, updaterClient, type FullClient } from "../../src/lifecycle/index.ts";
import { RateLimited, Refused, RestartUnknown, applyConfig, applyHost, recoverHost, serviceRestart, configStore, createApi, exposureStore, fileStore, hostStore, serveSocket, type ApiDeps, type Available, type Config, type Exposure, type HostDeps } from "../../src/updater/index.ts";
import { PREVIOUS, TARGET, h, memFs, state } from "./world.ts";

const DIR = "/var/lib/aidenhq/updater";
const SHA = h("9");
const forbidden = ["POST /update", "GET /nope", "POST /shell", "GET /file?path=/etc/passwd"];

function setup(o: { check?: ApiDeps["check"]; verify?: ApiDeps["verify"]; lock?: ApiDeps["lock"]; run?: () => Promise<void>; now?: () => Date; restart?: ApiDeps["restart"] } = {}) {
  const log: string[] = [];
  const fs = memFs(log);
  fs.files.set(`${DIR}/state.json`, JSON.stringify(state("good", { to: PREVIOUS, from: null, settled: true })));
  const store = fileStore(DIR, fs);
  const started: string[] = [];
  const restarted: string[] = [];
  let locked = false;
  let avail: Available | null = null;
  const api = createApi({
    store,
    verify: o.verify ?? (async (release) => {
      if (release && release !== TARGET.release) throw new Refused(`${release} is not a published release`);
      return { manifest: TARGET, sha256: SHA };
    }),
    lock: o.lock ?? (async () => (locked ? null : ((locked = true), () => void (locked = false)))),
    upgrade: async (m, x) => {
      started.push(`${m.release}${x.force ? " force" : ""}`);
      await o.run?.();
      return state("good", { to: m, from: PREVIOUS, settled: true });
    },
    check: o.check ?? (async () => (avail = { release: TARGET.release, kernel: TARGET.kernel, manifest_sha256: SHA, upgrade: "auto", notes: [], manifest: { release: TARGET.release } })),
    available: () => avail,
    settings: async () => ({ auto_update: true, timezone: "UTC" }),
    config: async (c) => ({ revision: c.revision, state: "applied" }),
    disk: async () => ({ free: 100e9, reserve: 15e9 }),
    moduleServices: async () => ["code-review", "monitoring-grafana", "postgres"],
    restart: o.restart ?? (async (service) => void restarted.push(service)),
    ...(o.now ? { now: o.now } : {}),
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await api.fetch(new Request(`http://updater${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { api, call, started, restarted, store, fs };
}
const review = { manifest_sha256: SHA, verdict: "approved" } as const;

// Legacy fleet_operate restart_service: one service this host can restart, by its compose name, recreated under the updater's lock; a
// service it cannot restart (kernel, launcher), a name it doesn't run or a shell string is refused and nothing else restarts.
test("a restart recreates a service this host can restart, under the lock", async () => {
  const w = setup();
  expect((await w.call("GET", "/services")).body).toEqual({ services: ["code-review", "monitoring-grafana", "postgres"] });
  expect(await w.call("POST", "/restart", { service: "monitoring-grafana" })).toEqual({ status: 200, body: { restarted: "monitoring-grafana" } });
  expect(await w.call("POST", "/restart", { service: "postgres" })).toEqual({ status: 200, body: { restarted: "postgres" } });
  const list = "code-review, monitoring-grafana, postgres";
  expect((await w.call("POST", "/restart", { service: "kernel" })).body).toMatchObject({ error: "refused", why: `no service kernel (a service this host can restart: ${list})` });
  expect((await w.call("POST", "/restart", { service: "launcher" })).body).toMatchObject({ error: "refused", why: `no service launcher (a service this host can restart: ${list})` });
  expect((await w.call("POST", "/restart", { service: "a; rm -rf /" })).status).toBe(400);
  expect((await w.call("POST", "/restart", { service: "x", extra: 1 })).status).toBe(400);
  expect(w.restarted).toEqual(["monitoring-grafana", "postgres"]);
  const busy = setup({ lock: async () => null });
  expect((await busy.call("POST", "/restart", { service: "code-review" })).body).toMatchObject({ error: "busy" });
  expect(busy.restarted).toEqual([]);
  const failing = setup({ restart: async () => { throw new Refused("restarting code-review failed: no such image"); } });
  expect(await failing.call("POST", "/restart", { service: "code-review" })).toEqual({ status: 409, body: { error: "refused", why: "restarting code-review failed: no such image" } });
  // Cut off by its deadline, the recreate may have happened: unknown, never refused.
  const late = setup({ restart: async () => { throw new RestartUnknown("restarting code-review took over 5 minutes and was cut off: it may have restarted"); } });
  expect((await late.call("POST", "/restart", { service: "code-review" })).body).toMatchObject({ error: "unknown" });
});

// A recreated container: the compose-declared network at once, an app network back on the launcher's sweep a few seconds later,
// and a module network only when the updater joins it again. The clock moves only by the restart's own sleeps.
function recreate(holds: string[], o: { join?: "joins" | "fails" | "hangs" } = {}) {
  let clock = 0;
  let polls = 0;
  let net = new Set(holds);
  let joined = 0;
  const exec = async (argv: string[]) => {
    const cmd = argv.join(" ");
    if (cmd.endsWith(" ps -q kernel") || cmd.endsWith(" ps --all -q kernel")) return { code: 0, out: "k1\n", err: "" };
    if (cmd.includes("--force-recreate")) return (net = new Set(holds.filter((n) => n === "aidenhq_internal"))), { code: 0, out: "", err: "" };
    if (argv[0] === "docker" && argv[1] === "inspect") {
      if (++polls === 4) for (const n of holds) if (n.startsWith("aidenhq-app-")) net.add(n);
      return { code: 0, out: JSON.stringify(Object.fromEntries([...net].map((n) => [n, {}]))), err: "" };
    }
    if (argv[0] === "docker" && argv[1] === "network") return { code: 0, out: "[]", err: "" };
    throw new Error(`unexpected ${cmd}`);
  };
  const restart = serviceRestart({
    exec, compose: ["docker", "compose"], deadlineMs: 60_000, now: () => clock,
    // Only a poll's 1 s wait moves the clock; the deadline's own timers fire only for a join that hangs.
    sleep: (ms) => (ms === 1_000 ? Promise.resolve(void (clock += ms)) : ms === 60_000 && o.join === "hangs" ? Promise.resolve() : new Promise(() => {})),
    joinModuleNetworks: async () => {
      joined++;
      if (o.join === "hangs") return new Promise<void>(() => {});
      if (o.join === "fails") throw new Error("docker network connect: daemon busy");
      for (const n of holds) if (n.startsWith("aidenhq-mod-")) net.add(n);
    },
  });
  return { restart, joined: () => joined, held: () => [...net].sort(), clock: () => clock };
}

test("a kernel restart with a placed module network returns once the kernel is back, holding it again", async () => {
  const w = recreate(["aidenhq_internal", "aidenhq-app-notes", "aidenhq-mod-voice-whisper"]);
  await w.restart("kernel");
  expect(w.joined()).toBe(1);
  expect(w.held()).toEqual(["aidenhq-app-notes", "aidenhq-mod-voice-whisper", "aidenhq_internal"]);
  expect(w.clock()).toBeLessThan(10_000);
  // The join failing is logged and the sweep's next round retries it: the restart still returns, it never waits out the deadline.
  const failing = recreate(["aidenhq_internal", "aidenhq-mod-voice-whisper"], { join: "fails" });
  await failing.restart("kernel");
  expect(failing.clock()).toBeLessThan(10_000);
  // A Docker that stops answering mid-join: the deadline says unknown, never restarted.
  await expect(recreate(["aidenhq_internal", "aidenhq-mod-voice-whisper"], { join: "hangs" }).restart("kernel")).rejects.toThrow("to join its module networks");
  // An app network the launcher never rejoins is still the restart's to wait for, until the deadline says unknown.
  const stuck = recreate(["aidenhq_internal", "aidenhq-sbx-gone"]);
  await expect(stuck.restart("kernel")).rejects.toBeInstanceOf(RestartUnknown);
});

test("the restart verb waits for the service to come up; a failure after the recreate is unknown, one before it is refused", async () => {
  const world = (up: "ok" | "unhealthy" | "exited" | "refused") => {
    let id = "p1";
    let running = true;
    const calls: string[] = [];
    const exec = async (argv: string[]) => {
      const cmd = argv.join(" ");
      calls.push(cmd);
      if (cmd.endsWith(" ps --all -q postgres")) return { code: 0, out: `${id}\n`, err: "" };
      if (cmd.endsWith(" ps -q postgres")) return { code: 0, out: running ? `${id}\n` : "", err: "" };
      if (cmd.includes("--force-recreate")) {
        if (up === "refused") return { code: 1, out: "", err: "no such image" };
        id = "p2";
        running = up !== "exited";
        return up === "ok" ? { code: 0, out: "", err: "" } : { code: 1, out: "", err: up === "exited" ? "container aidenhq-postgres-1 exited (1)" : "container aidenhq-postgres-1 is unhealthy" };
      }
      if (argv[1] === "inspect") return { code: 0, out: JSON.stringify({ aidenhq_internal: {} }), err: "" };
      throw new Error(`unexpected ${cmd}`);
    };
    return { calls, restart: serviceRestart({ exec, compose: ["docker", "compose"], deadlineMs: 300_000, now: () => 0, sleep: () => new Promise(() => {}), joinModuleNetworks: async () => undefined }) };
  };
  const ok = world("ok");
  await ok.restart("postgres");
  // Compose's own wait: healthy for a service with a healthcheck, running for one without; no probe of its own.
  expect(ok.calls).toContain("docker compose up -d --force-recreate --no-deps --wait --wait-timeout 300 postgres");
  expect(ok.calls.some((c) => c.includes("pg_isready"))).toBe(false);
  const unhealthy = await world("unhealthy").restart("postgres").catch((e: unknown) => e);
  expect(unhealthy).toBeInstanceOf(RestartUnknown);
  expect(String(unhealthy)).toContain("recreated it, but it did not come up: container aidenhq-postgres-1 is unhealthy");
  // A replacement that exited before compose's wait returned is no longer running, but it was made: unknown, never refused.
  expect(await world("exited").restart("postgres").catch((e: unknown) => e)).toBeInstanceOf(RestartUnknown);
  const refused = await world("refused").restart("postgres").catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(Refused);
  expect(String(refused)).toContain("restarting postgres failed: no such image");
});

test("status reports the running release, what is available, the last run, the disk and the unacked alerts", async () => {
  const w = setup();
  await w.store.alert("a1", "told once");
  expect((await w.call("GET", "/status")).body).toMatchObject({ running: PREVIOUS.release, available: null, disk: { free: 100e9, reserve: 15e9 }, alerts: [{ id: "a1", text: "told once" }] });
  // The last run keeps `phases` numbers only (an older kernel reads it so); what a person saw and each stop sit beside it.
  expect((await w.call("GET", "/status")).body.last_run).toMatchObject({ phases: expect.any(Object), interruption: {}, stops: [] });
  const checked = (await w.call("POST", "/check")).body;
  expect(checked.available).toMatchObject({ release: TARGET.release, manifest_sha256: SHA });
  expect((await w.call("POST", "/alerts/ack", { ids: ["a1"] })).status).toBe(200);
  expect((await w.call("GET", "/status")).body.alerts).toEqual([]);
});

test("an update whose release fails verification gets 409 with the reason and starts no run", async () => {
  const w = setup();
  const r = await w.call("POST", "/update", { release: "core-2099.1.1", review });
  expect(r.status).toBe(409);
  expect(r.body).toMatchObject({ error: "refused", why: "core-2099.1.1 is not a published release" });
  expect(w.started).toEqual([]);
});

test("an update without a review, or whose review names another manifest, gets 409 and starts no run", async () => {
  const w = setup();
  expect((await w.call("POST", "/update", { release: TARGET.release })).status).toBe(400);
  const other = await w.call("POST", "/update", { release: TARGET.release, review: { manifest_sha256: h("8"), verdict: "approved" } });
  expect(other.status).toBe(409);
  expect(other.body.error).toBe("review_mismatch");
  expect(w.started).toEqual([]);
});

test("a reviewed update starts the run; a second one during it is busy; force runs only the running release", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const w = setup({ run: () => gate });
  const first = await w.call("POST", "/update", { review });
  expect([first.status, first.body]).toEqual([202, { started: TARGET.release }]);
  const second = await w.call("POST", "/update", { review });
  expect([second.status, second.body.error]).toEqual([409, "busy"]);
  release();
  await w.api.idle();
  expect(w.started).toEqual([TARGET.release]);
  expect((await w.call("POST", "/update", { review, force: true })).body).toMatchObject({ error: "refused", why: "force re-runs only the running release" });
  // Another updater command holding the file lock is busy too.
  const locked = setup({ lock: async () => null });
  expect((await locked.call("POST", "/update", { review })).body.error).toBe("busy");
  expect(locked.started).toEqual([]);
});

type Fails = { verifyOk?: (e: Exposure) => boolean; frontUp?: (address: string) => boolean; foreignFails?: (services: ModuleServiceSpec[]) => boolean; upFails?: () => boolean };
/** What the host runs after a push: the route, the module set, the services, the door and the front door. */
type Live = { mode: string; enabled: string[]; env: Record<string, Record<string, string>>; services: string[]; door: boolean; front: string | null };

function applier(o: Fails = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-cfg-"));
  const config = configStore(dir);
  const exposure = exposureStore(dir);
  const store = hostStore(dir, exposure, config);
  const live: Live = { mode: "local", enabled: [], env: {}, services: [], door: false, front: null };
  let applies = 0;
  const host: HostDeps = {
    store,
    up: async () => {
      applies++;
      const s = store.read();
      Object.assign(live, { mode: s.exposure.mode, enabled: s.enabled, env: s.env, services: s.services.map((x) => `${x.module}/${x.service}`), door: s.door, front: s.front ? `${s.front.address}:${s.front.port}` : null });
      if (o.foreignFails?.(s.services) || o.upFails?.()) throw new Error("docker compose up failed");
    },
    verify: async (e) => (o.verifyOk?.(e) ?? true ? { ok: true } : { ok: false, hop: `${e.mode}: did not answer` }),
    frontAnswers: async (f) => {
      if (o.frontUp && !o.frontUp(f.address)) throw new Error(`cannot assign ${f.address}`);
    },
  };
  const alerts: string[] = [];
  const apply = applyConfig({
    config, store,
    apply: (previous, next, commit) => applyHost(host, previous, next, commit),
    recover: () => recoverHost(host),
    resolve: async (mode) => {
      if (mode === "public") return { mode: "public", ip: "203.0.113.7" };
      if (mode === "tailscale") return { mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7" };
      if (mode === "local") return { mode: "local", lan: false };
      throw new Error(`${mode} is not an exposure this host can serve`);
    },
    alert: async (id, text) => void alerts.push(`${id}: ${text}`),
  });
  const push = (c: Partial<Config> = {}) => apply({ revision: "r1", auto_update: true, timezone: "Asia/Dubai", exposure: "local", foreign_enabled: [], ...c });
  return { push, config, exposure, alerts, live, applies: () => applies };
}

const spec = (module: string, service: string, o: Partial<ModuleServiceSpec> = {}): ModuleServiceSpec => ({ module, service, tier: "local", image: `docker.io/library/${service}@sha256:${"a".repeat(64)}`, port: 80, env: {}, volume: false, limits: { memoryMb: 128, cpus: 0.5, pids: 256 }, ...o });
const echo = spec("svc", "echo");
const BASE: Live = { mode: "local", enabled: [], env: {}, services: [], door: false, front: null };

// One push table: each row's pushes in order, the last push's result, and what the host runs and the stored settings hold after it.
const PUSHES: { name: string; fails?: Fails; pushes: Partial<Config>[]; result: { state: "applied" | "failed"; detail?: string }; live: Partial<Live>; stored: Record<string, unknown>; alerts?: string }[] = [
  { name: "a new exposure is applied, verified and stored; settings are kept", pushes: [{ exposure: "tailscale", auto_update: false, deadman_url: "https://ping.example.test/x" }], result: { state: "applied" }, live: { mode: "tailscale" }, stored: { auto_update: false, timezone: "Asia/Dubai", deadman_url: "https://ping.example.test/x", revision: "r1" } },
  { name: "a failed switch keeps the old mode and settings and tells the owner once", fails: { verifyOk: (e) => e.mode !== "public" }, pushes: [{ revision: "r2", exposure: "public" }], result: { state: "failed", detail: "public: did not answer" }, live: { mode: "local" }, stored: { revision: "" }, alerts: "stays on local" },
  { name: "a switch to cloudflare is refused: the mode is retired", pushes: [{ exposure: "cloudflare" }], result: { state: "failed" }, live: BASE, stored: { revision: "" } },
  { name: "module services arrive whole and are stored", pushes: [{ module_services: [echo] }], result: { state: "applied" }, live: { services: ["svc/echo"] }, stored: { module_services: [echo] } },
  { name: "a push that omits the services keeps them", pushes: [{ module_services: [echo] }, { revision: "r3", timezone: "UTC" }], result: { state: "applied" }, live: { services: ["svc/echo"] }, stored: { revision: "r3", timezone: "UTC", module_services: [echo] } },
  { name: "a failed module-service apply puts the old services back and keeps the old settings", fails: { foreignFails: (l) => l.some((x) => x.service === "bad") }, pushes: [{ revision: "r0", module_services: [echo] }, { timezone: "UTC", module_services: [echo, spec("svc", "bad")] }], result: { state: "failed", detail: "docker compose up failed" }, live: { services: ["svc/echo"] }, stored: { revision: "r0", timezone: "Asia/Dubai", module_services: [echo] } },
  { name: "a repeated service is refused", pushes: [{ module_services: [echo, spec("svc", "echo", { port: 81 })] }], result: { state: "failed", detail: "module service svc/echo is listed twice" }, live: BASE, stored: { revision: "" } },
  { name: "a push that fails at the exposure puts the old services back", fails: { verifyOk: (e) => e.mode !== "public" }, pushes: [{ revision: "r0", module_services: [echo] }, { exposure: "public", module_services: [] }], result: { state: "failed" }, live: { mode: "local", services: ["svc/echo"] }, stored: { revision: "r0", module_services: [echo] }, alerts: "stays on local" },
  { name: "a front door is brought up and stored", pushes: [{ exposure: "tailscale", app_front: "100.64.0.7:8445" }], result: { state: "applied" }, live: { mode: "tailscale", front: "100.64.0.7:8445" }, stored: { front: { address: "100.64.0.7", port: 8445 } } },
  { name: "a front door that does not come up is taken down again", fails: { frontUp: () => false }, pushes: [{ exposure: "tailscale", app_front: "100.64.0.7:8445" }], result: { state: "failed", detail: "the front door at 100.64.0.7:8445 did not come up: cannot assign 100.64.0.7" }, live: { front: null }, stored: { front: null, revision: "" }, alerts: "stays on local" },
  { name: "a front door whose exposure fails goes with it", fails: { verifyOk: (e) => e.mode !== "tailscale" }, pushes: [{ exposure: "tailscale", app_front: "100.64.0.7:8445" }], result: { state: "failed" }, live: { mode: "local", front: null }, stored: { front: null, revision: "" }, alerts: "stays on local" },
  { name: "a module the kernel holds keeps its services, environment and door", pushes: [{ foreign_enabled: ["voice", "mon"], foreign_env: { mon: { A: "1" } }, module_services: [echo], module_door: true }, { revision: "r2", foreign_enabled: [], foreign_env: {}, module_services: [], module_door: false, foreign_hold: ["voice", "mon", "svc"] }], result: { state: "applied" }, live: { enabled: ["mon", "voice"], env: { mon: { A: "1" } }, services: ["svc/echo"], door: true }, stored: { foreign_enabled: ["mon", "voice"], foreign_env: { mon: { A: "1" } }, module_services: [echo], module_door: true } },
  { name: "a held module no longer held or listed is stopped; the rest stays", pushes: [{ foreign_enabled: ["voice", "mon"], foreign_env: { mon: { A: "1" } }, module_services: [echo], module_door: true }, { revision: "r3", foreign_enabled: [], foreign_env: {}, module_services: [], module_door: false, foreign_hold: ["voice", "svc"] }], result: { state: "applied" }, live: { enabled: ["voice"], env: {}, services: ["svc/echo"], door: true }, stored: { foreign_enabled: ["voice"], foreign_env: {}, module_services: [echo], module_door: true } },
  { name: "nothing held and nothing listed removes the last modules", pushes: [{ foreign_enabled: ["voice"], module_services: [echo], module_door: true }, { revision: "r4", foreign_enabled: [], foreign_env: {}, module_services: [], module_door: false }], result: { state: "applied" }, live: { enabled: [], services: [], door: false }, stored: { foreign_enabled: [], module_services: [], module_door: false } },
];

for (const row of PUSHES) {
  test(`push: ${row.name}`, async () => {
    const a = applier(row.fails);
    let r: Awaited<ReturnType<typeof a.push>> | undefined;
    for (const p of row.pushes) r = await a.push(p);
    expect(r).toMatchObject(row.result);
    if (row.result.detail) expect(r?.detail).toBe(row.result.detail);
    expect(a.live).toMatchObject({ ...BASE, ...row.live });
    expect(a.config.read()).toMatchObject(row.stored);
    expect(a.alerts.length).toBe(row.alerts ? 1 : 0);
    if (row.alerts) expect(a.alerts[0]).toContain(row.alerts);
  });
}

test("after a rollback that failed too, a push first undoes that apply again, and refuses while it can't", async () => {
  let down = true;
  const a = applier({ upFails: () => down });
  expect((await a.push({ module_services: [echo] })).detail).toContain("putting the previous settings back failed too");
  // The kernel's next push (its undo) finds the marker: the host is not taken as running what the stores say.
  const refused = await a.push({ revision: "r2" });
  expect(refused.state).toBe("failed");
  expect(refused.detail).toContain("could not be undone (docker compose up failed)");
  expect(a.alerts[0]).toContain("previous settings did not come back");
  down = false;
  expect(await a.push({ revision: "r3" })).toEqual({ revision: "r3", state: "applied" });
  expect(a.live.services).toEqual([]);
});

test("a push that changes nothing on the host applies nothing: a startup push with every module held, the same specs in another order", async () => {
  const a = applier();
  const zed = spec("svc", "zed");
  await a.push({ foreign_enabled: ["voice"], module_services: [echo, zed], module_door: true });
  const before = a.applies();
  await a.push({ revision: "r2", foreign_enabled: [], module_services: [], module_door: false, foreign_hold: ["voice", "svc"] });
  await a.push({ revision: "r3", foreign_enabled: ["voice"], module_services: [zed, echo], module_door: true, timezone: "UTC" });
  expect(a.applies()).toBe(before);
  expect(a.config.read()).toMatchObject({ revision: "r3", timezone: "UTC" });
});

test("the socket takes only the closed spec: a mount, an unpinned image or an extra field is a 400", async () => {
  const w = setup();
  const push = (module_services: unknown[]) => w.call("PUT", "/config", { revision: "r1", auto_update: true, timezone: "UTC", exposure: "local", foreign_enabled: [], module_services });
  expect((await push([{ module: "svc", service: "echo" }])).status).toBe(400);
  expect((await push([{ ...spec("svc", "echo"), volumes: ["/:/host"] }])).status).toBe(400);
  expect((await push([spec("svc", "echo", { image: "evil:latest" })])).status).toBe(400);
  expect((await push([spec("svc", "echo")])).status).toBe(200);
});

test("the updater refuses a night filing before the backoff and at the cap, and always starts Update now", async () => {
  const clock = { t: new Date("2026-12-06T12:00:00Z") };
  const w = setup({ now: () => clock.t });
  w.fs.files.set(`${DIR}/state.json`, JSON.stringify(state("failed", { to: TARGET, from: PREVIOUS, last: "pulled" })));
  await w.store.retryFailed(TARGET.release, new Date("2026-12-06T00:00:00Z")); // after 18:00
  // Before `after`: the night is refused with the reason, an older kernel (no field) too; Update now starts.
  const early = await w.call("POST", "/update", { release: TARGET.release, review, nightly: true });
  expect([early.status, early.body.error]).toEqual([409, "retry_backoff"]);
  expect((await w.call("POST", "/update", { release: TARGET.release, review })).body.error).toBe("retry_backoff");
  expect(w.started).toEqual([]);
  expect((await w.call("POST", "/update", { release: TARGET.release, review, nightly: false })).status).toBe(202);
  await w.api.idle();
  expect(w.started).toEqual([TARGET.release]);

  // At the cap, after `after`: the night is refused; an older kernel is only held to the backoff, and Update now starts.
  clock.t = new Date("2026-12-09T12:00:00Z");
  for (const at of ["2026-12-07T00:00:00Z", "2026-12-08T00:00:00Z", "2026-12-09T00:00:00Z"]) await w.store.retryFailed(TARGET.release, new Date(at));
  expect((await w.store.retries())[TARGET.release]).toMatchObject({ attempts: 3, after: "2026-12-09T18:00:00.000Z" });
  clock.t = new Date("2026-12-09T19:00:00Z");
  const capped = await w.call("POST", "/update", { release: TARGET.release, review, nightly: true });
  expect([capped.status, capped.body.error]).toEqual([409, "retry_cap"]);
  expect((await w.call("POST", "/update", { release: TARGET.release, review })).status).toBe(202);
  await w.api.idle();
  expect((await w.call("POST", "/update", { release: TARGET.release, review, nightly: false })).status).toBe(202);
  await w.api.idle();
  expect(w.started).toEqual([TARGET.release, TARGET.release, TARGET.release]);
});

test("a spent GitHub budget answers 429 with the reset time; the kernel's loop checks again then, not an hour later", async () => {
  const resetAt = Date.now() + 20 * 60_000;
  const w = setup({ check: async () => Promise.reject(new RateLimited("GitHub's rate limit for this server is used up: it resets soon", resetAt)) });
  const r = await w.call("POST", "/check");
  expect(r.status).toBe(429);
  expect(r.body).toMatchObject({ error: "rate_limited", retry_at: resetAt });
  expect(r.body.why).toContain("rate limit");
  const client = updaterClient(async (method, path, body) => {
    const res = await w.api.fetch(new Request(`http://updater${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    return { status: res.status, body: await res.json() };
  });
  const e = await client.check().catch((x: unknown) => x);
  expect(e).toBeInstanceOf(CheckDeferred);
  expect((e as CheckDeferred).retryAt).toBe(resetAt);
  // The loop polls every minute and checks hourly: a deferred check is due again at the reset.
  let checks = 0;
  let clock = new Date("2026-12-07T10:00:00Z");
  const stub = { ...client, state: client.state, check: async () => (checks++, checks === 1 ? Promise.reject(new CheckDeferred("spent", clock.getTime() + 20 * 60_000)) : ({ available: null } as never)) } as unknown as FullClient;
  const loop = createUpdateLoop({ client: { ...stub, state: async () => ({ alerts: [], phase: "none", settled: false, running: null, running_kernel: null, previous: null }) as never }, review: async () => ({ decision: "approve", reason: "" }), owner: { once: async () => undefined }, incidents: { raise: async () => undefined, resolve: async () => true }, rebooted: async () => undefined, deployed: async () => undefined, refusals: { has: async () => false, add: async () => undefined, latest: async () => undefined, clear: async () => undefined }, now: () => clock });
  await expect(loop.tick()).rejects.toBeInstanceOf(CheckDeferred);
  clock = new Date(clock.getTime() + 10 * 60_000);
  await loop.tick();
  expect(checks).toBe(1);
  clock = new Date(clock.getTime() + 11 * 60_000);
  await loop.tick();
  expect(checks).toBe(2);
  // A deadline past the hour is honoured: no check before it.
  checks = 0;
  const far = { ...stub, check: async () => (checks++, Promise.reject(new CheckDeferred("GitHub rate limit spent", clock.getTime() + 3 * 3_600_000))) } as unknown as FullClient;
  const slow = createUpdateLoop({ client: { ...far, state: async () => ({ alerts: [], phase: "none", settled: false, running: null, running_kernel: null, previous: null }) as never }, review: async () => ({ decision: "approve", reason: "" }), owner: { once: async () => undefined }, incidents: { raise: async () => undefined, resolve: async () => true }, rebooted: async () => undefined, deployed: async () => undefined, refusals: { has: async () => false, add: async () => undefined, latest: async () => undefined, clear: async () => undefined }, now: () => clock });
  await expect(slow.tick()).rejects.toBeInstanceOf(CheckDeferred);
  clock = new Date(clock.getTime() + 2 * 3_600_000);
  await slow.tick();
  expect(checks).toBe(1);
  // Update now answers with the reason and the time instead of failing.
  expect(await slow.updateNow()).toContain("rate limit");
});
