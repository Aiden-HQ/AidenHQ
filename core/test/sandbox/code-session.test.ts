import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { TaskId } from "../../src/kinds/index.ts";
import { codeHostFor, launcherClient, localCodeHost, type CodeResult } from "../../src/sandbox/index.ts";
import { comment, grant, type AttemptCtx } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

// code_session end to end: the kernel (real Postgres, its listener and reconciler), the real launcher as its own process,
// real Docker (runc) and the real runner on the fake harness, over a local bare repo. On a Docker VM (macOS) boxes reach
// the launcher through the VM's host address on a network of the same shape, as in launcher.test.ts.

const linux = process.platform === "linux";
const core = join(import.meta.dir, "../..");
const root = join(core, "..");
const RUN = `c${Math.random().toString(36).slice(2, 8)}`;
const KEY = "launcher-key-0123456789-0123456789";
const IMAGE = `aidenhq-runner-fake:${RUN}`;
const NETWORK = linux ? "aidenhq-core-boxes" : `ahq-test-${RUN}`;
const octet = 150 + Math.floor(Math.random() * 100);
const NET = linux ? { bridge: "ahq-core-boxes", subnet: "10.231.10.0/24", gateway: "10.231.10.1" } : { bridge: `ahqc${RUN.slice(1, 7)}`, subnet: `10.231.${octet}.0/24`, gateway: `10.231.${octet}.1` };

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

const state = mkdtempSync(join(tmpdir(), "ahq-cs-"));
const data = mkdtempSync(join(tmpdir(), "ahq-cs-data-"));
let kernelPort = 0, controlPort = 0, boxPort = 0, hostIp = "", proc: ReturnType<typeof Bun.spawn> | undefined;
let main = "";

// `local/demo`: its default branch declares one check, `test`, which passes only when VERSION is v2.
function makeRepo() {
  const work = join(data, "work");
  mkdirSync(join(work, ".aidenhq"), { recursive: true });
  git(data, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "VERSION"), "v0\n");
  writeFileSync(join(work, ".aidenhq", "computer.yaml"), "evidence:\n  test: grep -qx v2 VERSION\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  main = git(work, "rev-parse", "HEAD");
  git(data, "clone", "-q", "--bare", work, join(data, "local", "demo.git"));
}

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

