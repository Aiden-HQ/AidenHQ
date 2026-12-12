import { expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModuleServiceSpec } from "../../src/kinds/index.ts";
import { CheckDeferred, createUpdateLoop, updaterClient, type FullClient } from "../../src/lifecycle/index.ts";
import { RateLimited, Refused, RestartUnknown, applyConfig, serviceRestart, configStore, createApi, exposureStore, fileStore, serveSocket, withKept, type ApiDeps, type Available, type Config, type Exposure, type ExposureOps, type Kept } from "../../src/updater/index.ts";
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

function applier(o: { verifyOk?: (e: Exposure) => boolean; frontUp?: (address: string) => boolean; routesOk?: boolean; foreignFails?: (services: ModuleServiceSpec[]) => boolean; rerenderFails?: (e: Exposure) => boolean; kept?: Kept | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-cfg-"));
  const config = configStore(dir);
  const exposure = exposureStore(dir);
  const calls: string[] = [];
  const ops: ExposureOps = {
    paths: { opt: join(dir, "opt"), data: dir, secrets: dir, dumps: dir, run: dir }, run: async () => ({ code: 0, out: "", err: "" }), compose: ["docker", "compose"],
    rerender: async (e) => {
      calls.push(`rerender ${e.mode}`);
      if (o.rerenderFails?.(e)) throw new Error("caddy did not start");
    },
    door: () => false, vault: async (n) => (n === "cloudflared_credentials.json" ? JSON.stringify({ TunnelID: "123e4567-e89b-12d3-a456-426614174000" }) : undefined),
  };
  const alerts: string[] = [];
  const apply = applyConfig({
    config, exposure, ops,
    verify: async (e) => (o.verifyOk?.(e) ?? true ? { ok: true, url: "http://localhost:3121", notes: [] } : { ok: false, hop: `${e.mode}: did not answer` }),
    resolve: async (mode, domain) => {
      let fresh: Exposure;
      if (mode === "public") fresh = { mode: "public", ip: "203.0.113.7" };
      else if (mode === "tailscale") fresh = { mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7" };
      else if (mode === "cloudflare" && domain) fresh = { mode: "cloudflare", domain };
      else if (mode === "local") fresh = { mode: "local", lan: false };
      else throw new Error(`${mode} needs a domain`);
      return withKept(fresh, o.kept ?? null);
    },
    routes: async (e) => {
      calls.push(`routes ${e.mode === "cloudflare" ? (e.hosts ?? []).join(",") : ""}`);
      if (o.routesOk === false) throw new Error("cloudflared did not restart");
    },
    foreign: async (names, env, services, door) => {
      calls.push(`foreign ${names.join(",")}${door ? " door" : ""}${Object.keys(env).length ? ` ${JSON.stringify(env)}` : ""}${services.length ? ` svc:${services.map((x) => `${x.module}/${x.service}`).join(",")}` : ""}`);
      if (o.foreignFails?.(services)) throw new Error("docker compose up failed");
    },
    front: async (f) => {
      calls.push(`front ${f ? `${f.address}:${f.port}` : "none"}`);
      if (f && o.frontUp && !o.frontUp(f.address)) throw new Error(`cannot assign ${f.address}`);
    },
    alert: async (id, text) => void alerts.push(`${id}: ${text}`),
  });
  const push = (c: Partial<Config> = {}) => apply({ revision: "r1", auto_update: true, timezone: "Asia/Dubai", exposure: "local", foreign_enabled: [], ...c });
  return { push, config, exposure, calls, alerts };
}

test("a new exposure is applied, verified and stored; settings are kept", async () => {
  const a = applier();
  expect(await a.push({ exposure: "tailscale", auto_update: false, deadman_url: "https://ping.example.test/x" })).toEqual({ revision: "r1", state: "applied" });
  expect(a.exposure.read()).toMatchObject({ mode: "tailscale" });
  expect(a.config.read()).toMatchObject({ auto_update: false, timezone: "Asia/Dubai", deadman_url: "https://ping.example.test/x", revision: "r1" });
});

const KEPT: Kept = { mode: "tailscale", host: "h.ts.net", port: 8443, redirect: [8446] };

test("a front door on a kept address is refused so the board's origin cannot move", async () => {
  const a = applier({ kept: KEPT });
  // 8443 is the board's kept port and 8446 its kept redirect: neither may go to the front door.
  for (const port of [8443, 8446]) {
    const r = await a.push({ revision: `r${port}`, exposure: "tailscale", app_front: `100.64.0.7:${port}` });
    expect(r.state).toBe("failed");
    expect(r.detail).toContain("choose another port");
  }
  expect(a.exposure.read()).toEqual({ mode: "local", lan: false });
  expect(a.calls).not.toContain("front 100.64.0.7:8443");
  // A port the board does not publish is fine, and the board keeps the address it had.
  expect((await a.push({ revision: "r3", exposure: "tailscale", app_front: "100.64.0.7:8445" })).state).toBe("applied");
  expect(a.exposure.read()).toEqual({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443, redirect: [8446] });
  expect(a.calls).toContain("front 100.64.0.7:8445");
});

test("a new front door waits until the exposure has released its port", async () => {
  const a = applier({ kept: KEPT });
  a.exposure.write({ mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7", port: 8443, redirect: [8446] });
  // The owner switches to local, which releases 8443, so the front door may take it without moving the kept board origin.
  expect((await a.push({ exposure: "local", app_front: "100.64.0.7:8443" })).state).toBe("applied");
  expect(a.exposure.read()).toEqual({ mode: "local", lan: false });
  expect(a.config.read().front).toEqual({ address: "100.64.0.7", port: 8443 });
  expect(a.calls.indexOf("rerender local")).toBeLessThan(a.calls.indexOf("front 100.64.0.7:8443"));
});

test("a failed switch shows the old mode and tells the owner once", async () => {
  const a = applier({ verifyOk: (e) => e.mode !== "public" });
  const r = await a.push({ revision: "r2", exposure: "public" });
  expect(r).toEqual({ revision: "r2", state: "failed", detail: "public: did not answer" });
  expect(a.exposure.read()).toEqual({ mode: "local", lan: false });
  expect(a.alerts).toHaveLength(1);
  expect(a.alerts[0]).toContain("stays on local");
  expect(a.config.read().revision).toBe("");
});

test("a module the kernel holds (enabled, not loaded) keeps its services, environment and door; one it no longer lists is stopped", async () => {
  const a = applier();
  const svc = { module: "svc", service: "echo", tier: "local", image: `registry.example/echo@sha256:${"1".repeat(64)}`, port: 8080, env: {}, volume: false, limits: { memoryMb: 128, cpus: 0.25, pids: 64 } } as const;
  await a.push({ foreign_enabled: ["voice", "mon"], foreign_env: { mon: { A: "1" } }, module_services: [svc], module_door: true });
  // A startup push before the modules loaded: everything held, nothing listed. Nothing is re-rendered.
  const before = a.calls.length;
  await a.push({ revision: "r2", foreign_enabled: [], foreign_env: {}, module_services: [], module_door: false, foreign_hold: ["voice", "mon", "svc"] });
  expect(a.calls.length).toBe(before);
  expect(a.config.read()).toMatchObject({ foreign_enabled: ["mon", "voice"], foreign_env: { mon: { A: "1" } }, module_services: [svc], module_door: true });
  // Only voice is held now: mon is off (not held, not listed) and goes; the rest stays.
  await a.push({ revision: "r3", foreign_enabled: [], foreign_env: {}, module_services: [], module_door: false, foreign_hold: ["voice", "svc"] });
  expect(a.config.read()).toMatchObject({ foreign_enabled: ["voice"], foreign_env: {}, module_services: [svc], module_door: true });
  // Nothing held and nothing listed: the intentional disable of the last modules removes them.
  await a.push({ revision: "r4", foreign_enabled: [], foreign_env: {}, module_services: [], module_door: false });
  expect(a.config.read()).toMatchObject({ foreign_enabled: [], module_services: [], module_door: false });
});

const spec = (module: string, service: string, o: Partial<ModuleServiceSpec> = {}): ModuleServiceSpec => ({ module, service, tier: "local", image: `docker.io/library/${service}@sha256:${"a".repeat(64)}`, port: 80, env: {}, volume: false, limits: { memoryMb: 128, cpus: 0.5, pids: 256 }, ...o });

test("module services arrive whole, are stored and handed to every render, and an unrelated push keeps them", async () => {
  const a = applier();
  const echo = spec("svc", "echo");
  expect(await a.push({ module_services: [echo] })).toEqual({ revision: "r1", state: "applied" });
  expect(a.config.read().module_services).toEqual([echo]);
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign  svc:svc/echo"]);
  // The kernel sends the same list with every push: not a change, and a push that omits it keeps what is stored.
  await a.push({ revision: "r2", timezone: "UTC", module_services: [echo] });
  await a.push({ revision: "r3", timezone: "Asia/Dubai" });
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toHaveLength(1);
  expect(a.config.read()).toMatchObject({ revision: "r3", module_services: [echo] });
  // A changed spec (another image) re-renders; the same specs in another order do not.
  const two = spec("svc", "zed");
  await a.push({ revision: "r4", module_services: [two, echo] });
  await a.push({ revision: "r5", module_services: [echo, two] });
  expect(a.calls.filter((c) => c.startsWith("foreign")).slice(1)).toEqual(["foreign  svc:svc/zed,svc/echo"]);
  await a.push({ revision: "r6", module_services: [] });
  expect(a.config.read().module_services).toEqual([]);
  expect(a.calls.at(-1)).toBe("foreign ");
});

test("a failed module-service apply puts the old services back and keeps the old settings; a repeated service is refused", async () => {
  const a = applier({ foreignFails: (s) => s.some((x) => x.service === "bad") });
  const echo = spec("svc", "echo");
  await a.push({ revision: "r0", module_services: [echo] });
  const r = await a.push({ revision: "r1", timezone: "UTC", module_services: [echo, spec("svc", "bad")] });
  expect(r).toEqual({ revision: "r1", state: "failed", detail: "docker compose up failed" });
  expect(a.calls.filter((c) => c.startsWith("foreign")).slice(-2)).toEqual(["foreign  svc:svc/echo,svc/bad", "foreign  svc:svc/echo"]);
  expect(a.config.read()).toMatchObject({ revision: "r0", module_services: [echo] });
  const twice = await a.push({ revision: "r2", module_services: [echo, spec("svc", "echo", { port: 81 })] });
  expect(twice.detail).toContain("listed twice");
  // A revision that fails at the exposure puts the old services back too.
  const b = applier({ verifyOk: (e) => e.mode !== "public" });
  await b.push({ revision: "r0", module_services: [echo] });
  expect((await b.push({ revision: "r1", exposure: "public", module_services: [] })).state).toBe("failed");
  expect(b.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign  svc:svc/echo", "foreign ", "foreign  svc:svc/echo"]);
  expect(b.config.read().module_services).toEqual([echo]);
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

/** A host that already runs the tunnel (the cloudflare exposure is retired: none newly takes it, a stored one keeps working). */
function onTunnel(o: Parameters<typeof applier>[0] = {}) {
  const a = applier(o);
  a.exposure.write({ mode: "cloudflare", domain: "example.test" });
  return a;
}

test("app hostnames in other zones change only the tunnel's routes: no exposure switch, and a failure keeps the old routes", async () => {
  const a = onTunnel({ routesOk: true });
  const cf = { exposure: "cloudflare", domain: "example.test" };
  expect((await a.push({ ...cf, app_hosts: ["roadmap.other.test", "roadmap.other.test"] })).state).toBe("applied");
  expect(a.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", hosts: ["roadmap.other.test"], apps: ["roadmap.other.test"] });
  // The same list again changes nothing; another list changes the routes alone (no verify, no other container).
  const before = a.calls.length;
  await a.push({ ...cf, revision: "r2", app_hosts: ["roadmap.other.test"] });
  expect(a.calls.length).toBe(before);
  expect((await a.push({ ...cf, revision: "r3", app_hosts: ["apps.third.test", "roadmap.other.test"] })).state).toBe("applied");
  expect(a.calls.at(-1)).toBe("routes apps.third.test,roadmap.other.test");
  expect(a.alerts).toEqual([]);
  // A name that isn't a hostname is refused before anything changes.
  expect((await a.push({ ...cf, revision: "r4", app_hosts: ["bad host"] })).state).toBe("failed");
  expect(a.exposure.read()).toMatchObject({ hosts: ["apps.third.test", "roadmap.other.test"] });
  // The list emptied: the extra routes go.
  expect((await a.push({ ...cf, revision: "r5", app_hosts: [] })).state).toBe("applied");
  expect(a.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", apps: [] });
  // A connector that started but doesn't serve: the new routes are not kept and the old ones come back.
  const dead = onTunnel({ verifyOk: (e) => !(e.mode === "cloudflare" && (e.hosts ?? []).length > 0) });
  await dead.push(cf);
  const dr = await dead.push({ ...cf, revision: "r2", app_hosts: ["a.other.test"] });
  expect(dr.state).toBe("failed");
  expect(dr.detail).toContain("did not answer with the new routes");
  expect(dead.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", apps: [] });
  expect(dead.calls.filter((c) => c.startsWith("routes"))).toEqual(["routes a.other.test", "routes "]);
  const down = onTunnel({ routesOk: false });
  await down.push(cf);
  const r = await down.push({ ...cf, revision: "r2", app_hosts: ["a.other.test"] });
  expect(r.state).toBe("failed");
  expect(r.detail).toContain("cloudflared did not restart");
  expect(down.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", apps: [] });
  // The old routes were put back (the config and the tunnel), not left half changed.
  expect(down.calls.filter((c) => c.startsWith("routes"))).toEqual(["routes a.other.test", "routes "]);
  // A name the domain's wildcard covers is no change at all, and a name that can't be routed fails only a tunnel.
  const quiet = onTunnel();
  await quiet.push(cf);
  const n = quiet.calls.length;
  expect((await quiet.push({ ...cf, revision: "r2", app_hosts: ["roadmap.example.test"] })).state).toBe("applied");
  expect(quiet.calls.length).toBe(n);
  expect((await quiet.push({ ...cf, revision: "r4", app_hosts: ["bad host", "xn--80ak6aa92e.xn--p1ai"] })).state).toBe("failed");
  expect((await quiet.push({ ...cf, revision: "r5", app_hosts: ["xn--80ak6aa92e.xn--p1ai"] })).state).toBe("applied");
  expect(quiet.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", hosts: ["xn--80ak6aa92e.xn--p1ai"], apps: ["xn--80ak6aa92e.xn--p1ai"] });
});

test("a module's own tunnel name never takes an app's: the shared name changes the site, and moving it off gives the site back", async () => {
  const a = onTunnel();
  const cf = { exposure: "cloudflare" as const, domain: "example.test", foreign_enabled: ["monitoring"] };
  await a.push({ ...cf, app_hosts: [] });
  const before = a.calls.length;
  // The same name an app is shared at inside the domain's wildcard: no tunnel rule changes, but Grafana's site yields and the app keeps it.
  expect((await a.push({ ...cf, revision: "r2", app_hosts: ["grafana.example.test"] })).state).toBe("applied");
  expect(a.calls.slice(before)).toEqual(["rerender cloudflare"]);
  expect(a.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", apps: ["grafana.example.test"] });
  // The app moves to another name: the site comes back.
  expect((await a.push({ ...cf, revision: "r3", app_hosts: ["team.example.test"] })).state).toBe("applied");
  expect(a.calls.at(-1)).toBe("rerender cloudflare");
  expect(a.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", apps: ["team.example.test"] });
});

test("a failed site change for a shared module name puts the old site back and stores nothing", async () => {
  const a = onTunnel({ rerenderFails: (e) => e.mode === "cloudflare" && (e.apps ?? []).includes("grafana.example.test") });
  const cf = { exposure: "cloudflare" as const, domain: "example.test", foreign_enabled: ["monitoring"] };
  await a.push({ ...cf, app_hosts: [] });
  const r = await a.push({ ...cf, revision: "r2", app_hosts: ["grafana.example.test"] });
  expect(r.state).toBe("failed");
  expect(r.detail).toContain("caddy did not start");
  expect(a.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", apps: [] });
});

test("the retired cloudflare exposure is refused for a host not on it, naming tailscale and public; a tunnel host switches away and the tunnel goes", async () => {
  const a = applier();
  const r = await a.push({ exposure: "cloudflare", domain: "example.test" });
  expect(r.state).toBe("failed");
  expect(r.detail).toMatch(/retired.*tailscale or public/);
  expect(a.exposure.read()).toEqual({ mode: "local", lan: false });
  expect(a.config.read().revision).not.toBe("r1");
  const t = onTunnel();
  expect((await t.push({ exposure: "tailscale" })).state).toBe("applied");
  expect(t.exposure.read()).toMatchObject({ mode: "tailscale" });
  expect(t.exposure.tunnel()).toBe(false);
  // Stored on the tunnel, the same setting pushed again is no new selection.
  const same = onTunnel();
  expect((await same.push({ exposure: "cloudflare", domain: "example.test" })).state).toBe("applied");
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
  const loop = createUpdateLoop({ client: { ...stub, state: async () => ({ alerts: [], phase: "none", settled: false, running: null, running_kernel: null, previous: null }) as never }, review: async () => ({ decision: "approve", reason: "" }), owner: { once: async () => undefined }, incidents: { raise: async () => undefined, resolve: async () => true }, rebooted: async () => undefined, deployed: async () => undefined, refusals: { has: async () => false, add: async () => undefined, latest: async () => undefined, clear: async () => undefined }, autoUpdate: () => false, timezone: () => "UTC", now: () => clock });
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
  const slow = createUpdateLoop({ client: { ...far, state: async () => ({ alerts: [], phase: "none", settled: false, running: null, running_kernel: null, previous: null }) as never }, review: async () => ({ decision: "approve", reason: "" }), owner: { once: async () => undefined }, incidents: { raise: async () => undefined, resolve: async () => true }, rebooted: async () => undefined, deployed: async () => undefined, refusals: { has: async () => false, add: async () => undefined, latest: async () => undefined, clear: async () => undefined }, autoUpdate: () => false, timezone: () => "UTC", now: () => clock });
  await expect(slow.tick()).rejects.toBeInstanceOf(CheckDeferred);
  clock = new Date(clock.getTime() + 2 * 3_600_000);
  await slow.tick();
  expect(checks).toBe(1);
  // Update now answers with the reason and the time instead of failing.
  expect(await slow.updateNow()).toContain("rate limit");
});
