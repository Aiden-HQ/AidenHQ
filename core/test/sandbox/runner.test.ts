import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { SessionResult, SessionSpec } from "../../launcher/protocol.ts";
import { codex } from "../../image/runner/harness-codex.ts";

// The real runner on the fake harness, in real Docker, through plain `docker run` with a host folder at /aidenhq-out and a stub
// kernel that serves the repo's bundle from a local bare repo; and the box's read tools (gh, Chrome), which share the file so
// their slow image build runs beside these tests. Every test is concurrent: each runs its own boxes.

const ROOT = join(import.meta.dir, "..", "..", "..");
const IMAGE = "aidenhq-runner-fake:test";
const TOKEN = "fake-sandbox-token";
const ident = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...ident, ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();

const tmp = mkdtempSync(join(tmpdir(), "runner-test-"));
const containers = new Set<string>();
let kernel: ReturnType<typeof Bun.serve>;
let bare: string;

// A repo with a pre-commit hook that refuses a commit holding a file named BLOCK.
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
      // A resumed spec whose volume holds no session: the runner reports the fresh thread before it starts.
      if (req.method === "POST" && url.pathname === "/input/rotated") return Response.json({ rotated: true });
      if (!/^\/git\/acme\/demo\/bundle$/.test(url.pathname)) return new Response("no", { status: 404 });
      return new Response(Bun.file(join(tmp, "served.bundle")));
    },
  });
  // Started now, awaited by the tools tests: its image takes the longest to build.
  tools = toolsWorld();
  tools.catch(() => undefined);
  const built = spawnSync("docker", ["build", "-q", "-f", join(ROOT, "core/test/sandbox/fake/runner.Dockerfile"), "-t", IMAGE, ROOT], { encoding: "utf8" });
  if (built.status !== 0) throw new Error(`the fake runner image did not build: ${built.stderr}`);
}, 300_000);