beforeAll(async () => {
  [kernelPort, controlPort, boxPort] = [await freePort(), await freePort(), await freePort()];
  writeFileSync(join(state, "key"), KEY);
  if (linux) sh("sudo", ["-n", "bash", join(core, "launcher/computer-net.sh")]);
  else sh("docker", ["network", "create", "--subnet", NET.subnet, "--gateway", NET.gateway, "-o", `com.docker.network.bridge.name=${NET.bridge}`, "-o", "com.docker.network.bridge.enable_icc=false", NETWORK]);
  sh("docker", ["build", "-q", "-f", join(core, "test/sandbox/fake/runner.Dockerfile"), "-t", IMAGE, root]);
  if (!linux) hostIp = sh("docker", ["run", "--rm", "--entrypoint", "getent", IMAGE, "hosts", "host.docker.internal"]).split(/\s+/)[0] ?? "";
  makeRepo();
  proc = Bun.spawn(["bun", "launcher/main.ts"], { cwd: core, env: launcherEnv(), stdout: "ignore", stderr: "inherit" });
  await until("the launcher's health", async () => (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok, 30_000);
}, 300_000);

afterAll(() => {
  proc?.kill();
  for (const n of sh("docker", ["ps", "-aq", "--filter", `ancestor=${IMAGE}`]).split("\n").filter(Boolean)) sh("docker", ["rm", "-f", "-v", n]);
  sh("docker", ["rmi", "-f", IMAGE]);
  if (!linux) sh("docker", ["network", "rm", NETWORK]);
  rmSync(state, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const limit = { max: 4 };
async function kernel() {
  const x = await world({
    http: { port: kernelPort },
    sandbox: {
      launcher: { url: `http://127.0.0.1:${controlPort}`, key: () => KEY, boxUrl: boxUrl() },
      codeHost: codeHostFor({ local: localCodeHost(join(data, "local")) }),
      dataDir: mkdtempSync(join(data, "kernel-")),
      scope: { listed: (repo) => repo.startsWith("local/"), agentsOrgs: () => [] },
      publish: { instanceRepo: () => undefined, productRepo: () => undefined, platform: () => false, securityPrs: () => undefined },
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => IMAGE,
      computersMax: () => limit.max,
      backstopMs: 300,
    },
  });
  w = x;
  return x;
}
// The test reads the launcher directly (its port is known once the suite starts).
const launcher = () => launcherClient({ url: `http://127.0.0.1:${controlPort}`, key: () => KEY });
const script = (steps: object[]) => `do the task\nSCRIPT:${JSON.stringify(steps)}`;
type Got = CodeResult | { kind: "refused"; code: string; why: string };
const statusOf = (g: Got | undefined) => (g === undefined ? undefined : "kind" in g ? g.code : g.status);

// An agent granted the coding tool, whose body runs the given calls in order on each work item. A body replays from the top
// after its wait, so the calls depend only on the work item, and each result is kept by its call's name.
async function engineer(x: World, key: string, calls: (a: AttemptCtx) => Promise<{ name: string; args: object }[]> | { name: string; args: object }[]) {
  const a = await x.agent(key);
  await x.tx((t) => grant(t, a, "code", "code_session"));
  const got = new Map<string, Got>();
  x.bodies.set(a, async (ctx) => {
    const code = x.core.sandbox?.code;
    if (!code) throw new Error("no sandbox wired");
    for (const c of await calls(ctx)) got.set(c.name, await code.run(ctx, c.name, c.args));
    return {};
  });
  return { agent: a, got };
}
const assigned = (a: AttemptCtx) => a.inputs.some((n) => z.object({ kind: z.literal("assigned") }).safeParse(n.body).success);
// Docker's stop grace (10 s) and image starts outlast the fixture's 10 s wait.
const settled = (x: World, task: TaskId, n = 1) =>
  until(`${n} finished attempt(s)`, async () => (await x.q("select 1 from core.attempts where task_id = $1 and state <> 'running'", [task])).length >= n || undefined, 90_000);
const sessionOf = async (x: World, task: TaskId, n = 0) => (await x.q("select * from core.sandboxes where task_id = $1 order by created_at", [task]))[n];

test("code session runs, collects once and returns evidence", async () => {
  const x = await kernel();
  const args = { repo: "local/demo", branch: "agent/t1/topic", prompt: script([{ do: "commit", file: "VERSION", content: "v1\n" }, { do: "commit", file: "VERSION", content: "v2\n" }, { do: "say", text: "made it v2" }]) };
  // The same call twice: the second re-enters launch, the wait and collect for the same session.
  const runs: Got[] = [];
  const a = await x.agent("eng");
  await x.tx((t) => grant(t, a, "code", "code_session"));
  x.bodies.set(a, async (ctx) => {
    const code = x.core.sandbox?.code;
    if (!code) throw new Error("no sandbox wired");
    const one = await code.run(ctx, "s1", args);
    const two = await code.run(ctx, "s1", args);
    runs.splice(0, runs.length, one, two);
    return {};
  });
  const task = await x.task(a);
  await settled(x, task);
  const [first, again] = runs;
  expect(first).toMatchObject({ status: "done" });
  if (!first || "kind" in first) throw new Error("no result");
  expect(first).toMatchObject({ repo: "local/demo", branch: "agent/t1/topic", base: main, commits: 2, summary: "made it v2", provider: "openrouter" });
  expect(first.evidence).toEqual([expect.objectContaining({ name: "test", ok: true })]);
  // Re-entering collect returns what it stored and attaches nothing new.
  expect(again).toEqual(first);
  expect(await x.q("select name from core.attachments where task_id = $1", [task])).toEqual([{ name: "evidence-test.txt" }]);
  const row = await sessionOf(x, task);
  expect(row).toMatchObject({ state: "collected", status: "done" });
  expect(first.head).toBe(z.object({ head: z.string() }).parse(row.result).head);
  expect((await x.q("select status from core.spend where id = $1", [row.envelope]))[0]).toEqual({ status: "settled" });
  const [attempt] = await x.attempts(task);
  const steps = await x.steps(z.string().parse(attempt?.id));
  expect(steps.filter((s) => s.startsWith("code:") || s.includes(":sandbox:"))).toEqual(expect.arrayContaining(["code:s1:launch", "code:s1:collect"]));
  await until("the collected run's containers removed", async () => (await sessionOf(x, task)).removed_at !== null || undefined);
}, 120_000);

test("a session cannot change its own checks", async () => {
  const x = await kernel();
  const steps = [
    { do: "commit", file: ".aidenhq/computer.yaml", content: "evidence:\n  test: \"true\"\n" },
    { do: "commit", file: "VERSION", content: "broken\n" },
  ];
  const { agent, got } = await engineer(x, "eng", () => [{ name: "s1", args: { repo: "local/demo", branch: "agent/t2/topic", prompt: script(steps) } }]);
  const task = await x.task(agent);
  await settled(x, task);
  expect(statusOf(got.get("s1"))).toBe("checks_failed");
}, 120_000);

test("stop keeps the checkpoint", async () => {
  const x = await kernel();
  const { agent, got } = await engineer(x, "eng", async (a) => {
    if (assigned(a)) return [{ name: "s1", args: { repo: "local/demo", branch: "agent/t3/topic", prompt: script([{ do: "commit", file: "VERSION", content: "v1\n" }, { do: "state", content: "remembered" }, { do: "ready" }, { do: "sleep", ms: 120_000 }]) } }];
    const [prev] = await x.q("select id from core.sandboxes where task_id = $1 order by created_at limit 1", [a.task]);
    return [{ name: "s2", args: { repo: "local/demo", branch: "agent/t3/topic", prompt: "carry on", continue: z.string().parse(prev?.id) } }];
  });
  const task = await x.task(agent);
  const ready = await until("the session is ready", async () => {
    const r = await sessionOf(x, task);
    return r && (await launcher().file(r.id, "ready", 1024)) ? r : undefined;
  }, 90_000);
  // A checkpoint taken after the fake's changes (the next one past what stood when it was ready), then the owner stops it.
  const before = (await launcher().result(ready.id))?.checkpoint?.n ?? 0;
  await until("a checkpoint past the changes", async () => ((await launcher().result(ready.id))?.checkpoint?.n ?? 0) > before || undefined, 30_000);
  const first = await sessionOf(x, task);
  expect(await x.tx((t) => x.core.sandbox?.stop(t.tx, t.ws, first.id, x.owner) ?? Promise.resolve())).toBeUndefined();
  await settled(x, task);
  expect(statusOf(got.get("s1"))).toBe("stopped");

  // A follow-up on the same task resumes it: the first session's commit and harness state are there.
  await x.tx((t) => comment(t, task, { body: "follow up", by: x.owner }));
  await settled(x, task, 2);
  const second = await sessionOf(x, task, 1);
  const resumed = z.object({ log: z.string(), state: z.string() }).parse(JSON.parse(new TextDecoder().decode(await launcher().file(second.id, "resumed.json", 1 << 20))));
  expect(resumed.state).toBe("remembered");
  expect(resumed.log.split("\n").filter(Boolean)).toHaveLength(2);
}, 180_000);

test("deadline stops a hung harness", async () => {
  const x = await kernel();
  const { agent, got } = await engineer(x, "eng", () => [{ name: "s1", args: { repo: "local/demo", branch: "agent/t4/topic", prompt: script([{ do: "hang" }]), timeoutMin: 1 } }]);
  const task = await x.task(agent);
  await until("the session runs", async () => (await sessionOf(x, task))?.state === "running" || undefined, 60_000);
  // Past its deadline and the stop grace: the reconciler stops it, and SIGTERM is ignored, so the stop kills it.
  x.clock.offsetMs = 17 * 60_000;
  await settled(x, task);
  expect(["timed_out", "lost"]).toContain(statusOf(got.get("s1")) ?? "none");
}, 120_000);

test("queued until a computer frees", async () => {
  const x = await kernel();
  limit.max = 1;
  try {
    const long = await engineer(x, "a", () => [{ name: "s1", args: { repo: "local/demo", branch: "agent/t5/a", prompt: script([{ do: "sleep", ms: 60_000 }]) } }]);
    const short = await engineer(x, "b", () => [{ name: "s1", args: { repo: "local/demo", branch: "agent/t5/b", prompt: script([{ do: "commit", file: "VERSION", content: "v2\n" }]) } }]);
    const ta = await x.task(long.agent);
    await until("the first session runs", async () => (await sessionOf(x, ta))?.state === "running" || undefined, 60_000);
    const tb = await x.task(short.agent);
    await until("the second session's row", async () => (await sessionOf(x, tb)) ?? undefined);
    // Two full passes have seen it, and neither started it.
    await x.core.sandbox?.pass();
    await x.core.sandbox?.pass();
    const queued = await sessionOf(x, tb);
    expect(queued.state).toBe("launching");
    expect((await launcher().runs()).some((r) => r.id === queued.id)).toBe(false);
    // Raising the setting starts it at the next pass.
    limit.max = 2;
    await settled(x, tb);
    expect(statusOf(short.got.get("s1"))).toBe("done");
    const first = await sessionOf(x, ta);
    await x.tx((t) => x.core.sandbox?.stop(t.tx, t.ws, first.id, x.owner) ?? Promise.resolve());
    await settled(x, ta);
  } finally {
    limit.max = 4;
  }
}, 180_000);

test("review loop: a follow-up continues the session and its push fast-forwards", async () => {
  const x = await kernel();
  const a = await x.agent("eng");
  for (const t of ["code_session", "push"]) await x.tx((g) => grant(g, a, "code", t));
  const pushes = new Map<string, unknown>();
  x.bodies.set(a, async (ctx) => {
    const code = x.core.sandbox?.code;
    if (!code) throw new Error("no sandbox wired");
    const [t] = await x.q("select number from core.tasks where id = $1", [ctx.task]);
    const branch = `agent/${String(t.number)}/topic`;
    if (assigned(ctx)) {
      const r = await code.run(ctx, "s1", { repo: "local/demo", branch, prompt: script([{ do: "commit", file: "VERSION", content: "v1\n" }, { do: "state", content: "first" }]) });
      if ("kind" in r) throw new Error(r.why);
      pushes.set("p1", await ctx.tool("p1", { connection: "code", tool: "push", args: { session: r.session } }));
      return {};
    }
    // A recorded review finding reached the agent as input: it continues the session with the fix, and pushes again.
    const [prev] = await x.q("select id from core.sandboxes where task_id = $1 order by created_at limit 1", [ctx.task]);
    const r = await code.run(ctx, "s2", { repo: "local/demo", branch, continue: z.string().parse(prev?.id), prompt: `fix the finding\nSCRIPT:${JSON.stringify([{ do: "commit", file: "VERSION", content: "v2\n" }])}` });
    if ("kind" in r) throw new Error(r.why);
    pushes.set("p2", await ctx.tool("p2", { connection: "code", tool: "push", args: { session: r.session } }));
    return {};
  });
  const task = await x.task(a);
  await settled(x, task);
  expect(pushes.get("p1")).toMatchObject({ kind: "ok" });
  const [t] = await x.q("select number from core.tasks where id = $1", [task]);
  const ref = `refs/heads/agent/${String(t.number)}/topic`;
  const bare = join(data, "local", "demo.git");
  const first = git(bare, "rev-parse", ref);
  await x.tx((g) => comment(g, task, { body: "review: VERSION must be v2", by: x.owner }));
  await settled(x, task, 2);
  expect(pushes.get("p2")).toMatchObject({ kind: "ok" });
  const second = git(bare, "rev-parse", ref);
  expect(git(bare, "rev-parse", `${second}^`)).toBe(first);
  // The harness's own session came back with its state, and got the new instruction.
  const s2 = await sessionOf(x, task, 1);
  const resumed = z.object({ state: z.string(), session: z.string(), prompt: z.string() }).parse(JSON.parse(new TextDecoder().decode(await launcher().file(s2.id, "resumed.json", 1 << 20))));
  expect(resumed.state).toBe("first");
  expect(resumed.session).toStartWith("fake-");
  expect(resumed.prompt).toContain("fix the finding");
}, 180_000);
