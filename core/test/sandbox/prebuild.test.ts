import { afterAll, beforeAll, expect, test } from "bun:test";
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
import { codePart } from "../../src/code/index.ts";

// Prebuilt repo images end to end: the prebuilder and reconciler (real Postgres), the real launcher, real Docker (runc), the
// pinned rootless BuildKit in a build box fed the base as an OCI layout, and a session on the real runner over the result.

const linux = process.platform === "linux";
const core = join(import.meta.dir, "../..");
const root = join(core, "..");
const RUN = `p${Math.random().toString(36).slice(2, 8)}`;
const KEY = "launcher-key-0123456789-0123456789";
const IMAGE = `aidenhq-runner-fake:${RUN}`;
const NETWORK = linux ? "aidenhq-core-boxes" : `ahq-test-${RUN}`;
const octet = 150 + Math.floor(Math.random() * 100);
const NET = linux ? { bridge: "ahq-core-boxes", subnet: "10.231.10.0/24", gateway: "10.231.10.1" } : { bridge: `ahqp${RUN.slice(1, 7)}`, subnet: `10.231.${octet}.0/24`, gateway: `10.231.${octet}.1` };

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

const state = mkdtempSync(join(tmpdir(), "ahq-pb-"));
const data = mkdtempSync(join(tmpdir(), "ahq-pb-data-"));
let kernelPort = 0, controlPort = 0, boxPort = 0, hostIp = "", proc: ReturnType<typeof Bun.spawn> | undefined;
let main = "";

