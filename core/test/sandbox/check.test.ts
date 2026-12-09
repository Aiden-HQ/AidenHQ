import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SandboxId, checkInputKey } from "../../src/kinds/index.ts";
import { codeHostFor, launcherClient, localCodeHost, resultHash, type CheckRequest } from "../../src/sandbox/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

// Check runs end to end: the kernel (real Postgres, its reconciler), the real launcher as its own process and real Docker
// (runc), over a local bare repo. On a Docker VM (macOS) boxes reach the launcher through the VM's host address, as in
// launcher.test.ts.

const linux = process.platform === "linux";
const core = join(import.meta.dir, "../..");
const root = join(core, "..");
const RUN = `k${Math.random().toString(36).slice(2, 8)}`;
const KEY = "launcher-key-0123456789-0123456789";
const IMAGE = `aidenhq-check-fake:${RUN}`;
const NETWORK = linux ? "aidenhq-core-boxes" : `ahq-test-${RUN}`;
const octet = 150 + Math.floor(Math.random() * 100);
const NET = linux ? { bridge: "ahq-core-boxes", subnet: "10.231.10.0/24", gateway: "10.231.10.1" } : { bridge: `ahqk${RUN.slice(1, 7)}`, subnet: `10.231.${octet}.0/24`, gateway: `10.231.${octet}.1` };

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

const state = mkdtempSync(join(tmpdir(), "ahq-ck-"));
const data = mkdtempSync(join(tmpdir(), "ahq-ck-data-"));
// Inside CI's 15-minute `core-sandbox` job, with room for its setup and the tests before these: each SBOM test is capped at 10,
// so a stalled call (the launcher logs the host scan's start and duration) fails the test that ran it, named by bun, rather
// than the job being cancelled with no output.
const SBOM_TEST_MS = 10 * 60_000;
const judge = join(data, "judge");
let kernelPort = 0, controlPort = 0, boxPort = 0, hostIp = "", proc: ReturnType<typeof Bun.spawn> | undefined;
let head = "";

