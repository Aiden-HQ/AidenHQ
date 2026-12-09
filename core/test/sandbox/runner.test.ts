import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionResult, SessionSpec } from "../../launcher/protocol.ts";
import { codex } from "../../image/runner/harness-codex.ts";
import { until } from "../until.ts";

// The real runner on the fake harness, in real Docker, through plain `docker run` with a host folder at /aidenhq-out and a stub
// kernel that serves the repo's bundle from a local bare repo.

const ROOT = join(import.meta.dir, "..", "..", "..");
const IMAGE = "aidenhq-runner-fake:test";
const TOKEN = "fake-sandbox-token";
const ident = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...ident, ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();

const tmp = mkdtempSync(join(tmpdir(), "runner-test-"));
const containers = new Set<string>();
let kernel: ReturnType<typeof Bun.serve>;
let bare: string;
let base: string;
let later: string;

// A repo whose base commit has a pre-commit hook that refuses a commit holding a file named BLOCK.
function makeRepo() {
  const work = join(tmp, "work");
  bare = join(tmp, "demo.git");
  mkdirSync(join(work, ".githooks"), { recursive: true });
  git(tmp, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "VERSION"), "v0\n");
  writeFileSync(join(work, "package.json"), '{"name":"demo"}\n');
  writeFileSync(join(work, ".githooks", "pre-commit"), '#!/bin/sh\n[ -e BLOCK ] && { echo "BLOCK is not allowed" >&2; exit 1; }\nexit 0\n', { mode: 0o755 });
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  base = git(work, "rev-parse", "HEAD");
  writeFileSync(join(work, "package.json"), '{"name":"demo","dependencies":{}}\n');
  git(work, "commit", "-q", "-am", "dependencies changed");
  later = git(work, "rev-parse", "HEAD");
  git(tmp, "clone", "-q", "--bare", work, bare);
  git(bare, "bundle", "create", join(tmp, "served.bundle"), "--all");
}

beforeAll(() => {
  makeRepo();
  kernel = Bun.serve({
    port: 0,
    hostname: "0.0.0.0",
    fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
      // The run's tools: served at once (the agent run waits until they are).
      if (url.pathname === "/mcp") return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
      if (!/^\/git\/acme\/demo\/bundle$/.test(url.pathname)) return new Response("no", { status: 404 });
      return new Response(Bun.file(join(tmp, "served.bundle")));
    },
  });
  const built = spawnSync("docker", ["build", "-q", "-f", join(ROOT, "core/test/sandbox/fake/runner.Dockerfile"), "-t", IMAGE, ROOT], { encoding: "utf8" });
  if (built.status !== 0) throw new Error(`the fake runner image did not build: ${built.stderr}`);
}, 300_000);

afterAll(() => {
  for (const c of containers) spawnSync("docker", ["rm", "-f", c]);
  void kernel.stop(true);
  spawnSync("chmod", ["-R", "u+w", tmp]); // the also repos are read-only
  rmSync(tmp, { recursive: true, force: true });
});

type Box = { name: string; out: string; ws: string; in: string };
type Opts = { agent?: object; also?: string[]; baseSha?: string; branch?: string; script?: object[]; computer?: object; declared?: string[]; deadlineMs?: number; resumeFrom?: { sandbox: string; checkpoint: number }; box?: Box; env?: Record<string, string> };

let counter = 0;
function newBox(): Box {
  const id = `b${++counter}${Math.random().toString(36).slice(2, 6)}`;
  const dir = join(tmp, id);
  for (const d of ["out", "ws", "in"]) mkdirSync(join(dir, d), { recursive: true });
  return { name: id, out: join(dir, "out"), ws: join(dir, "ws"), in: join(dir, "in") };
}

