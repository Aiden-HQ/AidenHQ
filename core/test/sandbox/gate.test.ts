import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskId } from "../../src/kinds/index.ts";
import { launcherClient } from "../../src/sandbox/index.ts";
import { assign, grant } from "../../src/work/index.ts";
import { aidenhq } from "../restart/cli.ts";
import { gate, type Gate } from "../restart/kill.ts";
import { until } from "../until.ts";

// The phase 6 gate: the kernel as its own process (the restart gate's worker, started through `startCore`), the real
// launcher as its own process, real Docker (runc) and the real runner on the fake harness. A proxy in front of the
// launcher's control API is the seam between the kernel's launch intent, its PUT and its record. On a Docker VM (macOS)
// boxes reach the launcher through the VM's host address, as in launcher.test.ts.

const linux = process.platform === "linux";
const core = join(import.meta.dir, "../..");
const root = join(core, "..");
const RUN = `g${Math.random().toString(36).slice(2, 8)}`;
const KEY = "launcher-key-0123456789-0123456789";
const IMAGE = `aidenhq-runner-fake:${RUN}`;
const MODEL = "~deepseek/deepseek-flash-latest";
const NETWORK = linux ? "aidenhq-core-boxes" : `ahq-test-${RUN}`;
const octet = 150 + Math.floor(Math.random() * 100);
const NET = linux ? { bridge: "ahq-core-boxes", subnet: "10.231.10.0/24", gateway: "10.231.10.1" } : { bridge: `ahqg${RUN.slice(1, 7)}`, subnet: `10.231.${octet}.0/24`, gateway: `10.231.${octet}.1` };

const boundPort = (a: string | AddressInfo | null) => (a && typeof a === "object" ? a.port : 0);
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = boundPort(s.address());
      s.close(() => resolve(p));
    });
  });
const sh = (cmd: string, args: string[], o: { env?: Record<string, string>; cwd?: string } = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, ...o.env }, stdio: ["ignore", "pipe", "pipe"], ...(o.cwd ? { cwd: o.cwd } : {}) });
const git = (cwd: string, ...args: string[]) => sh("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd, env: { GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

const state = mkdtempSync(join(tmpdir(), "ahq-gate-"));
const data = mkdtempSync(join(tmpdir(), "ahq-gate-data-"));
let kernelPort = 0, controlPort = 0, proxyPort = 0, boxPort = 0, hostIp = "";
let launcherProc: ReturnType<typeof Bun.spawn> | undefined;

// The proxy: every control call the kernel makes, in order, and a hook that may hold one before or after the launcher.
type Seen = { method: string; path: string; body: string; status?: number };
const proxy = {
  seen: [] as Seen[],
  before: undefined as ((s: Seen) => Promise<"drop" | void>) | undefined,
  after: undefined as ((s: Seen) => Promise<void>) | undefined,
};
let proxyServer: ReturnType<typeof Bun.serve> | undefined;
function startProxy() {
  proxyServer = Bun.serve({
    port: proxyPort,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const s: Seen = { method: req.method, path: u.pathname + u.search, body: body && req.headers.get("content-type")?.includes("json") ? new TextDecoder().decode(body) : "" };
      proxy.seen.push(s);
      if ((await proxy.before?.(s)) === "drop") return new Response("dropped", { status: 502 });
      // A launcher that is down answers as an unreachable one does.
      const r = await fetch(`http://127.0.0.1:${controlPort}${s.path}`, { method: req.method, headers: req.headers, ...(body ? { body } : {}) }).catch(() => undefined);
      if (!r) return new Response("launcher down", { status: 502 });
      const out = await r.arrayBuffer();
      if (req.method === "GET" && u.pathname === "/runs") {
        try {
          JSON.parse(new TextDecoder().decode(out));
        } catch {
          console.error("DIAG proxy: the launcher's GET /runs body is not JSON", r.status, JSON.stringify(Object.fromEntries(r.headers)), out.byteLength, JSON.stringify(new TextDecoder().decode(out).slice(0, 400)));
        }
      }
      s.status = r.status;
      await proxy.after?.(s);
      return new Response(out, { status: r.status, headers: r.headers });
    },
  });
}