// `local/demo` at one commit: a lockfile syft inventories, and a link out of the repo, which a snapshot carries as a file holding its target.
function makeRepo() {
  const work = join(data, "work");
  mkdirSync(work, { recursive: true });
  git(data, "init", "-q", "-b", "main", work);
  writeFileSync(join(work, "VERSION"), "v1\n");
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0", dependencies: { "left-pad": "1.3.0" } }));
  writeFileSync(join(work, "package-lock.json"), JSON.stringify({ name: "demo", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "demo", version: "1.0.0", dependencies: { "left-pad": "1.3.0" } }, "node_modules/left-pad": { version: "1.3.0", resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz" } } }));
  symlinkSync("/etc/hostname", join(work, "outside"));
  // The repo's attributes may not drop a file from its snapshot.
  writeFileSync(join(work, ".gitattributes"), "VERSION export-ignore\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "base");
  head = git(work, "rev-parse", "HEAD");
  git(data, "clone", "-q", "--bare", work, join(data, "local", "demo.git"));
  mkdirSync(judge);
  writeFileSync(join(judge, "rule.txt"), "the recipe's own file\n");
}

// The host scan reads the OS package list (/var/lib/dpkg/status) and the release file, which is all these tests look at. Everything
// else in the root, /etc, /var, /var/lib and /var/lib/dpkg is left out (the runner's toolchains and thousands of files take
// seconds to minutes to read cold), so a scan is a few seconds.
const hostSkip = () => {
  const keep = ["/etc/os-release", "/var/lib/dpkg/status"];
  const dirs = new Set(["/"]);
  for (const k of keep) for (let d = dirname(k); d !== "/"; d = dirname(d)) dirs.add(d);
  return [...dirs].flatMap((d) => readdirSync(d).map((n) => join(d, n)).filter((p) => !dirs.has(p) && !keep.includes(p))).join(",");
};
// What else runs on this host (CI's compose Postgres): a stack of its own. The release's stack is the one that holds it, so
// its image is the product's (left out of an install that may not push to the product source, as the release's would be).
const bystanders = () => {
  const ids = sh("docker", ["ps", "-q", "--no-trunc"]).split("\n").filter(Boolean);
  const rows = ids.length ? sh("docker", ["inspect", "-f", '{{.Config.Image}}|{{index .Config.Labels "com.docker.compose.project"}}', ...ids]).split("\n").filter(Boolean) : [];
  return rows.map((r) => r.split("|") as [string, string]).filter(([, project]) => project !== "");
};
let stack = { project: "aidenhq", images: [] as string[] };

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
  LAUNCHER_SWEEP_MS: "1000",
  // The check's own image is the release's (the product's) here, with the stack beside it.
  LAUNCHER_PRODUCT_IMAGES: [IMAGE, ...stack.images].join(","),
  LAUNCHER_COMPOSE_PROJECT: stack.project,
  ...(linux ? { LAUNCHER_HOST_SKIP: hostSkip() } : {}),
  // Room is not what these tests are about (a small runner must still scan); the floor has its own test.
  LAUNCHER_SBOM_MIN_FREE_GB: "0",
  ...(linux ? {} : { LAUNCHER_BOX_LISTEN: `0.0.0.0:${boxPort}`, LAUNCHER_BOX_URL: `http://${hostIp}:${boxPort}` }),
});
const boxUrl = () => (linux ? `http://${NET.gateway}:8200` : `http://${hostIp}:${boxPort}`);

beforeAll(async () => {
  [kernelPort, controlPort, boxPort] = [await freePort(), await freePort(), await freePort()];
  writeFileSync(join(state, "key"), KEY);
  if (linux) sh("sudo", ["-n", "bash", join(core, "launcher/computer-net.sh")]);
  else sh("docker", ["network", "create", "--subnet", NET.subnet, "--gateway", NET.gateway, "-o", `com.docker.network.bridge.name=${NET.bridge}`, "-o", "com.docker.network.bridge.enable_icc=false", NETWORK]);
  sh("docker", ["build", "-q", "-f", join(core, "test/sandbox/fake/check.Dockerfile"), "-t", IMAGE, root]);
  if (!linux) hostIp = sh("docker", ["run", "--rm", "--entrypoint", "getent", IMAGE, "hosts", "host.docker.internal"]).split(/\s+/)[0] ?? "";
  makeRepo();
  if (linux) {
    const t = (label: string, f: () => unknown) => { const a = Date.now(); try { f(); } catch (e) { console.error("DIAG", label, "failed", String(e).slice(0, 200)); } console.error("DIAG", label, Date.now() - a, "ms"); };
    const SY = "anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a";
    t("syft version (first run)", () => sh("docker", ["run", "--rm", SY, "version"]));
    t("syft version (second run)", () => sh("docker", ["run", "--rm", SY, "version"]));
    const scan = () => sh("docker", ["run", "--rm", "--network", "none", "--runtime=runc", "--memory", "6144m", "--cpus", "2", "-e", "SYFT_CHECK_FOR_APP_UPDATE=false", "-v", "/:/host:ro", SY, "scan", "dir:/host", ...hostSkip().split(",").flatMap((p) => ["--exclude", `./${p.replace(/^\/+/, "")}/**`]), "-q", "-o", "syft-json=/dev/null"]);
    const args = ["run", "--rm", "--network", "none", "--runtime=runc", "--memory", "6144m", "--cpus", "2", "-e", "SYFT_CHECK_FOR_APP_UPDATE=false", "-v", "/:/host:ro", SY, "scan", "dir:/host", ...hostSkip().split(",").flatMap((p) => ["--exclude", `./${p.replace(/^\/+/, "")}/**`]), "-vv", "-o", "syft-json=/dev/null"];
    const a0 = Date.now();
    const r = spawnSync("docker", args, { encoding: "utf8" });
    console.error("DIAG host scan -vv", Date.now() - a0, "ms", "exit", r.status);
    const seen = new Set<string>();
    for (const l of (r.stderr ?? "").split("\n")) { const m = /^\[(\d+)\]/.exec(l); if (m && !seen.has(m[1] ?? "")) { seen.add(m[1] ?? ""); console.error("DIAG", l.slice(0, 160)); } }
    t("host scan (second)", scan);
  }
  const others = bystanders();
  stack = { project: others[0]?.[1] ?? "aidenhq", images: others.filter(([, p]) => p === others[0]?.[1]).map(([i]) => i) };
  proc = Bun.spawn(["bun", "launcher/main.ts"], { cwd: core, env: launcherEnv(), stdout: "ignore", stderr: "inherit" });
  await until("the launcher's health", async () => (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok, 30_000);
}, 300_000);

afterAll(() => {
  proc?.kill();
  // Bun's test timeout ends the test, not the launcher's scan: a stalled host scan leaves its syft container until the launcher's own
  // budget. The cleanup removes it by name, so a later run does not inherit a scan of a state directory this run deletes.
  for (const n of sh("docker", ["ps", "-aq", "--filter", "name=aidenhq-sbom-"]).split("\n").filter(Boolean)) sh("docker", ["rm", "-f", n]);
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

// `orgs`: the install's agents orgs; the product repo is `local/demo`, so the product is in scan scope only when `local` is one.
async function kernel(orgs = ["local"]) {
  const x = await world({
    http: { port: kernelPort },
    sandbox: {
      launcher: { url: `http://127.0.0.1:${controlPort}`, key: () => KEY, boxUrl: boxUrl() },
      codeHost: codeHostFor({ local: localCodeHost(join(data, "local")) }),
      dataDir: mkdtempSync(join(data, "kernel-")),
      scope: { listed: (repo) => repo.startsWith("local/"), agentsOrgs: () => orgs },
      publish: { instanceRepo: () => undefined, productRepo: () => "local/demo", platform: () => false, securityPrs: () => undefined },
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => IMAGE,
      computersMax: () => 4,
      backstopMs: 300,
    },
  });
  w = x;
  return x;
}
const launcher = () => launcherClient({ url: `http://127.0.0.1:${controlPort}`, key: () => KEY });
const text = async (id: string, path: string, max = 4 << 20) => new TextDecoder().decode((await launcher().file(id, path, max)) ?? new Uint8Array());

async function check(x: World, command: string[], o: { timeoutMs?: number; readOnly?: boolean; judge?: boolean; images?: true } = {}) {
  const checks = x.core.sandbox?.checks;
  if (!checks) throw new Error("no sandbox wired");
  const req: CheckRequest = {
    ws: x.ws, module: "demo", repo: "local/demo", sha: head, run: "tests",
    recipe: { command, timeoutMs: o.timeoutMs ?? 120_000, readOnly: o.readOnly ?? true, hash: "recipe-hash", ...(o.judge ? { judgeDir: judge } : {}), ...(o.images ? { images: o.images } : {}) },
  };
  const id = await checks.run(req);
  const view = await until(`check ${id} to finish`, async () => {
    const v = await x.tx((t) => checks.result(t.tx, x.ws, id));
    return v && v.state !== "launching" && v.state !== "running" ? v : undefined;
  }, 20 * 60_000);
  return { id, view, checks };
}

test("a check sees only its snapshot and judge", async () => {
  const x = await kernel();
  const probe = `fetch('${boxUrl()}/api/v1/responses',{method:'POST',body:'{}'}).then(r=>String(r.status),()=>'unreachable').then(s=>require('fs').writeFileSync('/aidenhq-out/net.txt',s))`;
  const script = ["ls -A / > /aidenhq-out/root.txt", "ls -A /workspace > /aidenhq-out/ws.txt", "env > /aidenhq-out/env.txt", "cat /aidenhq-judge/rule.txt > /aidenhq-out/judge.txt", "[ -f /workspace/outside ] && [ ! -L /workspace/outside ] && cat /workspace/outside > /aidenhq-out/link.txt", "touch /workspace/x 2>/dev/null && echo yes > /aidenhq-out/wrote.txt", `node -e "${probe}"`, "true"].join("; ");
  const { id, view, checks } = await check(x, ["sh", "-c", script], { judge: true });
  expect(await text(id, "ws.txt")).toBe(".gitattributes\nVERSION\noutside\npackage-lock.json\npackage.json\n");
  // The link is inert data: a regular file holding its target, never followed.
  expect(await text(id, "link.txt")).toBe("/etc/hostname");
  expect(await text(id, "judge.txt")).toBe("the recipe's own file\n");
  expect(await text(id, "wrote.txt")).toBe("");
  const env = await text(id, "env.txt");
  expect(env).toContain("AIDENHQ_REPO=local/demo\n");
  expect(env).toContain(`AIDENHQ_HEAD=${head}\n`);
  expect(env).not.toMatch(/TOKEN|OPENROUTER|AIDENHQ_SANDBOX|launcher-key/);
  // The box can reach the launcher's box listener, which turns away a caller with no sandbox token.
  expect(await text(id, "net.txt")).toBe("401");
  expect(view.state).toBe("exited");
  expect(view.receipt).toMatchObject({ check: id, repo: "local/demo", head, run: "tests", hash: "recipe-hash", verdict: "pass", ran: true });
  expect(checks.verify(view.receipt, { repo: "local/demo", head, run: "tests", hash: "recipe-hash" })).toEqual({ ok: true });
  // Flow places a check by its start, which says who ran what on which commit; the finish (a module's subscription) stays the sandbox and its verdict.
  expect((await x.events("check.started")).map((e) => e.body)).toEqual([{ sandbox: id, module: expect.any(String), run: "tests", repo: "local/demo", sha: head, spec: {} }]);
  expect((await x.events("check.finished")).map((e) => e.body)).toEqual([{ sandbox: id, gen: expect.anything(), verdict: "pass" }]);
}, 300_000);

test("a check gets its spec and the trees it names (a branch read from the code host as the check is laid), and a model check's token opens only the model routes", async () => {
  const x = await kernel();
  const checks = x.core.sandbox?.checks;
  if (!checks) throw new Error("no sandbox wired");
  const dir = mkdtempSync(join(data, "probe-"));
  // The token reaches the model route (past auth: the test's price list knows no model) and is refused by the tool route.
  writeFileSync(join(dir, "probe.js"), [
    "const fs = require('fs');",
    "const h = { authorization: 'Bearer ' + process.env.OPENROUTER_API_KEY, 'content-type': 'application/json' };",
    `const go = (u, b) => fetch(u, { method: 'POST', headers: h, body: b }).then((r) => r.status, () => 'unreachable');`,
    `Promise.all([go(process.env.OPENROUTER_BASE_URL + '/responses', JSON.stringify({ model: 'none/x', input: 'hi' })), go('${boxUrl()}/mcp', '{}')]).then((s) => fs.writeFileSync('/aidenhq-out/net.txt', s.join(' ')));`,
  ].join("\n"));
  const script = "cp \"$AIDENHQ_SPEC\" /aidenhq-out/spec-copy.txt; ls -A /aidenhq-out/base > /aidenhq-out/base.txt; node /aidenhq-judge/probe.js";
  const id = await checks.run({
    ws: x.ws, module: "demo", repo: "local/demo", sha: head, run: "review", spec: { base: "main", note: "hello" },
    recipe: { command: ["sh", "-c", script], timeoutMs: 120_000, readOnly: false, hash: "recipe-hash", judgeDir: dir, model: true, kinds: { base: "merge_base", note: "text" } },
  });
  const view = await until(`check ${id} to finish`, async () => {
    const v = await x.tx((t) => checks.result(t.tx, x.ws, id));
    return v && v.state !== "launching" && v.state !== "running" ? v : undefined;
  }, 20 * 60_000);
  expect(view.receipt).toMatchObject({ verdict: "pass" });
  expect(JSON.parse(await text(id, "spec-copy.txt"))).toEqual({ base: head, note: "hello", repo: "local/demo", head });
  expect(await text(id, "base.txt")).toBe(".gitattributes\nVERSION\noutside\npackage-lock.json\npackage.json\n");
  expect(await text(id, "net.txt")).toBe("400 403");
  // The check's envelope closed with it.
  expect(await x.q("select status from core.spend where workspace_id = $1 and effect_key like $2 and parent_id is null", [x.ws, `envelope:check:${id}:%`])).toEqual([{ status: "settled" }]);
}, 300_000);

test("a check's input field is laid at /aidenhq-out/<field> with the uploaded bytes, whole at 1 MB, and a vanished input ends the check with no receipt", async () => {
  const x = await kernel();
  const checks = x.core.sandbox?.checks;
  if (!checks) throw new Error("no sandbox wired");
  const big = Buffer.from(JSON.stringify({ threads: Array.from({ length: 1000 }, (_, i) => ({ i, body: "x".repeat(1100) })) }));
  expect(big.length).toBeGreaterThan(1 << 20);
  const sha = createHash("sha256").update(big).digest("hex");
  await x.q("insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, 'demo', $2, 'input', 'application/octet-stream', $3)", [x.ws, checkInputKey(sha), big]);
  const ask = async (spec: Record<string, string>, command: string) => {
    const id = await checks.run({ ws: x.ws, module: "demo", repo: "local/demo", sha: head, run: "judge", spec, recipe: { command: ["sh", "-c", command], timeoutMs: 120_000, readOnly: true, hash: "recipe-hash", kinds: { context: "input" } } });
    const view = await until(`check ${id} to finish`, async () => {
      const v = await x.tx((t) => checks.result(t.tx, x.ws, id));
      return v && v.state !== "launching" && v.state !== "running" ? v : undefined;
    }, 20 * 60_000);
    return { id, view };
  };
  const laid = await ask({ context: sha }, "sha256sum /aidenhq-out/context > /aidenhq-out/sum.txt; stat -c %a /aidenhq-out/context > /aidenhq-out/mode.txt; cp \"$AIDENHQ_SPEC\" /aidenhq-out/spec-copy.txt");
  expect(laid.view.receipt).toMatchObject({ verdict: "pass" });
  expect(await text(laid.id, "sum.txt")).toBe(`${sha}  /aidenhq-out/context\n`);
  expect(await text(laid.id, "mode.txt")).toBe("444\n");
  expect(JSON.parse(await text(laid.id, "spec-copy.txt"))).toEqual({ context: sha, repo: "local/demo", head });
  // An input nobody uploaded (or that expired before the box started) is no snapshot.
  const gone = await ask({ context: "0".repeat(64) }, "true");
  expect(gone.view).toMatchObject({ receipt: null, result: null });
}, 300_000);

test("the verdict comes from the out folder, not stdout", async () => {
  const x = await kernel();
  const { view, checks } = await check(x, ["sh", "-c", `echo PASS; echo '{"verdict":"fail","summary":"one case failed"}' > /aidenhq-out/verdict.json`]);
  expect(view.receipt).toMatchObject({ verdict: "fail", ran: true, summary: "one case failed" });
  expect(checks.verify(view.receipt, { repo: "local/demo", head, run: "tests", hash: "recipe-hash" })).toEqual({ ok: false, why: "it didn't pass" });
}, 300_000);

test("a check past its time limit ends failed", async () => {
  const x = await kernel();
  const { view } = await check(x, ["sleep", "120"], { timeoutMs: 3_000 });
  expect(view.result).toMatchObject({ timedOut: true });
  expect(view.receipt).toMatchObject({ verdict: "fail", ran: true, summary: "tests ran past its 1 min limit" });
}, 300_000);

test("a receipt binds the exact check", async () => {
  const x = await kernel();
  const { id, view, checks } = await check(x, ["sh", "-c", `echo '{"b":2,"a":1}' > /aidenhq-out/result.json`]);
  // The receipt covers the result's text as the kernel stored it, key order and all.
  expect(view.result?.result).toBe('{"b":2,"a":1}\n');
  const result = resultHash(z.string().parse(view.result?.result));
  expect(view.receipt?.result).toBe(result);
  expect(checks.verify(view.receipt, { repo: "local/demo", head, run: "tests", hash: "recipe-hash", result })).toEqual({ ok: true });
  expect(checks.verify(view.receipt, { repo: "local/demo", head, run: "tests", hash: "recipe-hash", result: resultHash("{}") })).toEqual({ ok: false, why: "its result isn't this one" });
  expect(checks.verify(view.receipt, { repo: "local/demo", head: "0".repeat(40), run: "tests", hash: "recipe-hash", result })).toMatchObject({ ok: false });
  expect(SandboxId.parse(id)).toMatch(/^chk_[0-9a-f]{32}$/);
}, 300_000);

test("a check with no snapshot ends with no receipt", async () => {
  const x = await kernel();
  const checks = x.core.sandbox?.checks;
  if (!checks) throw new Error("no sandbox wired");
  const id = await checks.run({ ws: x.ws, module: "demo", repo: "local/demo", sha: "f".repeat(40), run: "tests", recipe: { command: ["true"], timeoutMs: 60_000, readOnly: true, hash: "h" } });
  const view = await until("the check to end", async () => {
    const v = await x.tx((t) => checks.result(t.tx, x.ws, id));
    return v?.state === "exited" ? v : undefined;
  });
  expect(view).toMatchObject({ receipt: null, result: null });
  expect((await x.events("check.finished")).map((e) => e.body)).toEqual([expect.objectContaining({ sandbox: id, verdict: "error" })]);
}, 120_000);

test("the check box writes the SBOM batch the security scan reads", async () => {
  const x = await kernel();
  const { id, view } = await check(x, ["aidenhq-sbom", "sh", "-c", 'echo "$SBOM_DIR" > /aidenhq-out/sbom-dir.txt'], { images: true, timeoutMs: 15 * 60_000 });
  expect(view.receipt).toMatchObject({ verdict: "pass" });
  expect(await text(id, "sbom-dir.txt")).toBe("/aidenhq-out/sbom\n");
  // Legacy's shape: target, file, error, commit, out-of-scope reason; one syft-json per target, named by the target.
  const lines = (await text(id, "sbom/targets.tsv")).split("\n").filter(Boolean).map((l) => l.split("\t"));
  expect(lines[0]).toEqual(["repo:local/demo", "001.json", "", head]);
  const doc = z.object({ source: z.object({ name: z.string() }), artifacts: z.array(z.object({ name: z.string() })) }).parse(JSON.parse(await text(id, "sbom/001.json")));
  expect(doc.source.name).toBe("repo:local/demo");
  expect(doc.artifacts.map((a) => a.name)).toContain("left-pad");
  // The host's own OS packages are the `host` target (legacy's): one line, with its SBOM (which names its target and lists the
  // installed packages) or its error. A Linux host's scan must succeed.
  const host = lines.filter((l) => l[0] === "host");
  expect(host).toHaveLength(1);
  const file = host[0]?.[1] ?? "-";
  if (file === "-") {
    expect((host[0]?.[2] ?? "").length).toBeGreaterThan(0);
    expect(linux).toBe(false);
  } else {
    const hostDoc = z.object({ source: z.object({ name: z.string() }), artifacts: z.array(z.object({ name: z.string() })) }).parse(JSON.parse(await text(id, `sbom/${file}`, 512 << 20)));
    expect(hostDoc.source.name).toBe("host");
    if (linux) expect(hostDoc.artifacts.map((a) => a.name)).toContain("dpkg");
  }
  // Every image the launcher staged is a line: its own image at least, scanned or with its error.
  const images = lines.filter((l) => l[0]?.startsWith("image:"));
  expect(images.map((l) => l[0])).toContain(`image:${IMAGE}`);
  for (const l of images) expect(l[1] === "-" ? (l[2] ?? "").length > 0 : /^\d{3}\.json$/.test(l[1] ?? "")).toBe(true);
  expect(await launcher().file(id, "sbom/images.complete", 16)).toBeDefined();
}, SBOM_TEST_MS);

test("an install that cannot push to the product source scans none of the product's own targets, and still scans its host", async () => {
  const x = await kernel([]);
  const { id, view } = await check(x, ["aidenhq-sbom", "true"], { images: true, timeoutMs: 15 * 60_000 });
  expect(view.receipt).toMatchObject({ verdict: "pass" });
  const lines = (await text(id, "sbom/targets.tsv")).split("\n").filter(Boolean).map((l) => l.split("\t"));
  const reason = "product: shipped by the product, whose fixes this instance gets by upgrading (it opens no security PRs on the product repo)";
  // The reason is the fifth column, with no file and no error: a left-out target, never a failed scan.
  expect(lines.find((l) => l[0] === "repo:local/demo")).toEqual(["repo:local/demo", "-", "", head, reason]);
  expect(lines.find((l) => l[0] === `image:${IMAGE}`)).toEqual([`image:${IMAGE}`, "-", "", "", reason]);
  expect(lines.filter((l) => l[0] === "host")).toHaveLength(1);
  expect(lines.some((l) => l[0] === "host" && l[1] !== "-") || !linux).toBe(true);
}, SBOM_TEST_MS);

test("an image the owner also runs outside the release's stack stays in scope", async () => {
  const x = await kernel([]);
  const own = sh("docker", ["run", "-d", "--entrypoint", "sleep", IMAGE, "600"]).trim();
  try {
    const { id } = await check(x, ["aidenhq-sbom", "true"], { images: true, timeoutMs: 15 * 60_000 });
    const lines = (await text(id, "sbom/targets.tsv")).split("\n").filter(Boolean).map((l) => l.split("\t"));
    expect(lines.find((l) => l[0] === `image:${IMAGE}`)?.slice(1)).toEqual([expect.stringMatching(/^\d{3}\.json$/), "", ""]);
  } finally {
    sh("docker", ["rm", "-f", own]);
  }
}, SBOM_TEST_MS);

test("a launcher whose disk is under the free-space floor leaves the host and every image out as skipped lines", async () => {
  // The box listener's address is fixed on Linux, so the usual launcher steps aside for this one and comes back after.
  proc?.kill();
  await proc?.exited;
  const start = async (extra: Record<string, string>) => {
    const p = Bun.spawn(["bun", "launcher/main.ts"], { cwd: core, env: { ...launcherEnv(), ...extra }, stdout: "ignore", stderr: "inherit" });
    await until("the launcher's health", async () => (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok, 30_000);
    return p;
  };
  proc = await start({ LAUNCHER_SBOM_MIN_FREE_GB: "100000000" });
  try {
    const x = await kernel();
    const { id } = await check(x, ["aidenhq-sbom", "true"], { images: true });
    const lines = (await text(id, "sbom/targets.tsv")).split("\n").filter(Boolean).map((l) => l.split("\t"));
    expect(lines.find((l) => l[0] === "host")?.slice(0, 3)).toEqual(["host", "-", expect.stringMatching(/^skipped: \d+ GB free, under the 100000000 GB floor$/)]);
    expect(lines.find((l) => l[0] === `image:${IMAGE}`)?.[2]).toMatch(/^skipped: \d+ GB free, and the \d+ GB image does not leave room to save and unpack it above the 100000000 GB floor$/);
    // The repo is the checkout, which needs no room.
    expect(lines.find((l) => l[0] === "repo:local/demo")?.[1]).toBe("001.json");
  } finally {
    await w?.close();
    w = undefined;
    proc.kill();
    await proc.exited;
    proc = await start({});
  }
}, SBOM_TEST_MS);