// Starts a runner container and returns it before it ends.
function start(o: Opts): Box {
  const box = o.box ?? newBox();
  const deadlineAt = new Date(Date.now() + (o.deadlineMs ?? 120_000)).toISOString();
  const kernelUrl = `http://host.docker.internal:${kernel.port}`;
  const agentSpec = o.agent && {
    sandbox: box.name, mode: "agent", prompt: "short", fullPrompt: "FULL", handbook: "# Handbook\n", fresh: false, web: true, repos: [], agent: "Aiden", harness: "codex",
    model: "fake-model", effort: "high", models: ["fake-model"], skills: [], deadlineAt, kernelUrl, ...o.agent,
  };
  const spec = agentSpec ? SessionSpec.parse(agentSpec) : SessionSpec.parse({
    sandbox: box.name, repo: "acme/demo", branch: o.branch ?? "agent/t1", base: o.baseSha ?? base, also: o.also ?? [],
    prompt: `SCRIPT:${JSON.stringify(o.script ?? [])}`, preamble: "", agent: "Engineer", harness: "codex", model: "fake-model", effort: "high", models: ["fake-model"], skills: [],
    computer: o.computer ?? {}, computerFrom: base, declared: o.declared ?? [], deadlineAt,
    ...(o.resumeFrom ? { resumeFrom: o.resumeFrom } : {}), kernelUrl,
  });
  writeFileSync(join(box.out, "session.json"), JSON.stringify(spec));
  const envArgs = Object.entries({ AIDENHQ_SANDBOX_TOKEN: TOKEN, AIDENHQ_CHECKPOINT_MIN_MS: "300", AIDENHQ_CHECKPOINT_MAX_MS: "2000", HOME: "/tmp", ...o.env }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const uid = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
  execFileSync("docker", ["run", "-d", "--name", box.name, "--user", uid, "--add-host", "host.docker.internal:host-gateway", ...envArgs,
    "-v", `${box.out}:/aidenhq-out`, "-v", `${box.ws}:/workspace`, "-v", `${box.in}:/aidenhq-in:ro`, IMAGE]);
  containers.add(box.name);
  return box;
}

// Never a spawnSync: the stub kernel lives in this process and must keep answering while the box runs.
const wait = async (name: string) => void (await Bun.spawn(["docker", "wait", name], { stdout: "ignore" }).exited);

const resultOf = (box: Box) => SessionResult.parse(JSON.parse(readFileSync(join(box.out, "result.json"), "utf8")));

async function run(o: Opts) {
  const box = start(o);
  await wait(box.name);
  const result = resultOf(box);
  return { box, result };
}

// Not trimmed: the first status column may be a space.
const status = (box: Box) => execFileSync("git", ["status", "--porcelain"], { cwd: repoOf(box), encoding: "utf8" }).split("\n").filter(Boolean).sort();

const repoOf = (box: Box) => join(box.ws, "repo");

test.concurrent("evidence is bound to the head", async () => {
  const computer = { evidence: { test: "grep -qx v2 VERSION" } };
  const { box, result } = await run({ computer, declared: ["test"], script: [{ do: "commit", file: "VERSION", content: "v1\n" }, { do: "commit", file: "VERSION", content: "v2\n" }] });
  const head = git(repoOf(box), "rev-parse", "HEAD");
  expect(result.exit).toBe("done");
  expect(result.commits).toBe(2);
  expect(result.evidence).toHaveLength(1);
  expect(result.evidence[0]).toMatchObject({ name: "test", at: head, exitCode: 0 });

  // The tree at the head fails the test, and an uncommitted edit that would pass it is not what is measured.
  const failing = await run({ computer, declared: ["test"], branch: "agent/t2", script: [{ do: "commit", file: "VERSION", content: "bad\n" }, { do: "write", file: "VERSION", content: "v2\n" }] });
  expect(failing.result.dirty).toBe(true);
  expect(failing.result.evidence[0]).toMatchObject({ at: git(repoOf(failing.box), "rev-parse", "HEAD"), exitCode: 1 });

  // A check that changes the tree it measured is not bound to the head, whatever its exit code.
  const mutating = await run({ computer: { evidence: { test: "echo changed >> VERSION" } }, declared: ["test"], branch: "agent/t3", script: [{ do: "commit", file: "VERSION", content: "v1\n" }] });
  expect(mutating.result.evidence[0]).toMatchObject({ exitCode: 1 });
  expect(mutating.result.evidence[0]?.output).toContain("not bound");
}, 180_000);

// Waits until the fake has made its changes and a checkpoint holds them (it says `ready` then), then kills the container.
async function killAfterCheckpoint(box: Box) {
  await until("the fake's changes in a checkpoint", async () => existsSync(join(box.out, "ready")), 60_000);
  execFileSync("docker", ["kill", box.name]);
  expect(existsSync(join(box.out, "result.json"))).toBe(false);
}

function resume(from: Box, branch: string) {
  const dirs = readdirSync(join(from.out, "checkpoint")).filter((n) => /^\d+$/.test(n)).sort((a, b) => Number(a) - Number(b));
  const n = Number(dirs.at(-1));
  const next = newBox();
  cpSync(join(from.out, "checkpoint", String(n)), join(next.in, "checkpoint"), { recursive: true });
  return start({ box: next, branch, resumeFrom: { sandbox: from.name, checkpoint: n } });
}

test.concurrent("a session resumes from its checkpoint", async () => {
  const first = start({
    script: [
      { do: "state", content: "harness state" },
      { do: "commit", file: "VERSION", content: "v1\n" },
      { do: "write", file: "package.json", content: "unstaged\n" },
      { do: "stage", file: "staged.txt", content: "staged\n" },
      { do: "delete", file: ".githooks/pre-commit" },
      { do: "write", file: "untracked.txt", content: "untracked\n" },
      { do: "ready" },
      { do: "sleep", ms: 300_000 },
    ],
  });
  await killAfterCheckpoint(first);
  const before = status(first);
  expect(before).toEqual([" D .githooks/pre-commit", " M package.json", "?? untracked.txt", "A  staged.txt"].sort());

  const second = resume(first, "agent/t1");
  await wait(second.name);
  expect(resultOf(second)).toMatchObject({ exit: "done" });
  const resumed = JSON.parse(readFileSync(join(second.out, "resumed.json"), "utf8"));
  expect(resumed.status.split("\n").filter(Boolean).sort()).toEqual(before);
  expect(resumed.log.trim().split("\n")).toHaveLength(2);
  expect(resumed.state).toBe("harness state");
  expect(resumed.resume).toMatch(/^fake-/);
  expect(resultOf(second)).toMatchObject({ exit: "done", harnessSession: resumed.resume });
}, 240_000);

test.concurrent("a checkpoint before the first commit restores", async () => {
  const first = start({ script: [{ do: "write", file: "VERSION", content: "edited\n" }, { do: "stage", file: "new.txt", content: "new\n" }, { do: "write", file: "loose.txt", content: "loose\n" }, { do: "ready" }, { do: "sleep", ms: 300_000 }] });
  await killAfterCheckpoint(first);
  const before = status(first);
  expect(before).toHaveLength(3);

  const second = resume(first, "agent/t1");
  await wait(second.name);
  expect(resultOf(second)).toMatchObject({ exit: "done" });
  const resumed = JSON.parse(readFileSync(join(second.out, "resumed.json"), "utf8"));
  expect(resumed.status.split("\n").filter(Boolean).sort()).toEqual(before);
  expect(resumed.log.trim().split("\n")).toHaveLength(1);
  expect(resumed.log.trim()).toBe(base);
}, 240_000);

test.concurrent("deadline still writes a result", async () => {
  const { box, result } = await run({ deadlineMs: 10_000, script: [{ do: "write", file: "work.txt", content: "w\n" }, { do: "sleep", ms: 120_000 }] });
  expect(result.exit).toBe("timeout");
  expect(result.dirty).toBe(true);
  expect(result.checkpoint).toBeGreaterThanOrEqual(1);
  expect(existsSync(join(box.out, "checkpoint", String(result.checkpoint), "state.bundle"))).toBe(true);
}, 120_000);

test.concurrent("setup reruns only when the cache key changed", async () => {
  const computer = { setup: "echo ran >> /workspace/setup-count", cache_key: ["package.json"] };
  const count = (box: Box) => readFileSync(join(box.ws, "setup-count"), "utf8").trim().split("\n").length;
  const first = await run({ computer, branch: "agent/s1" });
  expect(first.result.exit).toBe("done");
  expect(count(first.box)).toBe(1);

  const same = await run({ computer, branch: "agent/s2", box: { ...newBox(), ws: first.box.ws } });
  expect(same.result.exit).toBe("done");
  expect(count(same.box)).toBe(1);

  const changed = await run({ computer, branch: "agent/s3", baseSha: later, box: { ...newBox(), ws: first.box.ws } });
  expect(changed.result.exit).toBe("done");
  expect(count(changed.box)).toBe(2);

  // A changed declaration is not the marked one, whatever the files say.
  const redeclared = await run({ computer: { ...computer, setup: `${computer.setup} # again` }, branch: "agent/s4", baseSha: later, box: { ...newBox(), ws: first.box.ws } });
  expect(redeclared.result.exit).toBe("done");
  expect(count(redeclared.box)).toBe(3);
}, 240_000);

test.concurrent("service never ready fails loudly", async () => {
  const { result } = await run({ computer: { services: [{ name: "db", start: "sleep 600", ready: "false" }] }, env: { AIDENHQ_SERVICE_READY_MS: "2000" } });
  expect(result.exit).toBe("harness_failed");
  expect(result.why).toContain("service db not ready");
}, 120_000);

test.concurrent("commits carry the trailer and the repo's pre-commit hook runs", async () => {
  const { box, result } = await run({ script: [{ do: "commit", file: "ok.txt", content: "ok\n", message: "fine" }, { do: "commit", file: "BLOCK", content: "x\n", message: "blocked" }] });
  const commits = readFileSync(join(box.out, "commits.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(commits[0].code).toBe(0);
  expect(commits[1].code).not.toBe(0);
  expect(commits[1].out).toContain("BLOCK is not allowed");
  expect(result.commits).toBe(1);
  expect(git(repoOf(box), "log", "-1", "--format=%B")).toContain("Co-authored-by: AidenHQ Engineer <noreply@aidenhq.ai>");
}, 120_000);

test.concurrent("a uid with no passwd entry gets a name and the image's package defaults", async () => {
  const { box, result } = await run({ computer: { setup: 'id -un > /workspace/whoami && cat "$HOME/.npmrc" > /workspace/seeded' } });
  expect(result.exit).toBe("done");
  expect(readFileSync(join(box.ws, "whoami"), "utf8").trim()).toBe("aidenhq");
  expect(readFileSync(join(box.ws, "seeded"), "utf8")).toBe("min-release-age=7\n");
}, 120_000);

test.concurrent("also repos live under their full identity and are read-only", async () => {
  const first = await run({ also: ["acme/demo"] });
  expect(first.result.exit).toBe("done");
  expect(readFileSync(join(first.box.ws, "also", "acme", "demo", "VERSION"), "utf8")).toBe("v0\n");
  const again = await run({ also: ["acme/demo"], branch: "agent/t2", box: { ...newBox(), ws: first.box.ws } });
  expect(again.result.exit).toBe("done");
  const refused = await run({ also: ["../escape"] });
  expect(refused.result.why).toContain("not owner/repo");
}, 180_000);

test.concurrent("setup is killed at the session deadline and a result is written", async () => {
  const { result } = await run({ deadlineMs: 10_000, computer: { setup: "sleep 600" } });
  expect(result.exit).toBe("harness_failed");
  expect(result.why).toContain("deadline");
}, 120_000);

test.concurrent("an app-server that exits fails the turn instead of hanging it", async () => {
  const bin = join(tmp, "stubbin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const spec = SessionSpec.parse({
      sandbox: "x", repo: "a/b", branch: "b", base: base, also: [], prompt: "", preamble: "", agent: "Engineer", harness: "codex", model: "m", effort: "high", models: ["m"], skills: [],
      computer: {}, computerFrom: base, declared: [], deadlineAt: new Date(Date.now() + 60_000).toISOString(), kernelUrl: "http://127.0.0.1:1",
    });
    const state = join(tmp, "codex-state");
    mkdirSync(state);
    const r = await codex.run(spec, { workdir: tmp, stateDir: state, resume: null, prompt: "go", deadline: new Date(Date.now() + 30_000), token: TOKEN, abort: new AbortController().signal, progress() {}, log() {} });
    expect(r.exit).toBe("failed");
    expect(r.final).toContain("exited");
  } finally {
    process.env.PATH = path;
  }
}, 60_000);

test.concurrent("a failed final checkpoint fails the completion", async () => {
  const { result } = await run({ script: [{ do: "lock" }, { do: "write", file: "late.txt", content: "late\n" }] });
  expect(result.exit).toBe("harness_failed");
  expect(result.why).toContain("final checkpoint");
}, 120_000);

test.concurrent("a tracked file that is ignored survives a checkpoint restore", async () => {
  const first = start({
    script: [
      { do: "commit", file: "ign.txt", content: "a\n" },
      { do: "commit", file: ".gitignore", content: "ign.txt\n" },
      { do: "write", file: "ign.txt", content: "b\n" },
      { do: "ready" },
      { do: "sleep", ms: 300_000 },
    ],
  });
  await killAfterCheckpoint(first);
  expect(status(first)).toEqual([" M ign.txt"]);
  const second = resume(first, "agent/t1");
  await wait(second.name);
  expect(resultOf(second)).toMatchObject({ exit: "done" });
  const resumed = JSON.parse(readFileSync(join(second.out, "resumed.json"), "utf8"));
  expect(resumed.status.split("\n").filter(Boolean)).toEqual([" M ign.txt"]);
  expect(readFileSync(join(repoOf(second), "ign.txt"), "utf8")).toBe("b\n");
}, 240_000);

// ADR 0024: the real runner's agent path in the image, on the workspace volume a task keeps across its runs.
test.concurrent("an agent run takes its handbook, its task's repos and its Codex thread from the workspace volume", async () => {
  const first = newBox();
  mkdirSync(join(first.in, "skills", "s1"), { recursive: true });
  writeFileSync(join(first.in, "skills", "s1", "SKILL.md"), "skill\n");
  const one = await run({ box: first, agent: { repos: ["acme/demo"], skills: ["s1"] } });
  expect(one.result).toMatchObject({ exit: "done", final: "agent said", base: "", head: null, commits: 0, evidence: [] });
  const said = JSON.parse(readFileSync(join(first.out, "agent.json"), "utf8"));
  expect(said).toMatchObject({ resume: null, prompt: "FULL", home: "/workspace/.aidenhq/codex", workdir: "/workspace", handbook: "# Handbook\n", skills: ["s1"] });
  expect(readFileSync(join(first.ws, "demo", "VERSION"), "utf8")).toBe("v0\n");
  expect(git(join(first.ws, "demo"), "remote", "get-url", "origin")).toBe("aidenhq://acme/demo");
  expect(existsSync(join(first.ws, "repo"))).toBe(false);

  const second = { ...newBox(), ws: first.ws };
  const two = await run({ box: second, agent: { repos: ["acme/demo"] } });
  expect(two.result).toMatchObject({ exit: "done", harnessSession: one.result.harnessSession });
  expect(JSON.parse(readFileSync(join(second.out, "agent.json"), "utf8"))).toMatchObject({ resume: one.result.harnessSession, prompt: "short", skills: [] });
}, 180_000);