afterAll(async () => {
  await tools?.catch(() => undefined);
  spawnSync("docker", ["rm", "-f", TOOLS_BOX]);
  rmSync(toolsOut, { recursive: true, force: true });
  for (const c of containers) spawnSync("docker", ["rm", "-f", c]);
  void kernel.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

type Box = { name: string; out: string; ws: string; in: string };
// `script`: the fake harness's steps for the run's fresh turn (its full prompt).
type Opts = { agent?: object; script?: object[]; deadlineMs?: number; box?: Box; env?: Record<string, string> };

let counter = 0;
function newBox(): Box {
  const id = `b${++counter}${Math.random().toString(36).slice(2, 6)}`;
  const dir = join(tmp, id);
  for (const d of ["out", "ws", "in"]) mkdirSync(join(dir, d), { recursive: true });
  return { name: id, out: join(dir, "out"), ws: join(dir, "ws"), in: join(dir, "in") };
}

// Never a spawnSync: the stub kernel lives in this process and must keep answering while the boxes start side by side.
async function docker(args: string[]) {
  const p = Bun.spawn(["docker", ...args], { stdout: "ignore", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`docker ${args[0]}: ${err}`);
}

// Starts a runner container and returns it before it ends.
async function start(o: Opts): Promise<Box> {
  const box = o.box ?? newBox();
  const kernelUrl = `http://host.docker.internal:${kernel.port}`;
  const envArgs = Object.entries({ AIDENHQ_SANDBOX_TOKEN: TOKEN, HOME: "/tmp", ...o.env }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const uid = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
  await docker(["create", "--name", box.name, "--user", uid, "--add-host", "host.docker.internal:host-gateway", ...envArgs,
    "-v", `${box.out}:/aidenhq-out`, "-v", `${box.ws}:/workspace`, "-v", `${box.in}:/aidenhq-in:ro`, IMAGE]);
  // The session's deadline runs from its start, not from when a loaded Docker got round to making the box (the tests run side by side).
  const deadlineAt = new Date(Date.now() + (o.deadlineMs ?? 120_000)).toISOString();
  const spec = SessionSpec.parse({
    sandbox: box.name, mode: "agent", prompt: "short", fullPrompt: o.script ? `SCRIPT:${JSON.stringify(o.script)}` : "FULL", handbook: "# Handbook\n", fresh: false, web: true, repos: [], agent: "Aiden", harness: "codex",
    model: "fake-model", effort: "high", models: ["fake-model"], skills: [], deadlineAt, kernelUrl, ...o.agent,
  });
  writeFileSync(join(box.out, "session.json"), JSON.stringify(spec));
  await docker(["start", box.name]);
  containers.add(box.name);
  return box;
}

// Never a spawnSync: the stub kernel lives in this process and must keep answering while the box runs.
const wait = async (name: string) => void (await Bun.spawn(["docker", "wait", name], { stdout: "ignore" }).exited);

const resultOf = (box: Box) => SessionResult.parse(JSON.parse(readFileSync(join(box.out, "result.json"), "utf8")));

async function run(o: Opts) {
  const box = await start(o);
  await wait(box.name);
  const result = resultOf(box);
  return { box, result };
}

const shOf = (box: Box) => readFileSync(join(box.out, "sh.jsonl"), "utf8").trim().split("\n").map((l) => z.object({ cmd: z.string(), code: z.number().nullable(), out: z.string() }).parse(JSON.parse(l)));

// ---- The box's read tools, built and run beside the runner tests (the image build is the slow part, so it overlaps them) ----
// The real `gh` wrapper over the real gh release against a stand-in kernel (POST /git-token) and a stand-in GitHub (https, as
// api.github.com), and the pinned Chrome reading a page a script renders. The container runs as a plain uid, as a box does; its
// run log and home are scanned for the token.
const TOOLS_IMAGE = "aidenhq-tools-fake:test";
const SBX = "sbx-token-0123456789abcdef";
const toolsOut = mkdtempSync(join(tmpdir(), "tools-test-"));
const ToolsResults = z.object({
  results: z.record(z.string(), z.object({ code: z.number(), out: z.string() })),
  asked: z.array(z.object({ repo: z.string(), auth: z.string().nullable() })),
  seen: z.array(z.object({ method: z.string(), path: z.string(), auth: z.string().nullable() })),
});
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const tokenOf = (repo: string) => `ghs_${repo.replace("/", "_")}_0123456789abcdef`;
const spawned = async (cmd: string[], what: string, timeout: number) => {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${what}: ${stdout}${stderr}`);
};
const TOOLS_BOX = `aidenhq-tools-world-${Math.random().toString(36).slice(2, 8)}`;
async function toolsWorld() {
  await spawned(["docker", "build", "-q", "-f", join(ROOT, "core/test/sandbox/fake/tools.Dockerfile"), "-t", TOOLS_IMAGE, ROOT], "the tools image did not build", 600_000);
  chmodSync(toolsOut, 0o777);
  // api.github.com and github.com are this container's own https server (port 443 needs no root); Chrome's sandbox needs user namespaces.
  await spawned(
    ["docker", "run", "--rm", "--name", TOOLS_BOX, "--user", "1000:1000", "--add-host", "api.github.com:127.0.0.1", "--add-host", "github.com:127.0.0.1", "--sysctl", "net.ipv4.ip_unprivileged_port_start=0", "--security-opt", "seccomp=unconfined", "--shm-size", "1g", "-v", `${toolsOut}:/aidenhq-out`, "-v", `${join(ROOT, "core/test/sandbox/fake/tools-world.ts")}:/tools-world.ts:ro`, "--entrypoint", "bun", TOOLS_IMAGE, "/tools-world.ts"],
    "the tools world failed",
    240_000,
  );
  const got = ToolsResults.parse(JSON.parse(readFileSync(join(toolsOut, "results.json"), "utf8")));
  return {
    got,
    res: (name: string) => {
      const r = got.results[name];
      if (!r) throw new Error(`no result for ${name}`);
      return r;
    },
  };
}
let tools: ReturnType<typeof toolsWorld>;


test.concurrent("an agent run's result keeps its command timings", async () => {
  const { result } = await run({ script: [{ do: "timings", cmd: "npm test", ms: 4321 }] });
  expect(result.exit).toBe("done");
  expect(result.commands).toEqual([{ cmd: "npm test", at: expect.any(String), ms: 4321, exit: 0 }]);
}, 180_000);

test.concurrent("deadline still writes a result", async () => {
  const { result } = await run({ deadlineMs: 10_000, script: [{ do: "sleep", ms: 120_000 }] });
  expect(result.exit).toBe("timeout");
}, 120_000);

test.concurrent("commits carry the trailer and the repo's pre-commit hook runs", async () => {
  const commit = (file: string, message: string) => `cd demo && echo x > ${file} && git add -A && git commit -q -m ${message}`;
  const { box, result } = await run({ agent: { repos: ["acme/demo"] }, script: [{ do: "sh", cmd: commit("ok.txt", "fine") }, { do: "sh", cmd: commit("BLOCK", "blocked") }] });
  expect(result.exit).toBe("done");
  const [ok, blocked] = shOf(box);
  expect(ok?.code).toBe(0);
  expect(blocked?.code).not.toBe(0);
  expect(blocked?.out).toContain("BLOCK is not allowed");
  expect(git(join(box.ws, "demo"), "log", "-1", "--format=%B")).toContain("Co-authored-by: AidenHQ Aiden <noreply@aidenhq.ai>");
}, 120_000);

test.concurrent("a uid with no passwd entry gets a name and the image's package defaults", async () => {
  const { box, result } = await run({ script: [{ do: "sh", cmd: 'id -un > /workspace/whoami && cat "$HOME/.npmrc" > /workspace/seeded' }] });
  expect(result.exit).toBe("done");
  expect(readFileSync(join(box.ws, "whoami"), "utf8").trim()).toBe("aidenhq");
  expect(readFileSync(join(box.ws, "seeded"), "utf8")).toBe("min-release-age=7\n");
}, 120_000);

test.concurrent("an app-server that exits fails the turn instead of hanging it", async () => {
  const bin = join(tmp, "stubbin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const spec = SessionSpec.parse({
      sandbox: "x", mode: "agent", prompt: "", handbook: "", fresh: true, web: true, repos: [], agent: "Aiden", harness: "codex", model: "m", effort: "high", models: ["m"], skills: [],
      deadlineAt: new Date(Date.now() + 60_000).toISOString(), kernelUrl: "http://127.0.0.1:1",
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

// ADR 0024: the real runner's agent path in the image, on the workspace volume a task keeps across its runs.
test.concurrent("an agent run takes its handbook, its task's repos and its Codex thread from the workspace volume", async () => {
  const first = newBox();
  mkdirSync(join(first.in, "skills", "s1"), { recursive: true });
  writeFileSync(join(first.in, "skills", "s1", "SKILL.md"), "skill\n");
  const one = await run({ box: first, agent: { repos: ["acme/demo"], skills: ["s1"] } });
  expect(one.result).toMatchObject({ exit: "done", final: "agent said" });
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

// ---- the box's read tools (see above) ----

test.concurrent("gh api works with a token the kernel narrowed to the repo the call names", async () => {
  const { got, res } = await tools;
  expect(res("api").code).toBe(0);
  expect(JSON.parse(res("api").out)).toEqual({ number: 1, title: "a fake pull request" });
  // The repo in the api path wins over GH_REPO, and has its own token.
  expect(JSON.parse(res("named").out)).toEqual({ number: 2, title: "a fake pull request" });
  expect(res("noRepo").code).toBe(0);
  // The kernel was asked with the box's sandbox token, for exactly the repo each call reads.
  expect(new Set(got.asked.map((a) => a.auth))).toEqual(new Set([`Bearer ${SBX}`]));
  expect([...new Set(got.asked.map((a) => a.repo))]).toEqual(["acme/app", "acme/lib", "evil/x", "acme/other"]);
  // A self-contained flag (`--json=name`) does not hide the repo word after it.
  expect(got.asked.at(-1)?.repo).toBe("acme/other");
  // GitHub saw each read with that repo's token.
  expect(got.seen.filter((s) => s.path === "/repos/acme/lib/pulls/2").map((s) => s.auth)).toEqual([`token ${tokenOf("acme/lib")}`]);
});

test.concurrent("a repo the kernel refuses stops the call with the kernel's words; a write needs a token it does not hold", async () => {
  const { got, res } = await tools;
  expect(res("outside").code).not.toBe(0);
  expect(res("outside").out).toContain("evil/x is not one of the repositories agents work on");
  expect(got.seen.some((s) => s.path.startsWith("/repos/evil"))).toBe(false);
  // The read token on a write: GitHub's refusal, nothing more.
  expect(res("write").code).not.toBe(0);
  expect(res("write").out).toContain("Resource not accessible by integration");
});

test.concurrent("the token reaches neither the run log, nor gh auth, nor a file", async () => {
  const { got, res } = await tools;
  const tokens = [...new Set(got.asked.filter((a) => a.repo.startsWith("acme/")).map((a) => tokenOf(a.repo)))];
  expect(tokens.length).toBeGreaterThan(1);
  // gh's own debug output (--verbose, GH_DEBUG=api) shows its requests: the token is not in it.
  expect(res("verbose").out).toContain("Authorization");
  expect(res("debug").out).toContain("api.github.com");
  // `gh auth` runs with no token, so it cannot print one.
  for (const name of ["authToken", "authStatus"]) for (const t of tokens) expect(res(name).out).not.toContain(t);
  // Everything the box wrote (the world's own results.json holds what the stand-ins saw, tokens included).
  for (const f of files(toolsOut).filter((f) => !f.endsWith("/results.json"))) {
    if (statSync(f).size > 5_000_000) continue;
    const text = readFileSync(f, "utf8");
    for (const t of tokens) expect([f.slice(toolsOut.length), text.includes(t)]).toEqual([f.slice(toolsOut.length), false]);
  }
  // The log really holds the commands' output.
  expect(readFileSync(join(toolsOut, "harness.log"), "utf8")).toContain("a fake pull request");
});

test.concurrent("a headless browser reads a page a script renders", async () => {
  const { res } = await tools;
  expect(res("browser").code).toBe(0);
  expect(res("browser").out).toContain("rendered by script");
});

test.concurrent("the test image's Chrome and gh pins are the computer image's", () => {
  const image = readFileSync(join(ROOT, "core/image/Dockerfile"), "utf8");
  const fake = readFileSync(join(ROOT, "core/test/sandbox/fake/tools.Dockerfile"), "utf8");
  for (const pin of [...fake.matchAll(/sum=([0-9a-f]{64})/g)].map((m) => m[1] ?? "")) expect(image).toContain(pin);
  for (const v of ["chrome-for-testing-public/158.0.8127.107/", "gh_2.106.1_linux"]) expect([v, image.includes(v)]).toEqual([v, true]);
});