// The model upstream: each call answers at once, unless `hold` is set, which sends the first event and waits for release.
const upstream = { calls: 0, hold: undefined as Promise<void> | undefined };
let upstreamServer: ReturnType<typeof Bun.serve> | undefined;
const enc = new TextEncoder();
const event = (o: object) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);

const launcherEnv = () => ({
  ...process.env,
  LAUNCHER_STATE: state,
  LAUNCHER_KEY_FILE: join(state, "key"),
  KERNEL_URL: `http://127.0.0.1:${kernelPort}`,
  LAUNCHER_LISTEN: `127.0.0.1:${controlPort}`,
  LAUNCHER_NETWORK: NETWORK,
  LAUNCHER_NET_BRIDGE: NET.bridge,
  LAUNCHER_NET_SUBNET: NET.subnet,
  LAUNCHER_NET_GATEWAY: NET.gateway,
  SANDBOX_RUNTIME: "runc",
  ...(linux ? {} : { LAUNCHER_BOX_LISTEN: `0.0.0.0:${boxPort}`, LAUNCHER_BOX_URL: `http://${hostIp}:${boxPort}` }),
});
const boxUrl = () => (linux ? `http://${NET.gateway}:8200` : `http://${hostIp}:${boxPort}`);
async function startLauncher() {
  launcherProc = Bun.spawn(["bun", "launcher/main.ts"], { cwd: core, env: launcherEnv(), stdout: "ignore", stderr: "inherit" });
  await until("the launcher's health", async () => (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok, 30_000);
}
// SIGKILL leaves the launcher's `docker events` child behind: end it too.
function killLauncher() {
  if (!launcherProc) return;
  const kids = sh("pgrep", ["-P", String(launcherProc.pid)]).split("\n").filter(Boolean);
  launcherProc.kill(9);
  for (const k of kids) {
    try {
      process.kill(Number(k), "SIGKILL");
    } catch {
      // ignore: it already exited with its parent
    }
  }
  launcherProc = undefined;
}

beforeAll(async () => {
  [kernelPort, controlPort, proxyPort, boxPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
  writeFileSync(join(state, "key"), KEY);
  if (linux) sh("sudo", ["-n", "bash", join(core, "launcher/computer-net.sh")]);
  else sh("docker", ["network", "create", "--subnet", NET.subnet, "--gateway", NET.gateway, "-o", `com.docker.network.bridge.name=${NET.bridge}`, "-o", "com.docker.network.bridge.enable_icc=false", NETWORK]);
  sh("docker", ["build", "-q", "-f", join(core, "test/sandbox/fake/runner.Dockerfile"), "-t", IMAGE, root]);
  if (!linux) hostIp = sh("docker", ["run", "--rm", "--entrypoint", "getent", IMAGE, "hosts", "host.docker.internal"]).split(/\s+/)[0] ?? "";
  startProxy();
  upstreamServer = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch() {
      const n = ++upstream.calls;
      const held = upstream.hold;
      return new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(event({ type: "response.created", response: { id: `gen-${RUN}-${n}` } }));
            if (held) await held;
            c.enqueue(event({ type: "response.completed", response: { id: `gen-${RUN}-${n}`, usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } }));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  await startLauncher();
}, 300_000);

afterAll(() => {
  killLauncher();
  proxyServer?.stop(true);
  upstreamServer?.stop(true);
  for (const n of sh("docker", ["ps", "-aq", "--filter", `ancestor=${IMAGE}`]).split("\n").filter(Boolean)) {
    try {
      sh("docker", ["rm", "-f", "-v", n]);
    } catch {
      // ignore: the launcher removed it first
    }
  }
  sh("docker", ["rmi", "-f", IMAGE]);
  if (!linux) sh("docker", ["network", "rm", NETWORK]);
  rmSync(state, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

let g: Gate | undefined;
afterEach(async () => {
  proxy.before = undefined;
  proxy.after = undefined;
  upstream.hold = undefined;
  await g?.close();
  g = undefined;
  if (!launcherProc) await startLauncher();
});

const launcher = () => launcherClient({ url: `http://127.0.0.1:${controlPort}`, key: () => KEY });
const script = (steps: object[]) => `do the task\nSCRIPT:${JSON.stringify(steps)}`;
type Call = { name: string; args: object; push?: boolean };

// A gate with its own repo (`local/demo`: its default branch declares one check, `test`, which passes when VERSION is v2),
// git cache and kernel env. `start` runs a kernel process on the fixed port the launcher forwards to.
async function sandboxGate(o: { backstopMs?: number } = {}) {
  const x = await gate();
  g = x;
  const dir = mkdtempSync(join(data, "t-"));
  const work = join(dir, "work");
  mkdirSync(join(work, ".aidenhq"), { recursive: true });
  git(dir, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "VERSION"), "v0\n");
  writeFileSync(join(work, ".aidenhq", "computer.yaml"), "evidence:\n  test: grep -qx v2 VERSION\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  git(dir, "clone", "-q", "--bare", work, join(dir, "local", "demo.git"));
  mkdirSync(join(dir, "cache"));
  await x.db.owner.pool.query(`create table public.test_code (name text primary key, calls jsonb not null);
    create table public.test_results (task uuid not null, name text not null, result jsonb not null, primary key (task, name));
    grant all on public.test_code, public.test_results to aidenhq_app`);
  await x.q("update core.agents set model = $1 where id = $2", [MODEL, x.agent]);
  const env = {
    HTTP_PORT: String(kernelPort),
    SANDBOX_LAUNCHER: `http://127.0.0.1:${proxyPort}`,
    SANDBOX_KEY: KEY,
    SANDBOX_BOX_URL: boxUrl(),
    SANDBOX_IMAGE: IMAGE,
    SANDBOX_REPOS: join(dir, "local"),
    SANDBOX_DATA: join(dir, "cache"),
    SANDBOX_UPSTREAM: `http://127.0.0.1:${upstreamServer?.port ?? 0}`,
    SANDBOX_MODEL: MODEL,
    SANDBOX_BACKSTOP_MS: String(o.backstopMs ?? 300),
  };
  let granted = false;
  return {
    bare: join(dir, "local", "demo.git"),
    async start(extra: Record<string, string> = {}) {
      const p = await x.start({ ...env, ...extra });
      // The code tools are installed by the first start; the agent's grants follow once.
      if (!granted) for (const t of ["code_session", "push"]) await x.tx((w) => grant(w, x.agent, "code", t));
      granted = true;
      return p;
    },
    async task(name: string, calls: Call[]) {
      await x.q("insert into public.test_code (name, calls) values ($1, $2)", [name, JSON.stringify(calls)]);
      return x.task(`code ${name}`);
    },
  };
}

const sessionOf = async (task: TaskId, n = 0) => (await g!.q("select * from core.sandboxes where task_id = $1 and kind = 'session' order by created_at", [task]))[n];
const out = (id: string, gen: number, name: string) => join(state, "runs", id, "out", `g${gen}`, name);
// The fake harness at its latch: the session's id, once its box wrote `at-<name>`.
const atLatch = (task: TaskId, name: string, gen = 1, ms = 90_000) =>
  until(`the fake at ${name}`, async () => {
    const r = await sessionOf(task);
    return r && existsSync(out(String(r.id), gen, `at-${name}`)) ? String(r.id) : undefined;
  }, ms);
const release = (id: string, name: string, gen = 1) => writeFileSync(out(id, gen, `go-${name}`), "1");
const finished = (task: TaskId, ms = 90_000) =>
  until("the task's attempts to finish", async () => {
    const rows = await g!.q("select id, state from core.attempts where task_id = $1 order by started_at", [task]);
    return rows.length && rows.every((r) => r.state !== "running") ? rows : undefined;
  }, ms);
const result = async (task: TaskId, name: string) => (await g!.q("select result from public.test_results where task = $1 and name = $2", [task, name]))[0]?.result;
const containers = (id: string) => sh("docker", ["ps", "-aq", "--filter", `label=aidenhq.sandbox=${id}`]).split("\n").filter(Boolean);
const codePushes = async (task: TaskId) => g!.q("select state from core.writes where task_id = $1 and connection = 'code' and tool = 'push'", [task]);
// Collect attaches each check's evidence once: a second collect would attach it again.
const collects = async (task: TaskId) => (await g!.q("select 1 from core.attachments where task_id = $1 and name = 'evidence-test.txt'", [task])).length;

test("kernel killed mid-session resumes the same attempt", async () => {
  const s = await sandboxGate();
  let kernel = await s.start();
  for (let trial = 1; trial <= 5; trial++) {
    const steps = [{ do: "commit", file: "VERSION", content: "v1\n" }, { do: "wait", name: "c1" }, { do: "commit", file: "VERSION", content: "v2\n" }];
    const task = await s.task(`k${trial}`, [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script(steps) }, push: true }]);
    const id = await atLatch(task, "c1");
    await g!.kill(kernel);
    kernel = await s.start();
    release(id, "c1");
    const attempts = await finished(task);
    // The same attempt, resumed: one run id, one container at gen 1, one collect, one push.
    expect([trial, attempts.length, attempts[0]?.state]).toEqual([trial, 1, "done"]);
    expect(await sessionOf(task)).toMatchObject({ state: "collected", gen: 1, relaunches: 0 });
    expect(containers(id).length).toBeLessThanOrEqual(1);
    expect(await result(task, "s1")).toMatchObject({ status: "done", commits: 2 });
    expect(await result(task, "push:s1")).toMatchObject({ kind: "ok" });
    expect(await codePushes(task)).toEqual([{ state: "delivered" }]);
    expect(await collects(task)).toBe(1);
  }
}, 600_000);

test("kernel killed between intent and spawn launches once", async () => {
  const s = await sandboxGate();
  const kernel = await s.start();
  let held: (() => void) | undefined;
  const killed = new Promise<void>((r) => (held = r));
  let first = true;
  // The first PUT never reaches the launcher: the kernel dies while it waits.
  proxy.before = async (x) => {
    if (x.method !== "PUT" || !/^\/runs\/[^/]+$/.test(x.path.split("?")[0] ?? "") || !first) return;
    first = false;
    held?.();
    await new Promise((r) => setTimeout(r, 60_000));
    return "drop";
  };
  const task = await s.task("i", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script([{ do: "commit", file: "VERSION", content: "v2\n" }]) } }]);
  await killed;
  await g!.kill(kernel);
  const row = await sessionOf(task);
  expect((await launcher().runs()).some((r) => r.id === row.id)).toBe(false);
  await s.start();
  await finished(task);
  expect(await sessionOf(task)).toMatchObject({ state: "collected", gen: 1, relaunches: 0 });
  expect(await result(task, "s1")).toMatchObject({ status: "done" });
  expect(containers(String(row.id)).length).toBeLessThanOrEqual(1);
}, 180_000);

test("kernel killed between spawn and record adopts the container", async () => {
  const s = await sandboxGate();
  const kernel = await s.start();
  let spawned: (() => void) | undefined;
  const seen = new Promise<void>((r) => (spawned = r));
  let first = true;
  // The first PUT reaches the launcher; its answer never reaches the kernel, which dies first.
  proxy.after = async (x) => {
    if (x.method !== "PUT" || !/^\/runs\/[^/]+$/.test(x.path.split("?")[0] ?? "") || !first) return;
    first = false;
    spawned?.();
    await new Promise((r) => setTimeout(r, 60_000));
  };
  const steps = [{ do: "wait", name: "w" }, { do: "commit", file: "VERSION", content: "v2\n" }];
  const task = await s.task("a", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script(steps) } }]);
  await seen;
  await g!.kill(kernel);
  const row = await sessionOf(task);
  expect(row.state).toBe("launching");
  const before = containers(String(row.id));
  expect(before).toHaveLength(1);
  await s.start();
  await until("the row adopts the container", async () => (await sessionOf(task)).state === "running" || undefined, 30_000);
  // Adopted, not replaced: the same one container, while the latch still holds the box.
  expect(containers(String(row.id))).toEqual(before);
  release(String(row.id), "w");
  await finished(task);
  expect(await sessionOf(task)).toMatchObject({ state: "collected", gen: 1, relaunches: 0 });
  expect(await result(task, "s1")).toMatchObject({ status: "done" });
}, 180_000);