// `local/demo`: its setup writes an ignored marker, keyed by its lockfile; its one check passes only with the marker.
const work = join(data, "work");
function makeRepo() {
  mkdirSync(join(work, ".aidenhq"), { recursive: true });
  git(data, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "VERSION"), "v0\n");
  writeFileSync(join(work, "lock.txt"), "1\n");
  writeFileSync(join(work, ".gitignore"), ".setup-marker\n");
  writeFileSync(join(work, ".aidenhq", "computer.yaml"), "setup: echo built > .setup-marker\ncache_key: [lock.txt]\nevidence:\n  test: test -f .setup-marker\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  main = git(work, "rev-parse", "HEAD");
  git(data, "clone", "-q", "--bare", work, join(data, "local", "demo.git"));
  git(work, "remote", "add", "bare", join(data, "local", "demo.git"));
}
// A new commit on the bare repo's default branch.
function commit(file: string, content: string) {
  writeFileSync(join(work, file), content);
  git(work, "commit", "-q", "-am", file);
  git(work, "push", "-q", "bare", "main");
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
  for (const i of sh("docker", ["images", "-q", "aidenhq-repo/local-demo"]).split("\n").filter(Boolean)) sh("docker", ["rmi", "-f", i]);
  sh("docker", ["rmi", "-f", IMAGE]);
  if (!linux) sh("docker", ["network", "rm", NETWORK]);
  rmSync(state, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

const limit = { max: 4 };
async function kernel() {
  const k = await world({
    parts: { code: codePart },
    http: { port: kernelPort },
    sandbox: {
      launcher: { url: `http://127.0.0.1:${controlPort}`, key: () => KEY, boxUrl: boxUrl() },
      codeHost: codeHostFor({ local: localCodeHost(join(data, "local")) }),
      dataDir: mkdtempSync(join(data, "kernel-")),
      scope: { listed: (repo) => repo.startsWith("local/"), agentsOrgs: () => [] },
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => IMAGE,
      computersMax: () => limit.max,
      backstopMs: 300,
      prebuildEveryMs: 3_600_000,
    },
  });
  // The repo the prebuilder covers: a project's.
  await k.tx((t) => t.tx.query("insert into core.projects (workspace_id, name, repos) values ($1, 'demo', '{local/demo}')", [t.ws]));
  return k;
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

const images = (x: World) => x.q("select cache_key, state, image, why from core.repo_images order by built_at nulls last");
// One prebuild pass, then its build run to the end.
async function prebuild(x: World) {
  await x.core.sandbox?.prebuild();
  await until("no build is running", async () => ((await x.q("select 1 from core.repo_images where state = 'building'")).length === 0 ? true : undefined), 25 * 60_000);
}

// One journey over one repo and its images, each phase building on the last: a build is seconds of BuildKit in a box, so separate
// tests would build the same images again.
test("a repo image builds once per cache key, a failed setup keeps the previous image, retention keeps two and never a used one, and a lost image falls back", async () => {
  const x = await kernel();
  try {
    await journey(x);
  } finally {
    await x.close();
  }
}, 90 * 60_000);

async function journey(x: World) {
  await buildsOncePerKey(x);
  await failedSetupKeepsPrevious(x);
  await retentionAndLostImage(x);
}

async function buildsOncePerKey(x: World) {
  // A changed cache key builds once. One computer: a build that is staging its base holds it, and still starts on it once staged.
  limit.max = 1;
  await prebuild(x);
  await prebuild(x);
  const first = await images(x);
  expect(first).toEqual([expect.objectContaining({ state: "ready", why: null })]);
  expect(await x.q("select 1 from core.sandboxes where kind = 'build'")).toHaveLength(1);
  // A commit that leaves the lockfile builds nothing; changing it builds once more.
  commit("VERSION", "v1\n");
  await prebuild(x);
  expect(await images(x)).toHaveLength(1);
  commit("lock.txt", "2\n");
  await prebuild(x);
  const two = await images(x);
  expect(two.map((r) => r.state)).toEqual(["ready", "ready"]);
  const newest = z.string().parse(two[1]?.image);
  expect(sh("docker", ["image", "inspect", "-f", "{{index .Config.Labels \"ai.aidenhq.keep\"}}", newest]).trim()).toBe("true");

  // A session on a new task starts from the newest image: the marker is there and setup did not run.
  const { agent, got } = await engineer(x, "eng1", () => [{ name: "s1", args: { repo: "local/demo", branch: "agent/p1/topic", prompt: script([{ do: "commit", file: "VERSION", content: "v9\n" }]) } }]);
  const task = await x.task(agent);
  await settled(x, task);
  expect(statusOf(got.get("s1"))).toBe("done");
  const row = await sessionOf(x, task);
  expect(row.image).toBe(newest);
  expect(await launcher().file(row.id, "setup.log", 1 << 20)).toBeUndefined();
  limit.max = 4;
}

async function failedSetupKeepsPrevious(x: World) {
  // A failed setup is visible, and sessions keep the previous image.
  const good = (await images(x)).filter((r) => r.state === "ready").at(-1);
  const builds = (await x.q("select 1 from core.sandboxes where kind = 'build'")).length;
  writeFileSync(join(work, ".aidenhq", "computer.yaml"), "setup: echo broken >&2; exit 3\ncache_key: [lock.txt]\nevidence:\n  test: \"true\"\n");
  git(work, "commit", "-q", "-am", "break setup");
  git(work, "push", "-q", "bare", "main");
  await prebuild(x);
  const all = await images(x);
  const failed = all.find((r) => r.state === "failed");
  expect(failed?.why).toContain("broken");
  // A failed key is not built again until it changes.
  await prebuild(x);
  expect(await x.q("select 1 from core.sandboxes where kind = 'build'")).toHaveLength(builds + 1);
  const { agent } = await engineer(x, "eng2", () => [{ name: "s1", args: { repo: "local/demo", branch: "agent/p2/topic", prompt: script([{ do: "commit", file: "VERSION", content: "v9\n" }]) } }]);
  const task = await x.task(agent);
  await settled(x, task);
  expect((await sessionOf(x, task)).image).toBe(good?.image);
}

async function retentionAndLostImage(x: World) {
  // Image retention keeps two and never a used one. A container (stopped) still uses the oldest of the two ready images: Docker keeps it, and so does the row, when a third is built.
  const oldest = z.string().parse((await images(x)).find((r) => r.state === "ready")?.image);
  const holder = `ahq-hold-${RUN}`;
  sh("docker", ["create", "--name", holder, oldest, "true"]);
  try {
    // The setup the previous test broke, mended.
    writeFileSync(join(work, ".aidenhq", "computer.yaml"), "setup: echo built > .setup-marker\ncache_key: [lock.txt]\nevidence:\n  test: test -f .setup-marker\n");
    git(work, "commit", "-q", "-am", "mend setup");
    commit("lock.txt", "a\n");
    await prebuild(x);
    // A pass of retention once the third is ready, with the holder still there: the oldest stays.
    await x.core.sandbox?.prebuild();
    const kept = (await images(x)).filter((r) => r.state === "ready").map((r) => r.image);
    expect(kept).toHaveLength(3);
    expect(kept).toContain(oldest);
  } finally {
    sh("docker", ["rm", "-f", holder]);
  }
  await x.core.sandbox?.prebuild();
  const left = (await images(x)).filter((r) => r.state === "ready").map((r) => r.image);
  expect(left).toHaveLength(2);
  expect(left).not.toContain(oldest);

  // A repo image Docker lost: the session starts on the computer image, and the stale row goes.
  for (const i of left) sh("docker", ["rmi", "-f", z.string().parse(i)]);
  const { agent, got } = await engineer(x, "eng3", () => [{ name: "s1", args: { repo: "local/demo", branch: "agent/p3/topic", prompt: script([{ do: "commit", file: "VERSION", content: "v8\n" }]) } }]);
  const task = await x.task(agent);
  await settled(x, task);
  expect(statusOf(got.get("s1"))).toBe("done");
  expect((await sessionOf(x, task)).image).toBeNull();
  expect((await images(x)).filter((r) => r.state === "ready")).toHaveLength(1);
}
