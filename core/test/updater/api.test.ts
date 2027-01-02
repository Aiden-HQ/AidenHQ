import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModuleServiceSpec } from "../../src/kinds/index.ts";
import { CheckDeferred, createUpdateLoop, updaterClient, type FullClient } from "../../src/lifecycle/index.ts";
import { Paths, Refused, createApi, fileStore, wire, type Available, type Config } from "../../src/updater/index.ts";
import { PREVIOUS, TARGET, h, manifest, memFs, source, state } from "./world.ts";
import { machine as fake, ok } from "./wire-world.ts";

type ApiDeps = Parameters<typeof createApi>[0];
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
    selfUpdate: async () => {
      throw new Error("no updater binary to replace");
    },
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

// The restart verb over wire's real recreate, wait and rejoin logic on a fake Docker: a service this host can restart is recreated and
// waited for; one after the recreate that did not come up is unknown, one refused before it is refused.
function docker(up: "ok" | "unhealthy" | "exited" | "refused") {
  const dir = mkdtempSync(join(tmpdir(), "ahq-restart-"));
  const paths = { ...Paths, opt: join(dir, "opt"), data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  for (const p of [paths.opt, paths.secrets, paths.data]) mkdirSync(p, { recursive: true });
  let id = "p1";
  let running = true;
  const calls: string[] = [];
  const exec: NonNullable<NonNullable<Parameters<typeof wire>[0]>["exec"]> = async (argv) => {
    const cmd = argv.join(" ");
    calls.push(cmd);
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (cmd.endsWith(" config --services")) return ok("kernel\nlauncher\ncode-review\npostgres\n");
    if (cmd.endsWith(" ps --all -q postgres")) return ok(`${id}\n`);
    if (cmd.endsWith(" ps -q postgres")) return ok(running ? `${id}\n` : "");
    if (cmd.endsWith(" ps -q kernel") || cmd.endsWith(" ps --all -q kernel")) return ok("k1\n");
    if (cmd.includes("--force-recreate")) {
      if (up === "refused") return { code: 1, out: "", err: "no such image" };
      id = "p2";
      running = up !== "exited";
      return up === "ok" ? ok() : { code: 1, out: "", err: up === "exited" ? "container aidenhq-postgres-1 exited (1)" : "container aidenhq-postgres-1 is unhealthy" };
    }
    if (argv[1] === "inspect") return ok(JSON.stringify({ aidenhq_internal: {} }));
    return ok();
  };
  const w = wire({ paths, dir, source: source(), say: () => {}, exec });
  const api = createApi(w.api);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await api.fetch(new Request(`http://updater${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { call, calls };
}

test("a restart recreates a service this host can restart and waits for it; the kernel and the launcher are refused", async () => {
  const d = docker("ok");
  expect((await d.call("GET", "/services")).body).toEqual({ services: ["code-review", "postgres"] });
  expect(await d.call("POST", "/restart", { service: "postgres" })).toEqual({ status: 200, body: { restarted: "postgres" } });
  // Compose's own wait: healthy for a service with a healthcheck, running for one without; no probe of its own.
  expect(d.calls).toContain(`docker compose -p ${"aidenhq"} -f ${d.calls.find((c) => c.includes("--force-recreate"))?.split(" -f ")[1]?.split(" ")[0]} up -d --force-recreate --no-deps --wait --wait-timeout 300 postgres`);
  expect(d.calls.some((c) => c.includes("pg_isready"))).toBe(false);
  const list = "code-review, postgres";
  expect((await d.call("POST", "/restart", { service: "kernel" })).body).toMatchObject({ error: "refused", why: `no service kernel (a service this host can restart: ${list})` });
  expect((await d.call("POST", "/restart", { service: "launcher" })).body).toMatchObject({ error: "refused", why: `no service launcher (a service this host can restart: ${list})` });
  expect((await d.call("POST", "/restart", { service: "a; rm -rf /" })).status).toBe(400);
  expect((await d.call("POST", "/restart", { service: "x", extra: 1 })).status).toBe(400);
  expect(d.calls.filter((c) => c.includes("--force-recreate"))).toHaveLength(1);
});

test("a failure after the recreate is unknown (never refused), one before it is refused", async () => {
  const unhealthy = await docker("unhealthy").call("POST", "/restart", { service: "postgres" });
  expect(unhealthy.body).toMatchObject({ error: "unknown" });
  expect(String(unhealthy.body.why)).toContain("recreated it, but it did not come up: container aidenhq-postgres-1 is unhealthy");
  // A replacement that exited before compose's wait returned is no longer running, but it was made.
  expect((await docker("exited").call("POST", "/restart", { service: "postgres" })).body).toMatchObject({ error: "unknown" });
  const refused = await docker("refused").call("POST", "/restart", { service: "postgres" });
  expect(refused).toMatchObject({ status: 409, body: { error: "refused" } });
  expect(String(refused.body.why)).toContain("restarting postgres failed: no such image");
});

// A recreated kernel: the compose-declared network at once, an app network back on the launcher's sweep a few polls later, and a module
// network only when the updater joins it again. The clock moves only by the restart's own polls (1 s); a deadline timer fires only for a
// join that hangs.
function recreatedKernel(o: { join?: "joins" | "fails" | "hangs"; holds?: string[] } = {}) {
  const holds = o.holds ?? ["aidenhq_internal", "aidenhq-app-notes"];
  let clock = 0;
  let polls = 0;
  let net = new Set(holds);
  const connected: string[] = [];
  const m = fake({
    exec: (argv) => {
      const cmd = argv.join(" ");
      if (cmd.endsWith(" ps -q kernel") || cmd.endsWith(" ps --all -q kernel")) return ok("k1\n");
      if (cmd.includes("--force-recreate")) return (net = new Set(holds.filter((n) => n === "aidenhq_internal"))), ok();
      if (argv[0] === "docker" && argv[1] === "inspect") {
        if (++polls === 4) for (const n of holds) if (n.startsWith("aidenhq-app-")) net.add(n);
        return ok(JSON.stringify(Object.fromEntries([...net].map((n) => [n, {}]))));
      }
      if (argv[0] === "docker" && argv[1] === "network" && argv[2] === "connect") {
        connected.push(argv[argv.length - 2]!);
        if (o.join === "fails") return { code: 1, out: "", err: "daemon busy" };
        if (o.join === "hangs") return new Promise<never>(() => {}) as never;
        net.add(argv[argv.length - 2]!);
        return ok();
      }
      if (argv[0] === "docker" && argv[1] === "network") return ok("");
      return undefined;
    },
    opts: { now: () => clock, sleep: (ms) => (ms === 1_000 ? Promise.resolve(void (clock += ms)) : ms === 300_000 && o.join === "hangs" ? Promise.resolve() : new Promise(() => {})) },
  });
  m.w.cfg.write({ ...m.w.cfg.read(), module_services: [spec("voice", "whisper")] });
  return { restart: () => m.w.api.restart("kernel"), connected: () => connected, held: () => [...net].sort(), clock: () => clock };
}

test("a kernel restart rejoins the module networks and waits for the app networks the launcher's sweep returns", async () => {
  const w = recreatedKernel();
  await w.restart();
  expect(w.connected().length).toBeGreaterThan(0);
  expect(w.held()).toEqual(expect.arrayContaining(["aidenhq-app-notes", "aidenhq_internal", ...w.connected()]));
  expect(w.clock()).toBeLessThan(10_000);
});

test("a join that fails is logged and left to the sweep; one that hangs is unknown; an app network never rejoined is unknown", async () => {
  const failing = recreatedKernel({ join: "fails" });
  await failing.restart();
  expect(failing.clock()).toBeLessThan(10_000);
  await expect(recreatedKernel({ join: "hangs" }).restart()).rejects.toThrow("to join its module networks");
  const stuck = recreatedKernel({ holds: ["aidenhq_internal", "aidenhq-sbx-gone"] });
  await expect(stuck.restart()).rejects.toThrow("to rejoin its networks: it may have restarted");
});

test("a restart while another updater command holds the lock is busy and restarts nothing", async () => {
  const w = setup({ lock: async () => null });
  expect((await w.call("POST", "/restart", { service: "code-review" })).body).toMatchObject({ error: "busy" });
  expect(w.restarted).toEqual([]);
  const failing = setup({ restart: async () => { throw new Refused("restarting code-review failed: no such image"); } });
  expect(await failing.call("POST", "/restart", { service: "code-review" })).toEqual({ status: 409, body: { error: "refused", why: "restarting code-review failed: no such image" } });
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
  const r = await w.call("POST", "/update", { release: "core-2099.1.1", review, nightly: true });
  expect(r.status).toBe(409);
  expect(r.body).toMatchObject({ error: "refused", why: "core-2099.1.1 is not a published release" });
  expect(w.started).toEqual([]);
});

test("an update without a review, or whose review names another manifest, gets 409 and starts no run", async () => {
  const w = setup();
  expect((await w.call("POST", "/update", { release: TARGET.release })).status).toBe(400);
  const other = await w.call("POST", "/update", { release: TARGET.release, nightly: true, review: { manifest_sha256: h("8"), verdict: "approved" } });
  expect(other.status).toBe(409);
  expect(other.body.error).toBe("review_mismatch");
  expect(w.started).toEqual([]);
});

test("a reviewed update starts the run; a second one during it is busy; force runs only the running release", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const w = setup({ run: () => gate });
  const first = await w.call("POST", "/update", { review, nightly: false });
  expect([first.status, first.body]).toEqual([202, { started: TARGET.release }]);
  const second = await w.call("POST", "/update", { review, nightly: false });
  expect([second.status, second.body.error]).toEqual([409, "busy"]);
  release();
  await w.api.idle();
  expect(w.started).toEqual([TARGET.release]);
  expect((await w.call("POST", "/update", { review, nightly: false, force: true })).body).toMatchObject({ error: "refused", why: "force re-runs only the running release" });
  // Another updater command holding the file lock is busy too.
  const locked = setup({ lock: async () => null });
  expect((await locked.call("POST", "/update", { review, nightly: false })).body.error).toBe("busy");
  expect(locked.started).toEqual([]);
});

type Live = { enabled: string[]; env: Record<string, Record<string, string>>; services: string[]; door: boolean };

// The settings push as the host meets it: wire's real stores, rendering and rollback over a fake machine in temp folders. A `bad`
// service makes the compose apply fail.
function machine(o: { upFails?: () => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-cfg-"));
  const paths = { ...Paths, opt: join(dir, "opt"), data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  for (const p of [paths.opt, paths.secrets, paths.data]) mkdirSync(p, { recursive: true });
  writeFileSync(join(paths.opt, "manifest.json"), `${JSON.stringify(manifest())}\n`);
  const alerts: string[] = [];
  let ran: Live = { enabled: [], env: {}, services: [], door: false };
  let applies = 0;
  const exec: NonNullable<NonNullable<Parameters<typeof wire>[0]>["exec"]> = async (argv) => {
    if (argv.includes("up") && argv.includes("--remove-orphans")) {
      applies++;
      const st = w.hostDeps.store.read();
      ran = { enabled: st.enabled, env: st.env, services: st.services.map((x) => `${x.module}/${x.service}`), door: st.door };
      const composeFile = join(paths.opt, "compose.yaml");
      if (o.upFails?.() || (existsSync(composeFile) && readFileSync(composeFile, "utf8").includes("svc-bad"))) return { code: 1, out: "", err: "docker compose up failed" };
    }
    return { code: 0, out: "", err: "" };
  };
  const w = wire({ paths, dir, source: source(), say: (l) => void alerts.push(l), exec });
  const push = (c: Partial<Config> = {}) => w.api.config({ revision: "r1", auto_update: true, timezone: "Asia/Dubai", exposure: "local", foreign_enabled: [], ...c });
  // What the host runs: the state the last compose apply was rendered from.
  const live = (): Live => ran;
  return { push, live, config: w.cfg, w, paths, applies: () => applies };
}

const spec = (module: string, service: string, o: Partial<ModuleServiceSpec> = {}): ModuleServiceSpec => ({ module, service, tier: "local", image: `docker.io/library/${service}@sha256:${"a".repeat(64)}`, port: 80, env: {}, volume: false, limits: { memoryMb: 128, cpus: 0.5, pids: 256 }, ...o });
const echo = spec("svc", "echo");
const BASE: Live = { enabled: [], env: {}, services: [], door: false };

// One push table: each row's pushes in order, the last push's result, and what the host runs and the stored settings hold after it.
const PUSHES: { name: string; pushes: Partial<Config>[]; result: { state: "applied" | "failed"; detail?: string }; live: Partial<Live>; stored: Record<string, unknown> }[] = [
  { name: "a settings change is applied and stored; the other settings are kept", pushes: [{ auto_update: false, deadman_url: "https://ping.example.test/x" }], result: { state: "applied" }, live: {}, stored: { auto_update: false, timezone: "Asia/Dubai", deadman_url: "https://ping.example.test/x", revision: "r1" } },
  { name: "a switch to cloudflare is refused: the mode is retired", pushes: [{ exposure: "cloudflare" }], result: { state: "failed" }, live: BASE, stored: { revision: "" } },
  { name: "module services arrive whole and are stored", pushes: [{ module_services: [echo] }], result: { state: "applied" }, live: { services: ["svc/echo"] }, stored: { module_services: [echo] } },
  { name: "a push that omits the services keeps them", pushes: [{ module_services: [echo] }, { revision: "r3", timezone: "UTC" }], result: { state: "applied" }, live: { services: ["svc/echo"] }, stored: { revision: "r3", timezone: "UTC", module_services: [echo] } },
  { name: "a failed module-service apply puts the old services back and keeps the old settings", pushes: [{ revision: "r0", module_services: [echo] }, { timezone: "UTC", module_services: [echo, spec("svc", "bad")] }], result: { state: "failed", detail: "docker compose up failed" }, live: { services: ["svc/echo"] }, stored: { revision: "r0", timezone: "Asia/Dubai", module_services: [echo] } },
  { name: "a repeated service is refused", pushes: [{ module_services: [echo, spec("svc", "echo", { port: 81 })] }], result: { state: "failed", detail: "module service svc/echo is listed twice" }, live: BASE, stored: { revision: "" } },
  { name: "a module service the kernel holds keeps running with its door", pushes: [{ module_services: [echo], module_door: true }, { revision: "r2", module_services: [], module_door: false, foreign_hold: ["svc"] }], result: { state: "applied" }, live: { services: ["svc/echo"], door: true }, stored: { module_services: [echo], module_door: true } },
  { name: "a service no longer held or listed is stopped, its door with it", pushes: [{ module_services: [echo], module_door: true }, { revision: "r3", module_services: [], module_door: false }], result: { state: "applied" }, live: { services: [], door: false }, stored: { module_services: [], module_door: false } },
];

for (const row of PUSHES) {
  test(`push: ${row.name}`, async () => {
    const m = machine();
    let r: Awaited<ReturnType<typeof m.push>> | undefined;
    for (const p of row.pushes) r = await m.push(p);
    expect(r?.state).toBe(row.result.state);
    if (row.result.detail) expect(r?.detail).toContain(row.result.detail);
    expect(m.live()).toMatchObject({ ...BASE, ...row.live });
    expect(m.config.read()).toMatchObject(row.stored);
  });
}

const VOICE = manifest({ images: { ...manifest().images, "voice-whisper": `ghcr.io/aiden-hq/voice-whisper@sha256:${"7".repeat(64)}` }, foreign: { voice: { image: "voice-whisper", service: { command: ["serve"], volumes: ["models:/models"] } } } });

test("a module the kernel holds keeps its service in the compose file until it is neither enabled nor held", async () => {
  const m = machine();
  writeFileSync(join(m.paths.opt, "manifest.json"), `${JSON.stringify(VOICE)}\n`);
  const compose = () => readFileSync(join(m.paths.opt, "compose.yaml"), "utf8");
  expect((await m.push({ foreign_enabled: ["voice"] })).state).toBe("applied");
  expect(compose()).toContain("\"voice-models\"");
  expect(m.config.read()).toMatchObject({ foreign_enabled: ["voice"] });
  expect((await m.push({ revision: "r2", foreign_enabled: [], foreign_hold: ["voice"] })).state).toBe("applied");
  expect(m.config.read()).toMatchObject({ foreign_enabled: ["voice"] });
  expect(compose()).toContain("\"voice-models\"");
  expect((await m.push({ revision: "r3", foreign_enabled: [] })).state).toBe("applied");
  expect(m.config.read()).toMatchObject({ foreign_enabled: [] });
  expect(compose()).not.toContain("\"voice-models\"");
});

// The route and the front door over a scripted host: pushes the route check or the front door refuses leave the old settings and tell
// the owner once.
const READY = { status: 200, body: "aidenhq-ready core-2026.12.20" };
function routed(o: { front?: boolean; board?: boolean } = {}) {
  const m = fake({
    gate: true,
    exec: (argv) => {
      const c = argv.slice(0, 2).join(" ");
      if (c === "ss -ltnH") return ok("LISTEN 0 4096 127.0.0.1:3121 0.0.0.0:*\nLISTEN 0 4096 127.0.0.1:3130 0.0.0.0:*");
      if (c === "tailscale status") return ok(JSON.stringify({ Self: { DNSName: "host.tailnet.ts.net.", TailscaleIPs: ["100.64.0.7"] } }));
      if (c === "ip -4") return ok("1.1.1.1 via 10.0.0.1 dev eth0 src 10.0.0.5");
      return undefined;
    },
    http: (url) => {
      if (url === "http://127.0.0.1:3121/ready") return READY;
      if (url === "http://127.0.0.1:3130/.aidenhq/live") return { status: 200, body: "aidenhq-gate" };
      if (o.front && url === "http://100.64.0.7:8445/.aidenhq/live") return { status: 200, body: "aidenhq-gate" };
      if (o.board && url === "https://host.tailnet.ts.net/ready") return READY;
      if (o.board && url.endsWith("/api/sign-in")) return { status: 200, body: '{"login":"password","issuer":null}' };
      if (url.endsWith("/v1/signin/routes")) return { status: 200, body: JSON.stringify({ callbacks: [] }) };
      return undefined;
    },
  });
  const push = (c: Partial<Config> = {}) => m.w.api.config({ revision: "r1", auto_update: true, timezone: "Asia/Dubai", exposure: "local", foreign_enabled: [], ...c });
  return { ...m, push, alerts: async () => (await m.w.store.alerts()).map((a) => a.text) };
}

test("a switch whose route does not answer keeps the old exposure and settings, and tells the owner once", async () => {
  const r = routed();
  const result = await r.push({ revision: "r2", exposure: "tailscale", timezone: "UTC" });
  expect(result.state).toBe("failed");
  expect(result.detail).toContain("tailscale:");
  expect(r.w.expo.read()).toMatchObject({ mode: "local" });
  expect(r.w.cfg.read()).toMatchObject({ timezone: "UTC", revision: "" });
  expect((await r.alerts()).filter((t) => t.includes("stays on local"))).toHaveLength(1);
});

test("a front door is brought up and stored only once the gate answers through it; one that does not is taken down again", async () => {
  const up = routed({ front: true, board: true });
  const good = await up.push({ exposure: "tailscale", app_front: "100.64.0.7:8445" });
  expect(good.state).toBe("applied");
  expect(up.w.cfg.read().front).toEqual({ address: "100.64.0.7", port: 8445 });
  const down = routed({ board: true });
  const bad = await down.push({ exposure: "tailscale", app_front: "100.64.0.7:8445" });
  expect(bad.state).toBe("failed");
  expect(bad.detail).toContain("the front door at 100.64.0.7:8445 did not come up");
  expect(down.w.cfg.read().front).toBeNull();
  expect(down.w.expo.read()).toMatchObject({ mode: "local" });
});

test("after a rollback that failed too, a push first undoes that apply again, and refuses while it can't", async () => {
  let down = true;
  const m = machine({ upFails: () => down });
  expect((await m.push({ module_services: [echo] })).detail).toContain("putting the previous settings back failed too");
  // The next push finds the marker: the host is not taken as running what the stores say.
  const refused = await m.push({ revision: "r2" });
  expect(refused.state).toBe("failed");
  expect(refused.detail).toContain("could not be undone");
  down = false;
  expect(await m.push({ revision: "r3" })).toEqual({ revision: "r3", state: "applied" });
  expect(m.live().services).toEqual([]);
});

test("a push that changes nothing on the host applies nothing: a startup push with every module held, the same specs in another order", async () => {
  const m = machine();
  const zed = spec("svc", "zed");
  await m.push({ module_services: [echo, zed], module_door: true });
  const compose = () => readFileSync(join(m.paths.opt, "compose.yaml"), "utf8");
  const before = compose();
  const applied = m.applies();
  await m.push({ revision: "r2", module_services: [], module_door: false, foreign_hold: ["svc"] });
  await m.push({ revision: "r3", module_services: [zed, echo], module_door: true, timezone: "UTC" });
  expect(compose()).toBe(before);
  expect(m.applies()).toBe(applied);
  expect(m.config.read()).toMatchObject({ revision: "r3", timezone: "UTC" });
});

test("the socket takes only the closed spec: a mount, an unpinned image or an extra field is a 400", async () => {
  const w = setup();
  const push = (module_services: unknown[]) => w.call("PUT", "/config", { revision: "r1", auto_update: true, timezone: "UTC", exposure: "local", foreign_enabled: [], module_services });
  expect((await push([{ module: "svc", service: "echo" }])).status).toBe(400);
  expect((await push([{ ...spec("svc", "echo"), volumes: ["/:/host"] }])).status).toBe(400);
  expect((await push([spec("svc", "echo", { image: "evil:latest" })])).status).toBe(400);
  expect((await push([spec("svc", "echo")])).status).toBe(200);
});

test("the night's filing is judged again under the lock for the verified release; Update now always starts", async () => {
  const clock = { t: new Date("2026-12-06T03:00:00Z") };
  const w = setup({ now: () => clock.t });
  w.fs.files.set(`${DIR}/state.json`, JSON.stringify(state("failed", { to: TARGET, from: PREVIOUS, last: "pulled" })));
  await w.store.retryFailed(TARGET.release, new Date("2026-12-06T00:00:00Z"));
  // A pre-stop failure in its backoff: the night waits; the owner's Update now starts.
  expect((await w.call("POST", "/update", { release: TARGET.release, review, nightly: true })).body).toMatchObject({ error: "not_due", why: "waiting for the retry backoff" });
  expect(w.started).toEqual([]);
  expect((await w.call("POST", "/update", { release: TARGET.release, review, nightly: false })).status).toBe(202);
  await w.api.idle();
  // Past the backoff, inside the window: the night files it.
  clock.t = new Date("2026-12-07T03:00:00Z");
  expect((await w.call("POST", "/update", { release: TARGET.release, review, nightly: true })).status).toBe(202);
  await w.api.idle();
  expect(w.started).toEqual([TARGET.release, TARGET.release]);
  // Outside the window the night never files.
  clock.t = new Date("2026-12-07T12:00:00Z");
  expect((await w.call("POST", "/update", { release: TARGET.release, review, nightly: true })).body).toMatchObject({ error: "not_due", why: "waiting for the night window" });
});

test("a release that waited through a night the host slept through installs once nothing runs; a night awake changes nothing", async () => {
  const day = (d: number, t: string) => Date.parse(`2026-12-${d}T${t}:00Z`);
  let busy = 1;
  const m = fake({ start: day(10, "16:00"), http: (url) => (url.endsWith("/v1/busy") ? { status: 200, body: JSON.stringify({ busy }) } : undefined) });
  await m.store.write(state("good", { to: PREVIOUS, from: null, settled: true }));
  const ran: string[] = [];
  const api = createApi({
    ...m.w.api,
    available: () => ({ release: TARGET.release, kernel: TARGET.kernel, manifest_sha256: SHA, upgrade: "auto", notes: [], manifest: {} }),
    verify: async () => ({ manifest: TARGET, sha256: SHA }),
    upgrade: async (to) => (ran.push(to.release), state("good", { to: PREVIOUS, from: null, settled: true })),
  });
  const night = async () => ((await (await api.fetch(new Request("http://updater/status"))).json()) as { night: { due: boolean; why: string } }).night;
  const file = () => api.fetch(new Request("http://updater/update", { method: "POST", body: JSON.stringify({ release: TARGET.release, review, nightly: true }) }));
  const awake = (from: number, to: number) => {
    for (m.clock.t = from; m.clock.t <= to; m.clock.t += 60_000) m.w.night.tick();
  };
  // Awake for the night, busy or not: the day after waits for the next window, as ever.
  awake(day(10, "16:00"), day(11, "09:00"));
  expect(await night()).toMatchObject({ due: false, why: "waiting for the night window" });
  // Asleep through the next one but for two short wakes: due once nothing runs.
  awake(day(11, "09:00"), day(11, "18:00"));
  awake(day(12, "02:10"), day(12, "02:12"));
  awake(day(12, "03:10"), day(12, "03:12"));
  m.clock.t = day(12, "09:00");
  expect(await night()).toMatchObject({ due: false, why: "this host was asleep for the night window: waiting until nothing runs" });
  expect((await file()).status).toBe(409);
  busy = 0;
  expect(await night()).toMatchObject({ due: true });
  expect((await file()).status).toBe(202);
  await api.idle();
  expect(ran).toEqual([TARGET.release]);
  // That night is made up for, whatever came of it: a later release waits for a night of its own.
  m.clock.t = day(12, "15:00");
  expect(await night()).toMatchObject({ due: false, why: "waiting for the night window" });
});

test("a spent GitHub budget answers 429 with the reset time; the kernel's loop checks again then, not an hour later", async () => {
  // The real error: the updater's own GitHub source answering 429 to a check.
  const limited = async () => {
    const dir = mkdtempSync(join(tmpdir(), "limited-"));
    await fileStore(dir).write(state("good", { to: PREVIOUS, from: null, settled: true }));
    const real = globalThis.fetch;
    globalThis.fetch = Object.assign(async () => new Response("slow down", { status: 429, headers: { "retry-after": "1200" } }), { preconnect: () => {} }) as typeof fetch;
    try {
      return await wire({ dir, say: () => {} }).api.check();
    } finally {
      globalThis.fetch = real;
    }
  };
  const once = limited().then(() => null, (e: unknown) => e);
  const w = setup({ check: async () => Promise.reject(await once) });
  const r = await w.call("POST", "/check");
  expect(r.status).toBe(429);
  expect(r.body).toMatchObject({ error: "rate_limited" });
  const resetAt = r.body.retry_at as number;
  expect(resetAt).toBeGreaterThan(Date.now() + 10 * 60_000);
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

test("status lists the telemetry capability and the install id; a pushed telemetry setting is recorded and kept when a push omits it", async () => {
  const m = fake({ opts: { telemetry: { env: {}, readFile: () => null } } });
  const api = createApi(m.w.api);
  const status = async () => (await (await api.fetch(new Request("http://updater/status"))).json()) as Record<string, unknown>;
  expect(await status()).toMatchObject({ capabilities: ["telemetry", "chain"], telemetry: null });
  await m.w.telemetry.ensure();
  const id: unknown = JSON.parse(readFileSync(join(m.dir, "telemetry.json"), "utf8")).install_id;
  expect((await status()).telemetry).toMatchObject({ install_id: id, off: false, off_reason: null });
  const put = (c: Partial<Config>) => api.fetch(new Request("http://updater/config", { method: "PUT", body: JSON.stringify({ revision: "r1", auto_update: true, timezone: "UTC", exposure: "local", foreign_enabled: [], ...c }) }));
  expect(await (await put({ telemetry: false })).json()).toMatchObject({ state: "applied" });
  expect(m.w.cfg.read().telemetry).toBe(false);
  expect(await (await put({ revision: "r2" })).json()).toMatchObject({ state: "applied" });
  expect(m.w.cfg.read().telemetry).toBe(false);
  expect((await status()).telemetry).toMatchObject({ install_id: id, off: true, off_reason: "setting" });
});