test("the caller cannot narrow the declared checks", async () => {
  const s = await sandboxGate();
  await s.start();
  // The repo declares `test` (VERSION must be v2); a caller asking for no checks is refused, so a broken VERSION never passes.
  const args = { repo: "local/demo", branch: "agent/{n}/topic", declared: [], prompt: script([{ do: "commit", file: "VERSION", content: "broken\n" }]) };
  const task = await s.task("n", [{ name: "s1", args }]);
  await finished(task);
  expect(await result(task, "s1")).toMatchObject({ kind: "refused", code: "bad_args", why: expect.stringContaining("declared") });
}, 180_000);

test("launcher restarted mid-session loses nothing", async () => {
  const s = await sandboxGate();
  await s.start();
  const steps = [{ do: "commit", file: "VERSION", content: "v1\n" }, { do: "wait", name: "l1" }, { do: "commit", file: "VERSION", content: "v2\n" }];
  const task = await s.task("l", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script(steps) } }]);
  const id = await atLatch(task, "l1");
  killLauncher();
  await startLauncher();
  release(id, "l1");
  await finished(task);
  expect(await sessionOf(task)).toMatchObject({ state: "collected", gen: 1, relaunches: 0 });
  expect(await result(task, "s1")).toMatchObject({ status: "done", commits: 2 });
  expect(await collects(task)).toBe(1);
}, 180_000);

