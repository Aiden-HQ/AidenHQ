import { expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModuleServiceSpec } from "../../src/kinds/index.ts";
import { Refused, RestartUnknown, applyConfig, configStore, createApi, exposureStore, fileStore, serveSocket, type ApiDeps, type Available, type Config, type Exposure, type ExposureOps } from "../../src/updater/index.ts";
import { PREVIOUS, TARGET, h, memFs, state } from "./world.ts";

const DIR = "/var/lib/aidenhq/updater";
const SHA = h("9");
const forbidden = ["POST /update", "GET /nope", "POST /shell", "GET /file?path=/etc/passwd"];

function setup(o: { verify?: ApiDeps["verify"]; lock?: ApiDeps["lock"]; run?: () => Promise<void>; now?: () => Date; restart?: ApiDeps["restart"] } = {}) {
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
    check: async () => (avail = { release: TARGET.release, kernel: TARGET.kernel, manifest_sha256: SHA, upgrade: "auto", notes: [], manifest: { release: TARGET.release } }),
    available: () => avail,
    config: async (c) => ({ revision: c.revision, state: "applied" }),
    disk: async () => ({ free: 100e9, reserve: 15e9 }),
    moduleServices: async () => ["code-review", "monitoring-grafana"],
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

// Legacy fleet_operate restart_service (kernel/test/fleet-ops.test.ts "only a module's service"): one module service by its compose
// name, recreated under the updater's lock; a release service, a name it doesn't run or a shell string is refused and nothing restarts.
test("a restart recreates only a module's own service, under the lock", async () => {
  const w = setup();
  expect((await w.call("GET", "/services")).body).toEqual({ services: ["code-review", "monitoring-grafana"] });
  expect(await w.call("POST", "/restart", { service: "monitoring-grafana" })).toEqual({ status: 200, body: { restarted: "monitoring-grafana" } });
  expect((await w.call("POST", "/restart", { service: "kernel" })).body).toMatchObject({ error: "refused", why: "no module service kernel (a compose service a module runs)" });
  expect((await w.call("POST", "/restart", { service: "a; rm -rf /" })).status).toBe(400);
  expect((await w.call("POST", "/restart", { service: "x", extra: 1 })).status).toBe(400);
  expect(w.restarted).toEqual(["monitoring-grafana"]);
  const busy = setup({ lock: async () => null });
  expect((await busy.call("POST", "/restart", { service: "code-review" })).body).toMatchObject({ error: "busy" });
  expect(busy.restarted).toEqual([]);
  const failing = setup({ restart: async () => { throw new Refused("restarting code-review failed: no such image"); } });
  expect(await failing.call("POST", "/restart", { service: "code-review" })).toEqual({ status: 409, body: { error: "refused", why: "restarting code-review failed: no such image" } });
  // Cut off by its deadline, the recreate may have happened: unknown, never refused.
  const late = setup({ restart: async () => { throw new RestartUnknown("restarting code-review took over 5 minutes and was cut off: it may have restarted"); } });
  expect((await late.call("POST", "/restart", { service: "code-review" })).body).toMatchObject({ error: "unknown" });
});

test("an unknown verb gets 404, and nothing else exists", async () => {
  const w = setup();
  for (const [m, p] of [["GET", "/nope"], ["POST", "/shell"], ["GET", "/file?path=/etc/passwd"], ["DELETE", "/status"], ["POST", "/status"]] as const) {
    expect([m, p, (await w.call(m, p)).status]).toEqual([m, p, 404]);
  }
  expect(forbidden.length).toBeGreaterThan(0);
  expect(w.started).toEqual([]);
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

test("a body that fails Zod gets 400 and changes nothing", async () => {
  const w = setup();
  for (const body of [{}, { review: { manifest_sha256: "x", verdict: "approved" } }, { review, extra: 1 }, { review: { ...review, verdict: "maybe" } }, "text"]) {
    expect([JSON.stringify(body), (await w.call("POST", "/update", body)).status]).toEqual([JSON.stringify(body), 400]);
  }
  expect((await w.call("PUT", "/config", { auto_update: true })).status).toBe(400);
  expect((await w.call("POST", "/alerts/ack", { ids: "a" })).status).toBe(400);
  expect(w.started).toEqual([]);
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

test("the socket is group-writable only and answers HTTP", async () => {
  const w = setup();
  const path = join(mkdtempSync(join(tmpdir(), "ahq-sock-")), "updater.sock");
  const server = serveSocket(path, w.api.fetch);
  try {
    expect(statSync(path).mode & 0o777).toBe(0o660);
    const res = await fetch("http://updater/status", { unix: path });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { running: string }).running).toBe(PREVIOUS.release);
  } finally {
    server.stop();
  }
});

function applier(o: { verifyOk?: (e: Exposure) => boolean; frontUp?: (address: string) => boolean; routesOk?: boolean; foreignFails?: (services: ModuleServiceSpec[]) => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-cfg-"));
  const config = configStore(dir);
  const exposure = exposureStore(dir);
  const calls: string[] = [];
  const ops: ExposureOps = {
    paths: { opt: join(dir, "opt"), data: dir, secrets: dir, dumps: dir, run: dir },
    run: async (argv) => {
      if (argv.includes("up") && argv.includes("compose")) calls.push(`compose ${argv.join(" ")}`);
      return { code: 0, out: "", err: "" };
    },
    compose: ["docker", "compose"],
    rerender: async (e) => void calls.push(`rerender ${e.mode}`),
    door: () => false,
    vault: (n) => (n === "cloudflared_credentials.json" ? JSON.stringify({ TunnelID: "123e4567-e89b-12d3-a456-426614174000" }) : undefined),
  };
  const alerts: string[] = [];
  const apply = applyConfig({
    config, exposure, ops,
    verify: async (e) => (o.verifyOk?.(e) ?? true ? { ok: true, url: "http://localhost:3121", notes: [] } : { ok: false, hop: `${e.mode}: did not answer` }),
    resolve: async (mode, domain) => {
      if (mode === "public") return { mode: "public", ip: "203.0.113.7" };
      if (mode === "tailscale") return { mode: "tailscale", name: "h.ts.net", ip: "100.64.0.7" };
      if (mode === "cloudflare" && domain) return { mode: "cloudflare", domain };
      if (mode === "local") return { mode: "local", lan: false };
      throw new Error(`${mode} needs a domain`);
    },
    routes: async (e) => {
      calls.push(`routes ${e.mode === "cloudflare" ? (e.hosts ?? []).join(",") : ""}`);
      if (o.routesOk === false) throw new Error("cloudflared did not restart");
    },
    foreign: async (names, env, services, door, opt) => {
      calls.push(`foreign ${names.join(",")}${door ? " door" : ""}${Object.keys(env).length ? ` ${JSON.stringify(env)}` : ""}${services.length ? ` svc:${services.map((x) => `${x.module}/${x.service}`).join(",")}` : ""}${opt?.removeOrphans === false ? " keep-orphans" : ""}${opt?.retain?.length ? ` retain:${opt.retain.join(",")}` : ""}${opt?.stop?.length ? ` stop:${opt.stop.join(",")}` : ""}`);
      if (o.foreignFails?.(services)) throw new Error("docker compose up failed");
    },
    front: async (f, opt) => {
      calls.push(`front ${f ? `${f.address}:${f.port}` : "none"}${opt?.keepOrphans ? " keep-orphans" : ""}`);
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

test("an exposure the owner never set leaves the stored route alone", async () => {
  const a = applier();
  await a.push({ exposure: "tailscale" });
  const before = a.calls.length;
  expect(await a.push({ revision: "r2", exposure: null as unknown as string })).toEqual({ revision: "r2", state: "applied" });
  expect(a.exposure.read()).toMatchObject({ mode: "tailscale" });
  expect(a.calls.length).toBe(before);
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

test("foreign modules re-render only when the set changes, gateway is refused and an unknown mode fails clearly", async () => {
  const a = applier();
  await a.push({ foreign_enabled: ["voice"] });
  await a.push({ revision: "r2", foreign_enabled: ["voice"] });
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign voice"]);
  // A changed environment re-renders too; the same one does not.
  await a.push({ revision: "r3", foreign_enabled: ["voice"], foreign_env: { voice: { A: "1" } } });
  await a.push({ revision: "r4", foreign_enabled: ["voice"], foreign_env: { voice: { A: "1" } } });
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign voice", 'foreign voice {"voice":{"A":"1"}}']);
  expect((await a.push({ exposure: "gateway" })).detail).toContain("hosted platform");
  expect((await a.push({ exposure: "cloudflare" })).detail).toBe("cloudflare needs a domain");
});

test("a reapply renders and starts the same foreign set again, without a settings change", async () => {
  const a = applier();
  await a.push({ foreign_enabled: ["voice"] });
  expect(await a.push({ revision: "r2", foreign_enabled: ["voice"], reapply: true })).toEqual({ revision: "r2", state: "applied" });
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign voice", "foreign voice"]);
  // A plain same-value push still does no work (and a settings change still removes orphans).
  await a.push({ revision: "r3", foreign_enabled: ["voice"] });
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toHaveLength(2);
  await a.push({ revision: "r4", foreign_enabled: [] });
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign voice", "foreign voice", "foreign "]);
});

test("a deferred module keeps its last-known place in the stored state a later release renders", async () => {
  const a = applier();
  await a.push({ foreign_enabled: ["telegram", "voice"] });
  // Telegram is enabled but its manifest has not loaded: the kernel names it as retained, so the stored state keeps it and a later
  // release start renders it instead of pruning its container.
  expect(await a.push({ revision: "r2", foreign_enabled: ["voice"], keep_orphans: true, retain: ["telegram"] })).toEqual({ revision: "r2", state: "applied" });
  expect(a.config.read().foreign_enabled).toEqual(["telegram", "voice"]);
  // Nothing changed on the render, so nothing restarted; once the module is really gone a complete set prunes it.
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign telegram,voice"]);
  await a.push({ revision: "r3", foreign_enabled: ["voice"] });
  expect(a.calls.filter((c) => c.startsWith("foreign")).at(-1)).toBe("foreign voice");
});

test("an explicit disable still stops during an incomplete apply", async () => {
  const a = applier();
  await a.push({ foreign_enabled: ["telegram", "voice", "whatsapp"] });
  // WhatsApp is turned off while Telegram is still unresolved: Telegram is retained, WhatsApp is named to stop.
  expect(await a.push({ revision: "r2", foreign_enabled: ["voice"], keep_orphans: true, retain: ["telegram"] })).toEqual({ revision: "r2", state: "applied" });
  expect(a.config.read().foreign_enabled).toEqual(["telegram", "voice"]);
  expect(a.calls.filter((c) => c.startsWith("foreign")).at(-1)).toBe("foreign telegram,voice keep-orphans retain:telegram stop:whatsapp");
});

test("a complete set after an incomplete one prunes what the incomplete apply retained", async () => {
  const a = applier();
  await a.push({ foreign_enabled: ["voice"] });
  // The module was enabled but not loaded, so it is retained in the stored state.
  await a.push({ revision: "r2", foreign_enabled: [], keep_orphans: true, retain: ["voice"] });
  // Disabling it before it loads sends the same empty set, now complete: the retained service must stop.
  expect(await a.push({ revision: "r3", foreign_enabled: [] })).toEqual({ revision: "r3", state: "applied" });
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign voice", "foreign "]);
});

test("an incomplete set starts what it names but prunes nothing", async () => {
  const a = applier();
  await a.push({ foreign_enabled: ["voice"] });
  expect(await a.push({ revision: "r2", foreign_enabled: [], keep_orphans: true, retain: ["voice"] })).toEqual({ revision: "r2", state: "applied" });
  expect(a.config.read().foreign_enabled).toEqual(["voice"]);
  // A later complete set still prunes: the kernel says it has every module again.
  await a.push({ revision: "r3", foreign_enabled: ["voice"] });
  expect(await a.push({ revision: "r4", foreign_enabled: [], keep_orphans: false })).toEqual({ revision: "r4", state: "applied" });
  // The first complete set replays (and so prunes what the incomplete one retained); the last removes voice.
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign voice", "foreign voice", "foreign "]);
});

test("an incomplete set keeps orphans through a front-door or exposure change and its rollback", async () => {
  const a = applier();
  await a.push({ foreign_enabled: ["voice"] });
  expect(await a.push({ revision: "r2", foreign_enabled: [], keep_orphans: true, retain: ["voice"], app_front: "100.83.83.30:8445", exposure: "tailscale" })).toEqual({ revision: "r2", state: "applied" });
  expect(a.calls).toContain("front 100.83.83.30:8445 keep-orphans");
  const ups = a.calls.filter((c) => c.startsWith("compose") && c.includes("up"));
  expect(ups.length).toBeGreaterThan(0);
  expect(ups.every((c) => !c.includes("--remove-orphans"))).toBe(true);

  const b = applier({ frontUp: () => false });
  await b.push({ foreign_enabled: ["voice"] });
  expect((await b.push({ revision: "r2", foreign_enabled: [], keep_orphans: true, retain: ["voice"], app_front: "100.83.83.30:8445" })).state).toBe("failed");
  expect(b.calls.filter((c) => c.startsWith("front"))).toEqual(["front 100.83.83.30:8445 keep-orphans", "front none keep-orphans"]);
  expect(b.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign voice"]);
});

test("a front door address re-renders only when it changes, is a tailnet address, and a failed bring-up puts the old one back", async () => {
  const a = applier({ frontUp: (address) => address !== "100.64.0.9" });
  expect(await a.push({ app_front: "100.83.83.30:8445" })).toEqual({ revision: "r1", state: "applied" });
  expect(a.config.read().front).toEqual({ address: "100.83.83.30", port: 8445 });
  await a.push({ revision: "r2", app_front: "100.83.83.30:8445", timezone: "UTC" });
  expect(a.calls.filter((c) => c.startsWith("front"))).toEqual(["front 100.83.83.30:8445"]);
  for (const bad of ["95.216.21.102:8445", "100.83.83.30:80", "100.83.83.30:3130", "100.83.83.30:8447", "100.83.83.30", "host:8445", "100.200.1.1:8445"]) expect([bad, (await a.push({ revision: "r3", app_front: bad })).state]).toEqual([bad, "failed"]);
  const down = await a.push({ revision: "r4", app_front: "100.64.0.9:8445" });
  expect(down.state).toBe("failed");
  expect(down.detail).toContain("100.64.0.9:8445");
  expect(a.calls.filter((c) => c.startsWith("front")).slice(-2)).toEqual(["front 100.64.0.9:8445", "front 100.83.83.30:8445"]);
  expect(a.config.read()).toMatchObject({ revision: "r2", front: { address: "100.83.83.30", port: 8445 } });
  // Unset: the listener goes.
  expect((await a.push({ revision: "r5" })).state).toBe("applied");
  expect(a.config.read().front).toBeNull();
  expect(a.calls.at(-1)).toBe("front none");
});

test("a revision whose exposure fails puts the old front door back too", async () => {
  const a = applier({ verifyOk: (e) => e.mode !== "public" });
  const r = await a.push({ exposure: "public", app_front: "100.83.83.30:8445" });
  expect(r.state).toBe("failed");
  expect(a.calls.filter((c) => c.startsWith("front"))).toEqual(["front 100.83.83.30:8445", "front none"]);
  expect(a.config.read().front).toBeNull();
});

test("a settings push waits for an update: the lock is shared, and busy leaves the revision for the next pass", async () => {
  const busy = setup({ lock: async () => null });
  const r = await busy.call("PUT", "/config", { revision: "r1", auto_update: true, timezone: "UTC", exposure: "local", foreign_enabled: [] });
  expect([r.status, r.body.error]).toEqual([409, "busy"]);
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

test("a dead-man URL is a public https address", async () => {
  const a = applier();
  for (const url of ["http://ping.example.test/x", "https://user:pw@ping.example.test/x", "https://localhost/x", "https://10.0.0.5/x", "https://169.254.169.254/latest", "https://metadata.internal/x", "not a url"]) {
    const r = await a.push({ deadman_url: url });
    expect([url, r.state]).toEqual([url, "failed"]);
  }
  expect((await a.push({ deadman_url: "https://ping.example.test/x" })).state).toBe("applied");
});

test("a revision that fails at the exposure leaves the old settings and the old foreign set", async () => {
  const a = applier({ verifyOk: (e) => e.mode !== "public" });
  await a.push({ revision: "r0", auto_update: true, foreign_enabled: ["voice"] });
  const r = await a.push({ revision: "r1", exposure: "public", auto_update: false, foreign_enabled: [] });
  expect(r.state).toBe("failed");
  expect(a.config.read()).toMatchObject({ revision: "r0", auto_update: true, foreign_enabled: ["voice"] });
  expect(a.calls.filter((c) => c.startsWith("foreign"))).toEqual(["foreign voice", "foreign ", "foreign voice"]);
});

test("status reports the release the last run failed and the pull-only retry the night re-files it by, null once cleared or superseded", async () => {
  const w = setup();
  await w.store.retryFailed(TARGET.release, new Date("2026-12-06T00:00:00Z"));
  const failed = (await w.call("GET", "/status")).body;
  // The first failure is not a retry: the record starts at 0.
  expect(failed.retry).toMatchObject({ release: TARGET.release, attempts: 0, after: "2026-12-06T18:00:00.000Z" });
  await w.store.retryFailed(TARGET.release, new Date("2026-12-07T00:00:00Z"));
  expect((await w.call("GET", "/status")).body.retry).toMatchObject({ release: TARGET.release, attempts: 1 });
  // Past the cap nothing is offered: the cause must be fixed, then Update now.
  await w.store.retryFailed(TARGET.release, new Date("2026-12-08T00:00:00Z"));
  await w.store.retryFailed(TARGET.release, new Date("2026-12-09T00:00:00Z"));
  expect((await w.store.retries())[TARGET.release]).toMatchObject({ attempts: 3 });
  expect((await w.call("GET", "/status")).body.retry).toMatchObject({ release: TARGET.release, attempts: 3 });
  // A success clears it; a release the running one already superseded is not offered.
  await w.store.retryClear(TARGET.release);
  expect((await w.call("GET", "/status")).body.retry).toBeNull();
  expect((await w.call("GET", "/status")).body.failed).toBeNull();
  const newer = setup();
  newer.fs.files.set(`${DIR}/state.json`, JSON.stringify(state("good", { to: { ...PREVIOUS, release: "core-2026.12.21" }, from: null, settled: true })));
  await newer.store.retryFailed("core-2026.12.20", new Date("2026-12-06T00:00:00Z"));
  expect((await newer.call("GET", "/status")).body.retry).toBeNull();
});

test("the updater refuses a night filing of a non-pull failure, so an older kernel cannot re-file it hourly; Update now starts it", async () => {
  const w = setup();
  w.fs.files.set(`${DIR}/state.json`, JSON.stringify(state("failed", { to: TARGET, from: PREVIOUS, last: "prepared" })));
  const night = await w.call("POST", "/update", { release: TARGET.release, review, nightly: true });
  expect([night.status, night.body.error]).toEqual([409, "retry_refused"]);
  expect(w.started).toEqual([]);
  // An absent field is an older kernel, whose Update now its night cannot be told apart from: it is let through rather than
  // taking away the owner's only recovery.
  expect((await w.call("POST", "/update", { release: TARGET.release, review })).status).toBe(202);
  await w.api.idle();
  expect(w.started).toEqual([TARGET.release]);
  expect((await w.call("POST", "/update", { release: TARGET.release, review, nightly: false })).status).toBe(202);
  await w.api.idle();
  expect(w.started).toEqual([TARGET.release, TARGET.release]);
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

test("an acknowledgement never overwrites an alert written meanwhile", async () => {
  const fs = memFs([]);
  const store = fileStore(DIR, fs);
  await store.alert("a1", "one");
  await Promise.all([store.ack(["a1"]), store.alert("a2", "two"), store.alert("a3", "three"), store.ack(["a2"])]);
  expect((await store.alerts()).map((a) => `${a.id}:${a.acked === true}`).sort()).toEqual(["a1:true", "a2:true", "a3:false"]);
});

test("app hostnames in other zones change only the tunnel's routes: no exposure switch, and a failure keeps the old routes", async () => {
  const a = applier({ routesOk: true });
  const cf = { exposure: "cloudflare", domain: "example.test" };
  expect((await a.push({ ...cf, app_hosts: ["roadmap.other.test", "roadmap.other.test"] })).state).toBe("applied");
  expect(a.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", hosts: ["roadmap.other.test"] });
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
  expect(a.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test" });
  // A connector that started but doesn't serve: the new routes are not kept and the old ones come back.
  const dead = applier({ verifyOk: (e) => !(e.mode === "cloudflare" && (e.hosts ?? []).length > 0) });
  await dead.push(cf);
  const dr = await dead.push({ ...cf, revision: "r2", app_hosts: ["a.other.test"] });
  expect(dr.state).toBe("failed");
  expect(dr.detail).toContain("did not answer with the new routes");
  expect(dead.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test" });
  expect(dead.calls.filter((c) => c.startsWith("routes"))).toEqual(["routes a.other.test", "routes "]);
  const down = applier({ routesOk: false });
  await down.push(cf);
  const r = await down.push({ ...cf, revision: "r2", app_hosts: ["a.other.test"] });
  expect(r.state).toBe("failed");
  expect(r.detail).toContain("cloudflared did not restart");
  expect(down.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test" });
  // The old routes were put back (the config and the tunnel), not left half changed.
  expect(down.calls.filter((c) => c.startsWith("routes"))).toEqual(["routes a.other.test", "routes "]);
  // A name the domain's wildcard covers is no change at all, and a name that can't be routed fails only a tunnel.
  const quiet = applier();
  await quiet.push(cf);
  const n = quiet.calls.length;
  expect((await quiet.push({ ...cf, revision: "r2", app_hosts: ["roadmap.example.test"] })).state).toBe("applied");
  expect(quiet.calls.length).toBe(n);
  expect((await quiet.push({ revision: "r3", exposure: "local", app_hosts: ["bad host", "xn--80ak6aa92e.xn--p1ai"] })).state).toBe("applied");
  expect((await quiet.push({ ...cf, revision: "r4", app_hosts: ["xn--80ak6aa92e.xn--p1ai"] })).state).toBe("applied");
  expect(quiet.exposure.read()).toEqual({ mode: "cloudflare", domain: "example.test", hosts: ["xn--80ak6aa92e.xn--p1ai"] });
});