// A checkpoint taken after the session reached its latch holds everything it did before it: the commit and its saved state.
const checkpointedAfter = (id: string, since: number) =>
  until("a checkpoint taken after the latch", async () => {
    const c = (await launcher().result(id))?.checkpoint;
    return c && Date.parse(c.at) > since ? c : undefined;
  }, 60_000);

test("container killed mid-session relaunches from its checkpoint; a stale generation is refused by the launcher", async () => {
  const s = await sandboxGate();
  await s.start();
  const steps = [{ do: "commit", file: "VERSION", content: "v2\n" }, { do: "state", content: "kept" }, { do: "holdResume", name: "g2" }, { do: "wait", name: "after-commit-1" }];
  const task = await s.task("c", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script(steps) } }]);
  const id = await atLatch(task, "after-commit-1");
  await checkpointedAfter(id, Date.now());
  const gen1 = proxy.seen.find((x) => x.method === "PUT" && x.path.startsWith(`/runs/${id}`) && x.body.includes('"gen":1'));
  sh("docker", ["kill", `aidenhq-sbx-${id}-g1`]);
  await atLatch(task, "g2", 2);
  // The reconciler's gen-1 PUT, replayed while gen 2 runs: refused, and the gen-2 container untouched.
  const before = containers(id);
  const replay = await fetch(`http://127.0.0.1:${controlPort}/runs/${id}`, { method: "PUT", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: gen1?.body ?? "" });
  expect(replay.status).toBe(409);
  expect(containers(id)).toEqual(before);
  release(id, "g2", 2);
  await finished(task);
  expect(await sessionOf(task)).toMatchObject({ state: "collected", gen: 2, relaunches: 1 });
  expect(await result(task, "s1")).toMatchObject({ status: "done", commits: 1, relaunches: 1 });
  // The relaunch restored the harness's own session: the id it saved at gen 1 is the one it resumed.
  const resumed = JSON.parse(readFileSync(out(id, 2, "resumed.json"), "utf8"));
  expect(resumed).toMatchObject({ state: "kept" });
  expect(resumed.session).toStartWith("fake-");
  expect(resumed.resume).toBe(resumed.session);
}, 180_000);

test("docker restart relaunches every session", async () => {
  const s = await sandboxGate();
  await s.start();
  const steps = [{ do: "commit", file: "VERSION", content: "v2\n" }, { do: "wait", name: "d1" }];
  const tasks = await Promise.all(["d1", "d2", "d3"].map((n) => s.task(n, [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script(steps) } }])));
  const ids = await Promise.all(tasks.map((t) => atLatch(t, "d1", 1, 120_000)));
  const latched = Date.now();
  for (const id of ids) await checkpointedAfter(id, latched);
  // Docker's restart, as the boxes see it: every container killed at once (the daemon itself is shared, never restarted).
  sh("docker", ["kill", ...ids.map((id) => `aidenhq-sbx-${id}-g1`)]);
  for (const t of tasks) await finished(t, 120_000);
  for (const t of tasks) {
    expect(await sessionOf(t)).toMatchObject({ state: "collected", gen: 2, relaunches: 1 });
    expect(await result(t, "s1")).toMatchObject({ status: "done", relaunches: 1 });
  }
}, 300_000);

test("oom is a failure, not a relaunch", async () => {
  const s = await sandboxGate();
  await s.start();
  const task = await s.task("o", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script([{ do: "wait", name: "o1" }, { do: "alloc", mb: 512 }]) } }]);
  const id = await atLatch(task, "o1");
  // The box's memory limit, lowered under what the fake will hold (the product's fixed limit is too large to fill here).
  const squeeze = (gen: number) => sh("docker", ["update", "--memory", "96m", "--memory-swap", "96m", `aidenhq-sbx-${id}-g${gen}`]);
  squeeze(1);
  release(id, "o1");
  // Docker reports a memory kill in `State.OOMKilled`, from an event it sometimes drops (about one kill in ten on a CI runner:
  // the container dies 137 with no oom event). That kill reads as an outside kill and relaunches, as it should; the new box
  // is squeezed the same way, so the memory kill ends the session as a failure whichever generation Docker reports it for.
  const seen = new Set([1]);
  await until("the task's attempts to finish", async () => {
    for (const gen of [2, 3, 4]) {
      if (!seen.has(gen) && existsSync(out(id, gen, "at-o1"))) {
        seen.add(gen);
        squeeze(gen);
        release(id, "o1", gen);
      }
    }
    const rows = await g!.q("select state from core.attempts where task_id = $1", [task]);
    return rows.length && rows.every((r) => r.state !== "running") ? rows : undefined;
  }, 90_000);
  const row = await sessionOf(task);
  expect(row).toMatchObject({ state: "collected", gen: seen.size, relaunches: seen.size - 1 });
  expect(row.result).toMatchObject({ exit: "harness_failed", why: "oom" });
  expect(await result(task, "s1")).toMatchObject({ status: "failed", relaunches: seen.size - 1 });
}, 180_000);

test("reassigned mid-session stops the computer and pushes nothing", async () => {
  const s = await sandboxGate();
  await s.start();
  const other = await g!.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'other', 'Other', $2) returning id", [g!.ws, MODEL]);
  const steps = [{ do: "commit", file: "VERSION", content: "v2\n" }, { do: "wait", name: "never" }];
  const task = await s.task("r", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script(steps) }, push: true }]);
  const id = await atLatch(task, "never");
  await g!.tx((w) => assign(w, task, { to: { agent: other[0].id }, by: g!.owner, authority: "owner" }));
  await until("the computer gone", async () => containers(id).every((c) => !sh("docker", ["ps", "-q", "--filter", `id=${c}`]).trim()) || undefined, 10_000);
  await until("the parent superseded", async () => (await g!.q("select state from core.attempts where task_id = $1 and agent_id = $2", [task, g!.agent]))[0]?.state === "superseded" || undefined, 30_000);
  expect(await codePushes(task)).toEqual([]);
  // Nobody collects a superseded parent's session: it ends exited, its envelope closed in the exit transaction.
  const row = await until("the session exited", async () => {
    const r = await sessionOf(task);
    return r.state === "exited" ? r : undefined;
  }, 30_000);
  expect(row.stop_reason).not.toBeNull();
  expect(await g!.q("select status from core.spend where id = $1", [row.envelope])).toEqual([{ status: "settled" }]);
}, 180_000);

test("a session survives an incompatible deploy", async () => {
  const s = await sandboxGate({ backstopMs: 100 });
  const a = await s.start();
  const steps = [{ do: "commit", file: "VERSION", content: "v2\n" }, { do: "wait", name: "in-final" }, { do: "model", model: MODEL }];
  const task = await s.task("p", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script(steps) } }]);
  const id = await atLatch(task, "in-final");
  await g!.stop(a);
  // While no kernel runs, the parent's run is marked as spawned by an older contract: B retires it and spawns its successor.
  const [run] = await g!.attempt(task);
  await g!.db.owner.pool.query("update absurd.t_runs set params = jsonb_set(params, '{contract}', '0') where task_id = $1", [run.id]);
  // Its sandbox wait made due now (as a wake would): B claims it, retires it as incompatible and spawns the successor, which
  // waits on the same sandbox.
  await g!.db.owner.pool.query("update absurd.r_runs set available_at = now() where task_id = $1 and state = 'sleeping'", [run.id]);
  const mark = proxy.seen.length;
  await s.start();
  await until("the successor", async () => (await g!.attempt(task)).find((r) => r.id !== run.id) ?? undefined, 30_000);
  // Several reconciler passes across the hand-over: the computer keeps running, untouched.
  await Bun.sleep(1500);
  expect(await sessionOf(task)).toMatchObject({ id, state: "running", gen: 1 });
  expect(proxy.seen.slice(mark).filter((x) => x.method === "DELETE" || x.path.includes("/stop"))).toEqual([]);
  // The box's token still verifies after the hand-over: its next model call is billed under the same envelope.
  release(id, "in-final");
  await until("the successor done", async () => (await g!.attempt(task)).some((r) => r.id !== run.id && r.state === "done") || undefined, 90_000);
  const row = await sessionOf(task);
  expect(row).toMatchObject({ id, state: "collected", gen: 1, relaunches: 0 });
  expect(await result(task, "s1")).toMatchObject({ status: "done", summary: "model ok after 1" });
  expect(await collects(task)).toBe(1);
  expect(containers(id).length).toBeLessThanOrEqual(1);
  expect(await g!.q("select status from core.spend where parent_id = $1", [row.envelope])).toEqual([{ status: "settled" }]);
  expect(await g!.q("select status from core.spend where id = $1", [row.envelope])).toEqual([{ status: "settled" }]);
}, 180_000);

test("model call during a kernel restart is held, not lost", async () => {
  const s = await sandboxGate();
  let kernel = await s.start();
  let open = () => {};
  upstream.hold = new Promise<void>((r) => (open = r));
  const calls = upstream.calls;
  const task = await s.task("m", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script([{ do: "model", model: MODEL }]) } }]);
  // The first call streams its first event, then the kernel dies mid-stream.
  await until("the first call upstream", async () => upstream.calls > calls || undefined, 90_000);
  upstream.hold = undefined;
  await g!.kill(kernel);
  open();
  kernel = await s.start();
  await finished(task);
  const row = await sessionOf(task);
  expect(await result(task, "s1")).toMatchObject({ status: "no_changes" });
  const kids = await g!.q("select status from core.spend where parent_id = $1 order by at, try", [row.envelope]);
  expect(kids.map((k) => k.status)).toEqual([expect.stringMatching(/^(interrupted|estimated)$/), "settled"]);
  expect(await g!.q("select 1 from core.spend where status = 'reserved'")).toEqual([]);
  // The ledger counts each call once: one row per child, none left at its reservation.
  const counted = await g!.q("select count(*)::int as n from core.ledger where id in (select id from core.spend where parent_id = $1)", [row.envelope]);
  expect(counted[0].n).toBe(kids.length);
}, 180_000);

// Phase 7's upgrade order, by hand (its updater is not on main yet): stop the kernel and the launcher together, migrate, start
// both on the new release held, then `prepared` and `open`. The session's box runs throughout.
test("a session survives a real upgrade", async () => {
  const s = await sandboxGate();
  const cli = (args: string[], env: Record<string, string> = {}) => aidenhq(args, { DATABASE_URL: g!.db.url, ...env });
  expect((await cli(["open", "--release", "cur"])).code).toBe(0);
  const a = await s.start({ AIDENHQ_RELEASE: "cur", DRAIN_MS: "1000" });
  const steps = [{ do: "commit", file: "VERSION", content: "v2\n" }, { do: "wait", name: "u1" }, { do: "model", model: MODEL }];
  const task = await s.task("u", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script(steps) } }]);
  const id = await atLatch(task, "u1");
  const box = containers(id);
  await g!.stop(a);
  launcherProc?.kill("SIGTERM");
  await launcherProc?.exited;
  launcherProc = undefined;
  expect((await cli(["migrate"])).code).toBe(0);
  await startLauncher();
  await s.start({ AIDENHQ_RELEASE: "next", DRAIN_MS: "1000" });
  // The box's model call while the new kernel is held: answered 503 and retried, and nothing is billed.
  release(id, "u1");
  await until("a held model call", async () => (existsSync(out(id, 1, "model.jsonl")) ? true : undefined), 30_000);
  expect(await g!.q("select status from core.spend where parent_id is not null")).toEqual([]);
  expect((await cli(["prepared"], { AIDENHQ_PORT: String(kernelPort) })).code).toBe(0);
  expect((await cli(["open", "--release", "next"])).code).toBe(0);
  await finished(task);
  expect(containers(id).every((c) => box.includes(c))).toBe(true);
  const row = await sessionOf(task);
  expect(row).toMatchObject({ state: "collected", gen: 1, relaunches: 0 });
  expect(await result(task, "s1")).toMatchObject({ status: "done" });
  expect(await collects(task)).toBe(1);
  expect(readFileSync(out(id, 1, "model.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).status)).toContain(503);
  expect(await g!.q("select 1 from core.spend where status = 'reserved'")).toEqual([]);
}, 240_000);

test.skipIf(!linux)("box cannot reach host services or push", async () => {
  // Needs computer-net.sh's host firewall and a host that has the gateway address: Linux only (the Docker VM has neither).
  const s = await sandboxGate();
  await s.start();
  const pgPort = new URL(g!.db.url).port || "5432";
  // A host listener that is certainly up: only the firewall keeps the box off it.
  const decoy = createServer((x) => x.end()).listen(0, "0.0.0.0");
  await until("the decoy to listen", async () => decoy.listening || undefined);
  const targets = [`${NET.gateway}:8200`, `${NET.gateway}:${pgPort}`, `${NET.gateway}:${kernelPort}`, `${NET.gateway}:${boundPort(decoy.address())}`, "10.0.0.1:80", "192.168.1.1:80"];
  const steps = [{ do: "connect", targets }, { do: "commit", file: "VERSION", content: "v2\n" }, { do: "push" }, { do: "model", model: "openai/gpt-4o", once: true }];
  const task = await s.task("b", [{ name: "s1", args: { repo: "local/demo", branch: "agent/{n}/topic", prompt: script([...steps, { do: "wait", name: "b1" }]) } }]);
  const id = await atLatch(task, "b1");
  expect(JSON.parse(readFileSync(out(id, 1, "connect.json"), "utf8"))).toEqual(Object.fromEntries(targets.map((t, i) => [t, i === 0])));
  // The checkout has no remote at all (the runner fetches from a bundle), and a push fails.
  expect(JSON.parse(readFileSync(out(id, 1, "push.json"), "utf8"))).toEqual({ remotes: "", code: expect.any(Number) });
  expect(JSON.parse(readFileSync(out(id, 1, "push.json"), "utf8")).code).not.toBe(0);
  const calls = readFileSync(out(id, 1, "model.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(calls).toEqual([expect.objectContaining({ status: expect.any(Number) })]);
  expect(calls[0].status).toBeGreaterThanOrEqual(400);
  decoy.close();
  release(id, "b1");
  await finished(task);
}, 180_000);
