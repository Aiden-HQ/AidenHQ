import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { loadConfig } from "../../launcher/config.ts";
import { type AppSpec, Hint, LAUNCHER_HEADER, PutRun, RunResult, RunView } from "../../launcher/protocol.ts";
import { sweepJobs } from "../../launcher/api.ts";
import { dockerRuntime } from "../../launcher/docker.ts";
import { PKG_CACHE_VOLUME, inDir, outDir } from "../../launcher/kinds.ts";
import { launcherApps, launcherClient, launcherJobs } from "../../src/sandbox/index.ts";
import { type ClaudeRun, UserMessage } from "../../launcher/protocol.ts";
import { createClaude, createModels, launcherClaudeBox } from "../../src/models/index.ts";
import { until } from "../until.ts";
import { linuxTest } from "../gates.ts";

// Real Docker, runc, the fake box (test/sandbox/fake), the launcher as its own process and a stub kernel. Everything this file
// makes carries the run prefix and is removed at the end. On Linux the launcher runs as on the release topology: a host-network
// process on the computers network's gateway address behind computer-net.sh. A Docker VM (macOS) has no such host, so there boxes
// reach the launcher through the VM's host address on a plain network, and the one test that proves the firewall needs Linux.
const linux = process.platform === "linux";
const core = join(import.meta.dir, "../..");
const RUN = `t${Math.random().toString(36).slice(2, 8)}`;
const KEY = "launcher-key-0123456789-0123456789";
const IMAGE = `aidenhq-sandbox-fake:${RUN}`;
const NETWORK = linux ? "aidenhq-core-boxes" : `ahq-test-${RUN}`;
// A Docker VM has no computer-net.sh network: make one of the same shape on a subnet of its own.
const octet = 150 + Math.floor(Math.random() * 100);
const NET = linux
  ? { bridge: "ahq-core-boxes", subnet: "10.231.10.0/24", gateway: "10.231.10.1" }
  : { bridge: `ahqt${RUN.slice(1, 7)}`, subnet: `10.231.${octet}.0/24`, gateway: `10.231.${octet}.1` };
const GATEWAY = NET.gateway;
// The app networks' members: a gate stand-in and a Postgres stand-in, both on a "core" network of their own.
const CORE_NET = `ahq-core-${RUN}`, GATE = `${RUN}-gate`, PG = `${RUN}-pg`;
const POOL = `10.${240 + Math.floor(Math.random() * 10)}.0.0/16`;

const boundPort = (a: string | AddressInfo | null) => (a && typeof a === "object" ? a.port : 0);
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = boundPort(s.address());
      s.close(() => resolve(p));
    });
  });

const sh = (cmd: string, args: string[], env: Record<string, string> = {}) => execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });

// The stub kernel: what the launcher forwards to. `/sandbox/*` without the launcher's key is refused, as the real listener does.
function stubKernel() {
  const seen: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  let server: http.Server | undefined;
  return {
    seen,
    start: (port: number) =>
      new Promise<void>((resolve) => {
        server = http.createServer(async (req, res) => {
          let body = "";
          for await (const c of req) body += c;
          if (req.headers[LAUNCHER_HEADER] !== KEY) return void res.writeHead(401).end("{}");
          seen.push({ url: req.url ?? "", headers: req.headers, body });
          if (req.url === "/sandbox/hint") return void res.writeHead(204).end();
          res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
        });
        server.listen(port, "127.0.0.1", resolve);
      }),
    stop: () =>
      new Promise<void>((resolve) => {
        server?.closeAllConnections();
        server ? server.close(() => resolve()) : resolve();
      }),
  };
}

const kernel = stubKernel();
const state = mkdtempSync(join(tmpdir(), "ahq-launcher-"));
let kernelPort = 0, controlPort = 0, boxPort = 0, hostIp = "", proc: ReturnType<typeof Bun.spawn> | undefined;

// The launcher's `docker`, with one seam: while the HOLD file exists a `docker save` waits (and says so in HOLD.held), so a
// test can act on the launcher in the middle of a staging job.
const HOLD = join(state, "hold");
const shim = join(state, "bin");
// This run's own claude box, never another launcher's.
const CLAUDE_ID = `${RUN}claude`;
// The image the launcher runs the claude box on (the install's computer image in a release).
let claudeImage = IMAGE;
// Vendor keys in the launcher's own environment, which no box may get.
const VENDOR = `vendor-key-${RUN}`;
const env = () => ({
  ...process.env,
  ANTHROPIC_API_KEY: VENDOR,
  CLAUDE_CODE_OAUTH_TOKEN: VENDOR,
  OPENROUTER_API_KEY: VENDOR,
  PATH: `${shim}:${process.env.PATH ?? ""}`,
  LAUNCHER_STATE: state,
  LAUNCHER_KEY_FILE: join(state, "key"),
  KERNEL_URL: `http://127.0.0.1:${kernelPort}`,
  LAUNCHER_LISTEN: `127.0.0.1:${controlPort}`,
  LAUNCHER_NETWORK: NETWORK,
  LAUNCHER_NET_BRIDGE: NET.bridge,
  LAUNCHER_NET_SUBNET: NET.subnet,
  LAUNCHER_NET_GATEWAY: NET.gateway,
  SANDBOX_RUNTIME: "runc",
  // The sweep (a check past its limit killed, a recreated gate rejoined) every second, not every five.
  LAUNCHER_SWEEP_MS: "1000",
  LAUNCHER_FORWARD_RETRY_MS: "100",
  LAUNCHER_APP_MEMBERS: `gate=${GATE},postgres=${PG}`,
  LAUNCHER_APP_POOL: POOL,
  LAUNCHER_CLAUDE_IMAGE: claudeImage,
  LAUNCHER_CLAUDE_RUN: CLAUDE_ID,
  ...(linux ? {} : { LAUNCHER_BOX_LISTEN: `0.0.0.0:${boxPort}`, LAUNCHER_BOX_URL: `http://${hostIp}:${boxPort}` }),
});

const api = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${controlPort}${path}`, { ...init, headers: { authorization: `Bearer ${KEY}`, ...init.headers } });
const put = (id: string, body: unknown) => api(`/runs/${id}`, { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const runs = async () => RunView.array().parse(await (await api("/runs")).json());
const view = async (id: string) => (await runs()).find((r) => r.id === id);
const resultOf = async (id: string) => RunResult.parse(await (await api(`/runs/${id}/result`)).json());
const file = async (id: string, name: string) => api(`/runs/${id}/files/${name}`);

// The launcher's own log, which a test may read (a line a test waits for), and the CI log still shows.
let launcherLog = () => "";
async function startLauncher() {
  proc = Bun.spawn(["bun", "launcher/main.ts"], { cwd: core, env: env(), stdout: "ignore", stderr: "pipe" });
  const lines: string[] = [];
  launcherLog = () => lines.join("");
  void (async () => {
    for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
      process.stderr.write(chunk);
      lines.push(new TextDecoder().decode(chunk));
    }
  })();
  await until("the launcher's health", async () => (await fetch(`http://127.0.0.1:${controlPort}/health`).catch(() => undefined))?.ok, 30_000);
}

// SIGKILL leaves the launcher's `docker events` child behind: end it too.
function killHard() {
  if (!proc) return;
  const kids = sh("pgrep", ["-P", String(proc.pid)]).split("\n").filter(Boolean);
  proc.kill(9);
  for (const k of kids) process.kill(Number(k), "SIGKILL");
  proc = undefined;
}

const iso = () => new Date(Date.now() + 3_600_000).toISOString();
const session = (id: string, prompt: string, gen = 1, resumeFrom?: { sandbox: string; checkpoint: number }) =>
  PutRun.parse({
    gen,
    spec: {
      kind: "session", image: IMAGE, token: `token-${id}`, limits: { memoryMb: 256, cpus: 1, pids: 256 }, deadlineAt: iso(),
      sessionJson: {
        sandbox: id, repo: "o/r", branch: "b", base: "a".repeat(40), also: [], prompt, preamble: "", agent: "Engineer", harness: "codex", model: "m", effort: "high",
        models: ["m"], skills: [], computer: {}, computerFrom: "b".repeat(40), declared: [], deadlineAt: iso(), kernelUrl: "http://kernel.invalid", ...(resumeFrom ? { resumeFrom } : {}),
      },
    },
  });
const check = (command: string[], o: { readOnly: boolean; timeoutMs?: number }) =>
  PutRun.parse({ gen: 1, spec: { kind: "check", image: IMAGE, command, timeoutMs: o.timeoutMs ?? 60_000, readOnly: o.readOnly } });

// The fake app as two images (a deploy and its rollback), each run by its local image id: content, never a tag.
const appImages: string[] = [];
const appImage = (v: number, user = "1000") => {
  const tag = `aidenhq-sandbox-fake-app:${RUN}-${v}`;
  execFileSync("docker", ["build", "-q", "-t", tag, "-"], { input: `FROM ${IMAGE}\nLABEL v=${v}\nUSER ${user}\nCMD ["bun", "/app.ts"]\n` });
  appImages.push(tag);
  return sh("docker", ["inspect", "-f", "{{.Id}}", tag]).trim();
};
const apps = () => launcherApps({ url: `http://127.0.0.1:${controlPort}`, key: KEY });
const appSpec = (image: string, o: Partial<AppSpec> = {}): AppSpec => ({
  image, port: 8080, health: "/health", limits: { memoryMb: 256, cpus: 1, pids: 256 }, stateful: false, env: {}, secrets: { AIDENHQ_APP_TOKEN: "ahqa_test", API_KEY: "k1" }, ...o,
});
const appContainer = (name: string, gen: number) => `aidenhq-sbx-app-${name}-g${gen}`;

const names = () => sh("docker", ["ps", "-a", "--format", "{{.Names}}", "--filter", `name=aidenhq-sbx-${RUN}`]).split("\n").filter(Boolean).sort();
const exited = (id: string) => until(`${id} to exit`, async () => ((await view(id))?.state === "exited" ? await view(id) : undefined), 60_000);
const tarOf = (dir: string) => {
  const tar = join(dir, "..", `${RUN}.tar`);
  sh("tar", ["-cf", tar, "-C", dir, "."], { COPYFILE_DISABLE: "1" });
  return Bun.file(tar);
};

beforeAll(async () => {
  mkdirSync(shim);
  writeFileSync(join(shim, "docker"), `#!/bin/sh\nif [ "$1" = save ] && [ -e "${HOLD}" ]; then : > "${HOLD}.held"; while [ -e "${HOLD}" ]; do sleep 0.1; done; fi\nexec ${sh("which", ["docker"]).trim()} "$@"\n`, { mode: 0o755 });
  [kernelPort, controlPort, boxPort] = [await freePort(), await freePort(), await freePort()];
  writeFileSync(join(state, "key"), KEY);
  if (linux) sh("sudo", ["-n", "bash", join(core, "launcher/computer-net.sh")]);
  else sh("docker", ["network", "create", "--subnet", NET.subnet, "--gateway", NET.gateway, "-o", `com.docker.network.bridge.name=${NET.bridge}`, "-o", "com.docker.network.bridge.enable_icc=false", NETWORK]);
  sh("docker", ["build", "-q", "-t", IMAGE, join(core, "test/sandbox/fake")]);
  // Boxes resolve through public resolvers, so the VM's host name is dialled by address.
  if (!linux) hostIp = sh("docker", ["run", "--rm", "--entrypoint", "getent", IMAGE, "hosts", "host.docker.internal"]).split(/\s+/)[0] ?? "";
  sh("docker", ["network", "create", CORE_NET]);
  // Stand-ins that accept TCP: the gate on 7000, Postgres on 5432.
  for (const [name, port] of [[GATE, 7000], [PG, 5432]] as const)
    sh("docker", ["run", "-d", "--name", name, "--network", CORE_NET, "--entrypoint", "bun", IMAGE, "-e", `require("node:net").createServer((s) => s.end()).listen(${port}, "0.0.0.0")`]);
  await kernel.start(kernelPort);
  await startLauncher();
}, 240_000);

afterAll(async () => {
  proc?.kill();
  await kernel.stop();
  for (const n of [...names(), ...sh("docker", ["ps", "-aq", "--filter", `name=aidenhq-sbx-app-${RUN}`]).split("\n").filter(Boolean)]) sh("docker", ["rm", "-f", "-v", n]);
  for (const n of sh("docker", ["network", "ls", "-q", "--filter", "label=aidenhq.app"]).split("\n").concat(sh("docker", ["network", "ls", "-q", "--filter", "label=aidenhq.canary"]).split("\n")).filter(Boolean)) {
    if (!sh("docker", ["network", "inspect", "-f", "{{.Name}}", n]).includes(RUN)) continue;
    for (const c of [GATE, PG]) spawnSync("docker", ["network", "disconnect", "-f", n, c]);
    spawnSync("docker", ["network", "rm", n]);
  }
  sh("docker", ["rm", "-f", GATE, PG]);
  sh("docker", ["network", "rm", CORE_NET]);
  for (const v of sh("docker", ["volume", "ls", "-q", "--filter", `name=${RUN}`]).split("\n").filter(Boolean)) sh("docker", ["volume", "rm", "-f", v]);
  for (const n of sh("docker", ["ps", "-aq", "--filter", `name=aidenhq-sbx-${CLAUDE_ID}-g`]).split("\n").filter(Boolean)) sh("docker", ["rm", "-f", n]);
  for (const i of appImages) spawnSync("docker", ["rmi", "-f", i]);
  sh("docker", ["rmi", "-f", IMAGE]);
  if (!linux) sh("docker", ["network", "rm", NETWORK]);
  rmSync(state, { recursive: true, force: true });
});

test("put is idempotent per generation", async () => {
  const a = `${RUN}a`;
  const first = RunView.parse(await (await put(a, session(a, "sleep=60"))).json());
  expect(first).toMatchObject({ id: a, gen: 1, state: "running" });
  expect(await (await put(a, session(a, "sleep=60"))).json()).toEqual(first);
  expect(names()).toEqual([`aidenhq-sbx-${a}-g1`]);
  expect((await put(a, session(a, "sleep=60", 2))).status).toBe(200);
  expect(names()).toEqual([`aidenhq-sbx-${a}-g2`]);
  const stale = await put(a, session(a, "sleep=60", 1));
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: "stale_gen" });
  // Stop keeps the container and its folder; purge takes them away.
  expect((await api(`/runs/${a}?gen=2`, { method: "DELETE" })).status).toBe(200);
  expect(names()).toEqual([`aidenhq-sbx-${a}-g2`]);
  expect(await view(a)).toMatchObject({ gen: 2, state: "exited" });
  expect((await api(`/runs/${a}/result`)).status).toBe(200);
  expect((await api(`/runs/${a}`, { method: "DELETE" })).status).toBe(400);
  await api(`/runs/${a}?gen=2&purge=1`, { method: "DELETE" });
  expect(names()).toEqual([]);
  expect((await api(`/runs/${a}/result`)).status).toBe(404);
});

test("a container that never started is not running, and the same generation recovers it", async () => {
  const id = `${RUN}z`;
  sh("docker", ["create", "--name", `aidenhq-sbx-${id}-g1`, "--label", "aidenhq.sandbox=" + id, "--label", "aidenhq.gen=1", "--label", "aidenhq.kind=session", IMAGE, "true"]);
  expect(await view(id)).toMatchObject({ state: "missing", exitCode: null });
  expect(RunView.parse(await (await put(id, session(id, "result"))).json())).toMatchObject({ gen: 1 });
  expect(await exited(id)).toMatchObject({ exitCode: 0, hasResult: true });
  // Docker removes the exited container behind the launcher's back: its generation's result still answers.
  sh("docker", ["rm", "-f", `aidenhq-sbx-${id}-g1`]);
  expect((await resultOf(id)).result).toBeNull();
  expect(RunResult.parse(await (await api(`/runs/${id}/result?gen=1`)).json()).result).toMatchObject({ exit: "done" });
  expect(RunResult.parse(await (await api(`/runs/${id}/result?gen=2`)).json()).result).toBeNull();
  // A newer generation's container never answers for an older generation.
  await put(id, session(id, "sleep=60", 2));
  expect(RunResult.parse(await (await api(`/runs/${id}/result?gen=1`)).json()).result).toMatchObject({ exit: "done" });
  await api(`/runs/${id}?gen=2&purge=1`, { method: "DELETE" });
});

test("launcher restart forgets nothing it needs", async () => {
  const id = `${RUN}b`;
  await put(id, session(id, "progress;wait=r;checkpoint;result"));
  await until("the box at its latch", async () => (await file(id, "at-r")).status === 200 || undefined, 60_000);
  killHard();
  await startLauncher();
  expect(await view(id)).toMatchObject({ state: "running", hasResult: false });
  writeFileSync(join(outDir(state, id, 1), "go-r"), "1");
  const done = await exited(id);
  expect(done).toMatchObject({ exitCode: 0, hasResult: true });
  const r = await resultOf(id);
  expect(r.result).toMatchObject({ exit: "done" });
  expect(r.checkpoint).toMatchObject({ n: 1 });
  const progress = z.object({ lines: z.array(z.string()), next: z.number() }).parse(await (await api(`/runs/${id}/progress?after=0`)).json());
  expect(progress.lines).toHaveLength(1);
  expect(progress.next).toBeGreaterThan(10);
  // The cursor is a byte offset: from the end there is nothing more.
  expect(await (await api(`/runs/${id}/progress?after=${progress.next}`)).json()).toEqual({ lines: [], next: progress.next });
  // A generation's own file is read by its number; one with no folder is missing, never an empty file.
  expect(await (await api(`/runs/${id}/progress?gen=1&after=0`)).json()).toEqual(progress);
  expect((await api(`/runs/${id}/progress?gen=2&after=0`)).status).toBe(404);
});

test("exit is hinted and listed", async () => {
  const hinted = `${RUN}c`, quiet = `${RUN}d`;
  await put(hinted, session(hinted, "progress;result"));
  const hint = await until("a hint", async () => kernel.seen.find((s) => s.url === "/sandbox/hint" && s.body.includes(hinted)));
  expect(Hint.parse(JSON.parse(hint.body))).toEqual({ id: hinted, gen: 1, exitCode: 0 });
  await kernel.stop();
  await put(quiet, session(quiet, "result"));
  expect(await exited(quiet)).toMatchObject({ exitCode: 0, hasResult: true });
  await kernel.start(kernelPort);
});

test("forwarder holds through a kernel restart", async () => {
  const id = `${RUN}e`;
  await kernel.stop();
  const before = kernel.seen.length;
  await put(id, session(id, "model"));
  // The launcher holds the box's call (the kernel refuses the connection, as a restarting one does) and answers it only once the kernel is back.
  await until("the launcher to hold the box's call", async () => launcherLog().includes("holding the call until it answers") || undefined, 60_000);
  expect(kernel.seen.length).toBe(before);
  await kernel.start(kernelPort);
  expect(await exited(id)).toMatchObject({ exitCode: 0 });
  const calls = kernel.seen.slice(before).filter((s) => s.url === "/sandbox/api/v1/responses");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.headers.authorization).toBe(`Bearer token-${id}`);
  expect(await (await file(id, "model.json")).json()).toMatchObject({ status: 200 });
}, 120_000);

// [R:core.box-no-credentials] for the Claude harness: the owner's plan login lives in the launcher's claude-login folder, which
// only the claude box mounts. A session box running the claude harness, and a model check, see their sandbox token and nothing of
// the login, the launcher's key or a vendor key in the launcher's environment: not in their environment, not in any mount. The harness's calls go to the kernel with that token.
test("a claude-harness session and a model check hold no credential but their own sandbox token", async () => {
  const canary = `plan-login-canary-${RUN}`;
  const login = join(state, "claude-login");
  mkdirSync(login, { recursive: true, mode: 0o700 });
  writeFileSync(join(login, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: canary, refreshToken: canary } }));
  // Each mount is exactly the one the launcher means, and nothing in it holds the login or the launcher's key. A named
  // volume (the shared package cache) has no host path to resolve: its name is what Docker gives it.
  const VOLUME = "volume:";
  const mounts = (id: string, want: Record<string, string>) => {
    const got = sh("docker", ["inspect", "-f", "{{range .Mounts}}{{.Type}}|{{.Destination}}|{{.Source}}|{{.Name}}\n{{end}}", `aidenhq-sbx-${id}-g1`]).split("\n").filter(Boolean).map((l) => l.split("|") as [string, string, string, string]);
    expect(Object.fromEntries(got.map(([type, d, src, name]) => [d, type === "volume" ? `${VOLUME}${name}` : realpathSync(src)])))
      .toEqual(Object.fromEntries(Object.entries(want).map(([d, src]) => [d, src.startsWith(VOLUME) ? src : realpathSync(src)])));
    for (const src of Object.values(want)) {
      if (src.startsWith(VOLUME)) continue;
      const files = statSync(src).isDirectory() ? readdirSync(src, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)) : [src];
      for (const f of files) expect(readFileSync(f, "utf8")).not.toMatch(new RegExp(`${canary}|${KEY}`));
    }
  };
  const clean = (env: Record<string, string>, id: string) => {
    expect(env["AIDENHQ_SANDBOX_TOKEN"]).toBe(`token-${id}`); // the scan sees the one credential the box has
    for (const [k, x] of Object.entries(env)) {
      expect(`${k}=${x}`).not.toContain(canary);
      expect(`${k}=${x}`).not.toContain(KEY);
      expect(`${k}=${x}`).not.toContain(VENDOR);
      if (/KEY|TOKEN|SECRET/.test(k)) expect([k, x]).toEqual([k, `token-${id}`]);
    }
  };
  const resolv = join(state, "resolv.conf");

  const id = `${RUN}cred`;
  const before = kernel.seen.length;
  const run = session(id, "env;messages;sleep=60");
  if (run.spec.kind !== "session") throw new Error("not a session");
  await put(id, { ...run, spec: { ...run.spec, sessionJson: { ...run.spec.sessionJson, harness: "claude", kernelUrl: loadConfig(env()).boxUrl } } });
  await until("the session's messages call", async () => (await file(id, "messages.json")).status === 200 || undefined, 60_000);
  clean(await (await file(id, "env.json")).json(), id);
  mounts(id, { "/etc/resolv.conf": resolv, "/aidenhq-out": outDir(state, id, 1), "/aidenhq-in": inDir(state, id), "/aidenhq-cache": `${VOLUME}${PKG_CACHE_VOLUME}` });
  const calls = kernel.seen.slice(before).filter((x) => x.url === "/sandbox/api/v1/messages");
  expect(calls.map((x) => x.headers.authorization)).toEqual([`Bearer token-${id}`]);

  const cid = `${RUN}credc`;
  const ctx = mkdtempSync(join(tmpdir(), "ahq-ctx-"));
  mkdirSync(join(ctx, "ws"));
  mkdirSync(join(ctx, "recipe"));
  writeFileSync(join(ctx, "recipe", "recipe.ts"), "// the recipe");
  expect((await api(`/runs/${cid}/context`, { method: "PUT", body: tarOf(ctx) })).status).toBe(200);
  const probe = `require("node:fs").writeFileSync("/aidenhq-out/env.json", JSON.stringify(process.env)); setTimeout(() => {}, 60000)`;
  expect((await put(cid, PutRun.parse({ gen: 1, spec: { kind: "check", image: IMAGE, command: ["bun", "-e", probe], timeoutMs: 120_000, readOnly: true, judge: "recipe", token: `token-${cid}` } }))).status).toBe(200);
  await until("the check's env", async () => (await file(cid, "env.json")).status === 200 || undefined, 60_000);
  clean(await (await file(cid, "env.json")).json(), cid);
  mounts(cid, { "/etc/resolv.conf": resolv, "/aidenhq-out": outDir(state, cid, 1), "/workspace": join(inDir(state, cid), "ws"), "/aidenhq-judge": join(inDir(state, cid), "recipe") });
  rmSync(ctx, { recursive: true, force: true });
  rmSync(join(login, ".credentials.json"));
}, 180_000);

// [R:core.box-no-credentials]'s one exception: a session on the owner's Claude plan mounts the claude box's login folder at
// /claude-login, read-write, so the unmodified CLI refreshes the login where the claude box keeps it. Only such a session, and
// only once someone has signed in (the test above: a session without a plan mounts nothing of it).
test("a plan session mounts the plan login read-write, and none is mounted before a sign-in", async () => {
  const login = join(state, "claude-login");
  mkdirSync(login, { recursive: true, mode: 0o700 });
  rmSync(join(login, ".credentials.json"), { force: true });
  const planned = (id: string) => {
    const run = session(id, "env;sleep=60");
    if (run.spec.kind !== "session") throw new Error("not a session");
    return { ...run, spec: { ...run.spec, sessionJson: { ...run.spec.sessionJson, harness: "claude", model: "sonnet", plan: { budgetUsd: 5 } } } };
  };
  const none = await put(`${RUN}plan0`, planned(`${RUN}plan0`));
  expect(none.status).toBe(400);
  expect(await none.text()).toContain("claude_signed_out");
  expect(existsSync(join(login, ".credentials.json"))).toBe(false);

  writeFileSync(join(login, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r" } }), { mode: 0o600 });
  const id = `${RUN}plan`;
  expect((await put(id, planned(id))).status).toBe(200);
  await until("the plan session's env", async () => (await file(id, "env.json")).status === 200 || undefined, 60_000);
  const got = sh("docker", ["inspect", "-f", '{{range .Mounts}}{{if eq .Destination "/claude-login"}}{{.Source}}|{{.RW}}{{end}}{{end}}', `aidenhq-sbx-${id}-g1`]).trim().split("|");
  expect([realpathSync(got[0] ?? ""), got[1]]).toEqual([realpathSync(login), "true"]);
  rmSync(join(login, ".credentials.json"));
}, 120_000);

test("files never escape the run folder", async () => {
  const id = `${RUN}f`;
  // A result.json that is a link to a valid result on the host is no result, and no checkpoint or progress is read through a link.
  const hostResult = join(state, "host-result.json");
  writeFileSync(hostResult, JSON.stringify({ exit: "done" }));
  await put(id, session(id, `progress;symlink;linkresult=${hostResult}`));
  await exited(id);
  expect(await view(id)).toMatchObject({ hasResult: false });
  expect((await resultOf(id)).result).toBeNull();
  writeFileSync(join(outDir(state, id, 1), "secret.txt"), "secret");
  expect((await file(id, "progress.jsonl")).status).toBe(200);
  // A ranged read returns only the range and the file's whole size; a range off either end is refused or empty, never the file.
  const ranged = await api(`/runs/${id}/files/secret.txt?from=2&max=3`);
  expect(ranged.status).toBe(200);
  expect(ranged.headers.get("x-file-size")).toBe("6");
  expect(await ranged.text()).toBe("cre");
  expect((await api(`/runs/${id}/files/secret.txt?max=0`)).status).toBe(400);
  expect((await file(id, "escape-file")).status).toBe(404);
  expect((await file(id, "escape-dir/hostname")).status).toBe(404);
  // fetch would normalise `..`: send the raw path.
  for (const path of ["../secret.txt", "%2e%2e/secret.txt", "..%2fsecret.txt"]) {
    const status = await new Promise<number>((resolve) => http.get({ host: "127.0.0.1", port: controlPort, path: `/runs/${id}/files/${path}`, headers: { authorization: `Bearer ${KEY}` } }, (r) => (r.resume(), resolve(r.statusCode ?? 0))));
    expect(status).toBe(404);
  }
});

test("a relaunch resumes the checkpoint of its own earlier generation, and no result carries over", async () => {
  const id = `${RUN}r`;
  await put(id, session(id, "checkpoint;result"));
  await exited(id);
  await put(id, session(id, "resumed;sleep=30", 2, { sandbox: id, checkpoint: 1 }));
  await until("the resumed manifest", async () => (await file(id, "resumed.json")).status === 200 || undefined);
  expect(await (await file(id, "resumed.json")).json()).toMatchObject({ n: 1 });
  // Generation 2 starts with none of generation 1's files.
  expect(await view(id)).toMatchObject({ gen: 2, hasResult: false });
  expect((await resultOf(id)).checkpoint).toBeNull();
  const none = await put(id, session(id, "result", 3, { sandbox: id, checkpoint: 9 }));
  expect(none.status).toBe(409);
});

test("a ttyd credential comes from term.json and the control key never reaches the box", async () => {
  const id = `${RUN}t`;
  await put(id, session(id, "term;sleep=30"));
  await until("term.json", async () => (await file(id, "term.json")).status === 200 || undefined);
  // The Docker VM's boxes are not routable from this host.
  if (!linux) return;
  const r = await api(`/runs/${id}/term/`);
  expect([r.status, await r.text()]).toEqual([200, "terminal"]);
});

test("the launcher refuses a network that is not the one computer-net.sh makes, and a kernel address with a path", async () => {
  proc?.kill();
  proc = undefined;
  const bad = Bun.spawn(["bun", "launcher/main.ts"], { cwd: core, env: { ...env(), LAUNCHER_NET_SUBNET: "10.99.0.0/24" }, stdout: "ignore", stderr: "pipe" });
  expect(await bad.exited).not.toBe(0);
  expect(await new Response(bad.stderr).text()).toContain("computer-net.sh");
  expect(() => loadConfig({ ...env(), KERNEL_URL: "http://127.0.0.1:1/sandbox" })).toThrow();
  expect(() => loadConfig({ ...env(), KERNEL_URL: "https://127.0.0.1:1" })).toThrow();
  await startLauncher();
});

test("only the launcher speaks for boxes", async () => {
  const id = `${RUN}g`;
  await put(id, session(id, "model"));
  await exited(id);
  const call = kernel.seen.filter((s) => s.url === "/sandbox/api/v1/responses").at(-1);
  expect(call?.headers[LAUNCHER_HEADER]).toBe(KEY);
  expect((await fetch(`http://127.0.0.1:${kernelPort}/sandbox/api/v1/responses`, { method: "POST", body: "{}" })).status).toBe(401);
  // The launcher's control API refuses a caller without its key, too.
  expect((await fetch(`http://127.0.0.1:${controlPort}/runs`)).status).toBe(401);
});

linuxTest("boxes reach the launcher and nothing else on the host", async () => {
  // Needs the host firewall and a host that has the gateway address: Linux only (the Docker VM has neither).
  const other = `${RUN}h`, probe = `${RUN}i`;
  const decoy = createServer((s) => s.end()).listen(0, "0.0.0.0");
  await until("the decoy to listen", async () => decoy.listening || undefined);
  const decoyPort = boundPort(decoy.address());
  await put(other, session(other, "listen=9999;sleep=60"));
  const otherIp = await until("the other box's address", async () => sh("docker", ["inspect", "-f", `{{(index .NetworkSettings.Networks "${NETWORK}").IPAddress}}`, `aidenhq-sbx-${other}-g1`]).trim() || undefined);
  const targets = [`${GATEWAY}:8200`, `${otherIp}:9999`, `${GATEWAY}:${decoyPort}`, "10.0.0.1:80", "192.168.1.1:80"];
  await put(probe, session(probe, `model;connect=${targets.join(",")}`));
  await exited(probe);
  decoy.close();
  expect(await (await file(probe, "model.json")).json()).toMatchObject({ status: 200 });
  expect(await (await file(probe, "connect.json")).json()).toEqual({ [targets[0] ?? ""]: true, [targets[1] ?? ""]: false, [targets[2] ?? ""]: false, [targets[3] ?? ""]: false, [targets[4] ?? ""]: false });
}, 120_000);

test("a check writes its verdict", async () => {
  const id = `${RUN}j`;
  const ctx = mkdtempSync(join(tmpdir(), "ahq-ctx-"));
  mkdirSync(join(ctx, "ws"));
  writeFileSync(join(ctx, "ws", "verdict.in"), '{"pass":true}');
  writeFileSync(join(ctx, "ws", "result.in"), '\uFEFF{"ok":true}');
  expect((await api(`/runs/${id}/context`, { method: "PUT", body: tarOf(ctx) })).status).toBe(200);
  const script = "cp /workspace/verdict.in /aidenhq-out/verdict.json && cp /workspace/result.in /aidenhq-out/result.json && ! touch /workspace/new";
  expect((await put(id, check(["sh", "-c", script], { readOnly: true }))).status).toBe(200);
  expect(await exited(id)).toMatchObject({ exitCode: 0, hasResult: true });
  const r = await resultOf(id);
  expect(r.result).toMatchObject({ exitCode: 0, timedOut: false, verdict: '{"pass":true}', result: '\uFEFF{"ok":true}' });
  expect(await (await file(id, "verdict.json")).json()).toEqual({ pass: true });
  rmSync(ctx, { recursive: true, force: true });
});

test("removing a run stops its staging job: nothing is published and no temp folder is left", async () => {
  const id = `${RUN}s`;
  const build = PutRun.parse({ gen: 1, spec: { kind: "build", builder: "unused", tag: `t-${RUN}`, timeoutMs: 60_000, base: IMAGE } });
  const [base, next] = ["base", "base.next"].map((d) => join(state, "runs", id, d));
  writeFileSync(HOLD, "");
  // The first launch starts staging the base and answers busy; the job stops at its `docker save`.
  expect((await put(id, build)).status).toBe(503);
  await until("the job reaches docker save", async () => existsSync(`${HOLD}.held`));
  expect((await api(`/runs/${id}?gen=1&remove=1`, { method: "DELETE" })).status).toBe(200);
  // Released after the removal, the job ends without publishing and takes its temp folder with it.
  rmSync(HOLD);
  await until("the job ends", async () => !existsSync(next as string));
  expect(existsSync(base as string)).toBe(false);
  await api(`/runs/${id}?gen=1&purge=1`, { method: "DELETE" });
}, 60_000);

test("a check past its time limit is killed, and a context with a link is refused", async () => {
  const id = `${RUN}k`;
  // A check runs only on a snapshot it was sent: without one it is refused, never run on an empty tree.
  const bare = await api(`/runs/${RUN}n`, { method: "PUT", body: JSON.stringify(check(["true"], { readOnly: true })) });
  expect(bare.status).toBe(409);
  // An empty snapshot here.
  const snap = mkdtempSync(join(tmpdir(), "ahq-snap-"));
  mkdirSync(join(snap, "ws"));
  expect((await api(`/runs/${id}/context`, { method: "PUT", body: tarOf(snap) })).status).toBe(200);
  rmSync(snap, { recursive: true, force: true });
  await put(id, check(["sleep", "600"], { readOnly: true, timeoutMs: 1000 }));
  await exited(id);
  expect((await resultOf(id)).result).toMatchObject({ timedOut: true, exitCode: null });
  const ctx = mkdtempSync(join(tmpdir(), "ahq-ctx-"));
  symlinkSync("/etc", join(ctx, "link"));
  const refused = await api(`/runs/${id}/context`, { method: "PUT", body: tarOf(ctx) });
  expect(refused.status).toBe(400);
  rmSync(ctx, { recursive: true, force: true });
});

const appLog = (name: string, want: string) => until(`${name}'s log to show ${want}`, async () => ((await apps().logs(name)).includes(want) || undefined), 60_000);

test("an app restarts after a crash, keeps its data across generations and rolls back to an earlier image", async () => {
  const name = `${RUN}x`, a = appImage(1), b = appImage(2), port = apps();
  const first = await port.start(name, 1, appSpec(a, { stateful: true, env: { CRASH_ONCE: "1", GREETING: "hi" } }));
  expect(first.gen).toBe(1);
  // The first boot exits; the restart policy brings it back with its secrets and volume.
  await appLog(name, "boot=2 secrets=AIDENHQ_APP_TOKEN,API_KEY key=k1 greeting=hi");
  const up = await until("the app to be running again", async () => {
    const s = await port.status(name);
    return s?.state === "running" && s.restarts >= 1 ? s : undefined;
  });
  expect(up.address).toMatch(/^10\.\d+\.\d+\.\d+:8080$/);
  // The host reaches an app's address only on Linux (a Docker VM's bridge is not routable from the Mac).
  if (linux) expect(await until("the app to be healthy", async () => (await port.status(name))?.healthy || undefined)).toBe(true);
  // Secrets are files: never in the container's configuration.
  expect(sh("docker", ["inspect", appContainer(name, 1)])).not.toContain("ahqa_test");
  // A redeploy with a rotated secret, then a rollback to the first image: each a new generation on the same volume.
  await port.start(name, 2, appSpec(b, { stateful: true, secrets: { AIDENHQ_APP_TOKEN: "ahqa_test", API_KEY: "k2" } }));
  await appLog(name, "boot=3 secrets=AIDENHQ_APP_TOKEN,API_KEY key=k2");
  // The replaced generation stays, stopped (and stopped through a Docker restart), until the new one is released once routed.
  expect(sh("docker", ["inspect", "-f", "{{.State.Status}} {{.HostConfig.RestartPolicy.Name}}", appContainer(name, 1)]).trim()).toBe("exited no");
  await port.release(name, 2);
  expect(spawnSync("docker", ["inspect", appContainer(name, 1)]).status).not.toBe(0);
  await port.start(name, 3, appSpec(a, { stateful: true }));
  await appLog(name, "boot=4");
  expect(sh("docker", ["inspect", "-f", "{{.Image}}", appContainer(name, 3)]).trim()).toBe(a);
  // Apps are not sandboxes: never listed with them, and their restarts wake no one.
  expect((await runs()).some((r) => r.id === `app-${name}`)).toBe(false);
  expect(kernel.seen.some((x) => x.url === "/sandbox/hint" && x.body.includes(name))).toBe(false);
  // Stop keeps the data; remove deletes the container, network, secrets and data.
  await port.stop(name, 3);
  expect(await port.status(name)).toMatchObject({ gen: 3, state: "exited", healthy: false });
  expect(sh("docker", ["volume", "ls", "-q", "--filter", `name=aidenhq-app-${name}-data`]).trim()).not.toBe("");
  await port.stop(name, 3, { remove: true });
  expect(await port.status(name)).toBeNull();
  expect(sh("docker", ["volume", "ls", "-q", "--filter", `name=aidenhq-app-${name}-data`]).trim()).toBe("");
  expect(spawnSync("docker", ["network", "inspect", `aidenhq-app-${name}`]).status).not.toBe(0);
  expect(spawnSync("ls", [join(state, "runs", `app-${name}`)]).status).not.toBe(0);
}, 180_000);

test("a failed verdict brings the kept generation back at its own address, once; a release takes what the routed one replaced", async () => {
  const name = `${RUN}k`, port = apps();
  await port.start(name, 1, appSpec(appImage(4)));
  await appLog(name, "app up");
  const first = await until("generation 1's address", async () => (await port.status(name))?.address ?? undefined);
  await port.start(name, 2, appSpec(appImage(6)));
  // Generation 2 never takes the kept one's address.
  expect((await port.status(name))?.address).not.toBe(first);
  const back = await port.restore(name, 1, 2);
  expect(back).toMatchObject({ gen: 1, address: first });
  expect(await until("generation 1 to run again", async () => ((await port.status(name))?.state === "running" ? await port.status(name) : undefined))).toMatchObject({ gen: 1, address: first });
  // Its own restart policy is back; generation 2 is gone.
  expect(sh("docker", ["inspect", "-f", "{{.HostConfig.RestartPolicy.Name}}", appContainer(name, 1)]).trim()).toBe("unless-stopped");
  expect(spawnSync("docker", ["inspect", appContainer(name, 2)]).status).not.toBe(0);
  // A retry after a lost answer is the same restore: generation 1 at its address.
  expect(await port.restore(name, 1, 2)).toMatchObject({ gen: 1, address: first });
  await port.stop(name, 2, { remove: true });
  expect(await port.status(name)).toBeNull();
}, 180_000);

test("an app reaches its gate and Postgres by name and nothing else, and the gate reaches it", async () => {
  const other = `${RUN}y`, name = `${RUN}w`, image = appImage(3), port = apps();
  const o = await port.start(other, 1, appSpec(image));
  const pgCore = sh("docker", ["inspect", "-f", `{{(index .NetworkSettings.Networks "${CORE_NET}").IPAddress}}`, PG]).trim();
  // On Linux, computer-net.sh's rule also keeps the app off a host listener and the LAN.
  const decoy = createServer((x) => x.end()).listen(0, "0.0.0.0");
  await until("the decoy to listen", async () => decoy.listening || undefined);
  const offHost = linux ? [`${GATEWAY}:${boundPort(decoy.address())}`, "10.0.0.1:80", "192.168.1.1:80"] : [];
  const targets = ["postgres:5432", "gate:7000", `${pgCore}:5432`, o.address ?? "", ...offHost];
  await port.start(name, 1, appSpec(image, { env: { PROBE: targets.join(",") } }));
  await appLog(name, "connect ");
  decoy.close();
  const line = (await port.logs(name)).split("\n").find((l) => l.startsWith("connect ")) ?? "";
  expect(JSON.parse(line.slice(8))).toEqual(Object.fromEntries(targets.map((t, i) => [t, i < 2])));
  const address = (await until("an address", async () => (await port.status(name))?.address ?? undefined)) ?? "";
  const fromGate = () => sh("docker", ["exec", GATE, "bun", "-e", `console.log((await fetch("http://${address}/health")).status)`]).trim();
  expect(fromGate()).toBe("200");
  // A gate recreated by an apply loses its networks; the launcher's sweep joins it again at the same address.
  const net = `aidenhq-app-${name}`, gateIp = () => spawnSync("docker", ["inspect", "-f", `{{with index .NetworkSettings.Networks "${net}"}}{{.IPAddress}}{{end}}`, GATE], { encoding: "utf8" }).stdout.trim();
  const before = gateIp();
  sh("docker", ["network", "disconnect", "-f", net, GATE]);
  expect(await until("the gate to rejoin", async () => gateIp() || undefined, 30_000)).toBe(before);
  expect(fromGate()).toBe("200");
  await port.stop(name, 1, { remove: true });
  await port.stop(other, 1, { remove: true });
}, 180_000);

test("the kernel's request reaches the running generation at the address the launcher inspects, and no other", async () => {
  const name = `${RUN}r`, port = apps();
  await port.start(name, 1, appSpec(appImage(6)));
  await appLog(name, "app up");
  const send = port.request;
  if (!send) throw new Error("the launcher port sends no requests");
  // Another generation than the running one is refused before anything is sent.
  expect(send(name, 2, { method: "GET", path: "/echo", headers: {} })).rejects.toThrow("not_running");
  expect(send(name, 1, { method: "GET", path: "//evil.example/x", headers: {} })).rejects.toThrow("400");
  // The host reaches an app's address only on Linux (a Docker VM's bridge is not routable from the Mac).
  if (linux) {
    const r = await send(name, 1, { method: "POST", path: "/echo?x=1", headers: { "x-aidenhq-identity": "tok", "content-type": "application/json" }, body: '{"a":1}' });
    expect(r).toMatchObject({ status: 201, headers: { "set-cookie": ["a=1", "b=2"] } });
    expect(JSON.parse(r.body)).toEqual({ method: "POST", url: "/echo?x=1", identity: "tok", body: '{"a":1}' });
    const big = await send(name, 1, { method: "GET", path: "/big", headers: {} });
    expect(big.body.length).toBe(50_000);
    expect(big.cut).toBe(true);
  }
  await port.stop(name, 1, { remove: true });
}, 180_000);

test("an app gets back only the capabilities it declares, and the launcher reads its CPU and memory", async () => {
  const name = `${RUN}c`, port = apps();
  await port.start(name, 1, appSpec(appImage(6), { caps: ["NET_BIND_SERVICE"] }));
  await appLog(name, "app up");
  expect(sh("docker", ["inspect", "-f", "{{json .HostConfig.CapAdd}}|{{json .HostConfig.CapDrop}}", appContainer(name, 1)]).trim()).toMatch(/^\["(CAP_)?NET_BIND_SERVICE"\]\|\["(CAP_)?ALL"\]$/);
  const used = await port.stats?.();
  expect(used?.[name]).toMatchObject({ mem_bytes: expect.any(Number), mem_limit_bytes: 256 * 1024 * 1024 });
  await port.stop(name, 1, { remove: true });
}, 180_000);

test("a replacement that does not start leaves the running generation serving", async () => {
  const name = `${RUN}u`, port = apps();
  await port.start(name, 1, appSpec(appImage(4)));
  await appLog(name, "app up");
  // The image exists, but its user does not: Docker refuses to start it. (A replacement that starts and then crashes is
  // the caller's to roll back, by its health.)
  expect(port.start(name, 2, appSpec(appImage(5, "nosuchuser")))).rejects.toThrow("docker_run_failed");
  expect(await until("generation 1 to run again", async () => {
    const st = await port.status(name);
    return st?.state === "running" ? st : undefined;
  })).toMatchObject({ gen: 1 });
  await port.stop(name, 2, { remove: true });
  expect(await port.status(name)).toBeNull();
}, 180_000);

test("a multi-service app runs each service as a container of its generation: they name each other, keep their volumes and are read, replaced and removed together", async () => {
  const name = `${RUN}m`, img = appImage(7), port = apps(), id = `app-${name}`;
  // A volume legacy compose left for this app (its project and key): the new generation mounts it where it is.
  sh("docker", ["volume", "create", "--label", `com.docker.compose.project=${id}`, "--label", "com.docker.compose.volume=old", `${id}_old`]);
  const spec = (services: AppSpec["services"]) => appSpec(img, { needs: [{ service: "migrate", condition: "completed" }], service: "web", stateful: true, volumes: [{ name: "store", target: "/data" }, { name: "old", target: "/old" }], env: { PROBE: "cache:9100,gate:7000", PROBE_RETRY: "1" }, services });
  const sidecars = (cacheImage = img): AppSpec["services"] => [
    // A one-shot the rest wait for: it finishes well before they start, and counts as done, not down.
    { name: "migrate", image: img, env: {}, entrypoint: ["bun", "-e", "console.log('migrated')"] },
    { name: "cache", image: cacheImage, env: { PORT: "9100" }, volumes: [{ target: "/scratch" }], restart: "unless-stopped", needs: [{ service: "migrate", condition: "completed" }] },
    // It depends on web, so it starts after it, and finds it.
    { name: "worker", image: img, env: { PORT: "9000", PROBE: "web:8080,cache:9100,postgres:5432", PROBE_RETRY: "1" }, late: true },
  ];
  await port.start(name, 1, spec(sidecars()));
  const workerSaw = await until("the worker's probe", async () => (await port.logs(name, { service: "worker" })).split("\n").find((l) => l.startsWith("connect ")));
  expect(JSON.parse(workerSaw.slice(8))).toEqual({ "web:8080": true, "cache:9100": true, "postgres:5432": true });
  const webSaw = (await port.logs(name, { service: "web" })).split("\n").find((l) => l.startsWith("connect ")) ?? "";
  expect(JSON.parse(webSaw.slice(8))).toEqual({ "cache:9100": true, "gate:7000": true });
  // Every service's lines, each under its name; one service's alone; a service the app does not run is refused.
  const all = await port.logs(name, { tail: 50 });
  expect(all).toContain("== web ==");
  expect(all).toContain("== worker ==");
  expect(port.logs(name, { service: "nope" })).rejects.toThrow("no_service");
  const s = await until("every service to run", async () => {
    const x = await port.status(name);
    return x?.state === "running" && x.services?.length === 4 ? x : undefined;
  });
  expect(s.services?.map((v) => [v.name, v.state])).toEqual([["web", "running"], ["migrate", "exited"], ["cache", "running"], ["worker", "running"]]);
  expect(await port.logs(name, { service: "migrate" })).toContain("migrated");
  expect((await port.stats?.())?.[name]).toMatchObject({ mem_limit_bytes: 3 * 256 * 1024 * 1024 });
  // Each service is hardened as the main one is; a service keeps the file's restart policy (compose's default: none).
  for (const [c, policy] of [[appContainer(name, 1), "unless-stopped"], [`${appContainer(name, 1)}_cache`, "unless-stopped"], [`${appContainer(name, 1)}_worker`, "no"]])
    expect(sh("docker", ["inspect", "-f", "{{json .HostConfig.CapDrop}}|{{json .HostConfig.SecurityOpt}}|{{.HostConfig.RestartPolicy.Name}}|{{.HostConfig.Memory}}", c ?? ""]).trim()).toMatch(new RegExp(`^\\["(CAP_)?ALL"\\]\\|\\["no-new-privileges"\\]\\|${policy}\\|268435456$`));
  const volumes = () => sh("docker", ["volume", "ls", "-q"]).split("\n").filter((v) => v.includes(name)).sort();
  // The compose file's own volume at /data is mounted there, not the platform's (Docker takes one mount per path).
  expect(sh("docker", ["inspect", "-f", '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}', appContainer(name, 1)]).trim()).toBe(`${id}_store`);
  expect(volumes()).toEqual([`aidenhq-${id}-data`, `${id}_old`, `${id}_store`, expect.stringMatching(new RegExp(`^aidenhq-anon-${id}_[0-9a-f]{16}$`))].sort());
  // A new generation replaces every container and keeps every volume.
  await port.start(name, 2, spec(sidecars()));
  expect(sh("docker", ["ps", "-a", "--format", "{{.Names}}", "--filter", `name=aidenhq-sbx-app-${name}-g`]).split("\n").filter(Boolean).sort()).toEqual([appContainer(name, 2), `${appContainer(name, 2)}_cache`, `${appContainer(name, 2)}_migrate`, `${appContainer(name, 2)}_worker`]);
  expect(volumes().length).toBe(4);
  // A replacement one of whose services does not start leaves every service of the running generation serving.
  await expect(port.start(name, 3, spec(sidecars(appImage(8, "nosuchuser"))))).rejects.toThrow("docker_run_failed");
  expect(await until("generation 2 to run again", async () => {
    const x = await port.status(name);
    return x?.state === "running" ? x : undefined;
  })).toMatchObject({ gen: 2 });
  // Only what ran comes back: the finished one-shot is not run again.
  expect(sh("docker", ["logs", `${appContainer(name, 2)}_migrate`]).match(/migrated/g)?.length).toBe(1);
  expect(sh("docker", ["ps", "-a", "--format", "{{.Names}}", "--filter", `name=aidenhq-sbx-app-${name}-g3`]).trim()).toBe("");
  // A service may not take a name the network's members or the app's own services hold.
  for (const bad of [[{ name: "gate", image: img, env: {} }], [{ name: "web", image: img, env: {} }]]) {
    const r = await put(id, { gen: 4, spec: { kind: "app", ...spec(bad) } });
    expect(r.status).toBe(400);
  }
  // Removing the app takes every container and volume of it.
  await port.stop(name, 3, { remove: true });
  expect(await port.status(name)).toBeNull();
  expect(volumes()).toEqual([]);
}, 240_000);

test("an app image must be pinned by digest", async () => {
  const id = `app-${RUN}v`;
  const r = await put(id, { gen: 1, spec: { kind: "app", ...appSpec(IMAGE) } });
  expect(r.status).toBe(400);
  expect(await r.text()).toContain("pinned by digest");
  expect(await apps().status(`${RUN}v`)).toBeNull();
});

// A job: one program on the fake image, its input a file, its answer a file, run as nobody on a read-only root.
const jobs = () => launcherJobs(launcherClient({ url: `http://127.0.0.1:${controlPort}`, key: () => KEY }), { pollMs: 200 });
const JOB_PROBE = `const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync("/aidenhq-in/input.json", "utf8"));
const fails = (f) => { try { f(); return false; } catch { return true; } };
const reach = input.url ? await fetch(input.url).then((r) => r.status, () => 0) : null;
fs.writeFileSync("/tmp/t", "x");
fs.writeFileSync("/aidenhq-out/result.json", JSON.stringify({ got: input.a, uid: process.getuid(), rootReadOnly: fails(() => fs.writeFileSync("/etc/x", "")), inputReadOnly: fails(() => fs.writeFileSync("/aidenhq-in/y", "")), reach }));`;

test("a job reads its input and writes its answer as nobody on a read-only root, and is gone after", async () => {
  const before = new Set(names());
  const r = await jobs().run({ image: IMAGE, command: ["bun", "-e", JOB_PROBE], input: JSON.stringify({ a: "b" }), timeoutMs: 60_000, network: "boxes", resultMax: 64 * 1024 });
  expect(r).toMatchObject({ exitCode: 0, timedOut: false });
  expect(JSON.parse(r.output ?? "null")).toEqual({ got: "b", uid: 65534, rootReadOnly: true, inputReadOnly: true, reach: null });
  // Purged by the caller: no container and no folder left.
  expect(names().filter((n) => !before.has(n))).toEqual([]);
  // An answer larger than the caller's cap is no answer.
  const big = await jobs().run({ image: IMAGE, command: ["bun", "-e", `require("node:fs").writeFileSync("/aidenhq-out/result.json", "x".repeat(5000))`], input: "{}", timeoutMs: 60_000, network: "boxes", resultMax: 1000 });
  expect(big.output).toBeNull();
}, 120_000);

test("a job joins a running app's network and reaches it; an app with no network refuses it", async () => {
  const name = `${RUN}k`, port = apps();
  await port.start(name, 1, appSpec(appImage(6)));
  const address = (await until("an address", async () => (await port.status(name))?.address ?? undefined)) ?? "";
  await appLog(name, "app up");
  const r = await jobs().run({ image: IMAGE, command: ["bun", "-e", JOB_PROBE], input: JSON.stringify({ url: `http://${address}/health` }), timeoutMs: 60_000, network: { app: name }, resultMax: 64 * 1024 });
  expect(JSON.parse(r.output ?? "null")).toMatchObject({ reach: 200 });
  // Hardened like any box: no capability, no new privileges, a read-only root.
  const id = `${RUN}jh`;
  expect((await put(id, { gen: 1, spec: { kind: "job", image: IMAGE, command: ["sleep", "30"], input: "{}", timeoutMs: 60_000, network: { app: name } } })).status).toBe(200);
  const hc = JSON.parse(sh("docker", ["inspect", "-f", "{{json .HostConfig}}", `aidenhq-sbx-${id}-g1`]));
  expect([hc.ReadonlyRootfs, hc.CapDrop, hc.SecurityOpt, hc.NetworkMode, hc.Privileged]).toEqual([true, ["ALL"], ["no-new-privileges"], `aidenhq-app-${name}`, false]);
  await api(`/runs/${id}?gen=1&purge=1`, { method: "DELETE" });
  await port.stop(name, 1, { remove: true });
  const gone = await put(`${RUN}jn`, { gen: 1, spec: { kind: "job", image: IMAGE, command: ["true"], input: "{}", timeoutMs: 60_000, network: { app: name } } });
  expect(gone.status).toBe(409);
  expect(await gone.text()).toContain("no_app_network");
}, 180_000);

// app_page_canary's browser: its own internal network from the canary range, the gate its one other member.
const CANARY_PROBE = `const net = require("node:net"), fs = require("node:fs"), dns = require("node:dns").promises;
const input = JSON.parse(fs.readFileSync("/aidenhq-in/input.json", "utf8"));
const tcp = (t) => new Promise((ok) => { const i = t.lastIndexOf(":"); const s = net.connect({ host: t.slice(0, i), port: Number(t.slice(i + 1)), timeout: 3000 }); s.on("connect", () => { s.destroy(); ok(true); }); s.on("error", () => ok(false)); s.on("timeout", () => { s.destroy(); ok(false); }); });
const reach = {};
for (const t of input.targets) reach[t] = await tcp(t);
const gate = await dns.lookup("gate", { family: 4 }).then((a) => a.address, () => "");
const lookup = await dns.lookup("example.com").then(() => true, () => false);
fs.writeFileSync("/aidenhq-out/result.json", JSON.stringify({ reach, gate, lookup, resolv: fs.readFileSync("/etc/resolv.conf", "utf8").trim() }));`;

test("a canary's job reaches the gate on its own internal network and nothing else, and the network goes with it", async () => {
  const name = `${RUN}c`, port = apps();
  await port.start(name, 1, appSpec(appImage(7)));
  const address = (await until("an address", async () => (await port.status(name))?.address ?? undefined)) ?? "";
  const pgCore = sh("docker", ["inspect", "-f", `{{(index .NetworkSettings.Networks "${CORE_NET}").IPAddress}}`, PG]).trim();
  const pgApp = sh("docker", ["inspect", "-f", `{{(index .NetworkSettings.Networks "aidenhq-app-${name}").IPAddress}}`, PG]).trim();
  const targets = ["gate:7000", `${address}`, `${pgApp}:5432`, `${pgCore}:5432`, "1.1.1.1:443", "8.8.8.8:53"];
  const r = await jobs().run({ image: IMAGE, command: ["bun", "-e", CANARY_PROBE], input: JSON.stringify({ targets }), timeoutMs: 60_000, network: { canary: name }, resultMax: 64 * 1024 });
  const out = JSON.parse(r.output ?? "null");
  expect(out.reach).toEqual(Object.fromEntries(targets.map((t, i) => [t, i === 0])));
  // The gate is the canary range's .2 (the pool's top /20), no name leaves the box, and the resolver answers nothing.
  expect(Number(String(out.gate).split(".")[2])).toBeGreaterThanOrEqual(240);
  expect(String(out.gate).split(".")[3]).toBe("2");
  expect(out.lookup).toBe(false);
  expect(out.resolv).toBe("nameserver 127.0.0.1");
  // Purged with its job: no canary network is left, and the gate stays on the app's own.
  expect(sh("docker", ["network", "ls", "-q", "--filter", "label=aidenhq.canary"]).trim()).toBe("");
  expect(sh("docker", ["inspect", "-f", `{{with index .NetworkSettings.Networks "aidenhq-app-${name}"}}ok{{end}}`, GATE]).trim()).toBe("ok");
  // An app that isn't running has no network to sit beside.
  await port.stop(name, 1, { remove: true });
  const gone = await put(`${RUN}cn`, { gen: 1, spec: { kind: "job", image: IMAGE, command: ["true"], input: "{}", timeoutMs: 60_000, network: { canary: name } } });
  expect(gone.status).toBe(409);
}, 180_000);

test("the sweep removes a job long past its deadline and keeps a fresh one", async () => {
  const box = (id: string, deadline: number) => ({ name: `aidenhq-sbx-${id}-g1`, cid: id, id, gen: 1, kind: "job", deadline, tag: null, state: "exited" as const, exitCode: 0, oom: false, restarts: 0, startedAt: null, finishedAt: null, config: null, image: null, service: null });
  const old = `${RUN}js`, fresh = `${RUN}jf`;
  for (const id of [old, fresh]) mkdirSync(join(state, "runs", id, "in"), { recursive: true });
  await sweepJobs(dockerRuntime({ runtimeClass: "runc", state, startMs: 60_000 }), state, [box(old, Date.now() - 11 * 60_000), box(fresh, Date.now() - 60_000)], Date.now());
  expect([existsSync(join(state, "runs", old)), existsSync(join(state, "runs", fresh))]).toEqual([false, true]);
  rmSync(join(state, "runs", fresh), { recursive: true, force: true });
});

// ---- The claude box: the kernel's own client and provider against the real launcher, with the fake `claude` (fake/claude.ts) ----

const claudeClient = (key = KEY) => launcherClaudeBox({ url: `http://127.0.0.1:${controlPort}`, key: () => key });
const runClaude = (run: ClaudeRun, stdin?: string, key = KEY) =>
  new Promise<{ code: number | null; out: string; err: string }>((ok) => {
    const p = claudeClient(key).spawn(run);
    let out = "", err = "";
    p.stdout.on("data", (d: Buffer) => void (out += d.toString()));
    p.stderr.on("data", (d: Buffer) => void (err += d.toString()));
    p.on("close", (code) => ok({ code, out, err }));
    p.stdin.end(stdin);
  });
const claudeBoxes = () => sh("docker", ["ps", "--format", "{{.Names}} {{.Image}} {{.Label \"aidenhq.kind\"}}", "--filter", `name=aidenhq-sbx-${CLAUDE_ID}-g`]).split("\n").filter(Boolean);
// What the fake `claude -p` was run with, from its answer's text.
const Said = z.object({ argv: z.array(z.string()), stdin: z.string(), max: z.string().nullable(), attachments: z.string().nullable(), home: z.string().nullable() });
const said = (out: string) => Said.parse(JSON.parse(z.object({ result: z.string() }).parse(out.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.type === "result")).result));
const upgrade = (path: string, key = KEY) =>
  new Promise<number>((ok, fail) => {
    const r = http.request({ host: "127.0.0.1", port: controlPort, path, headers: { authorization: `Bearer ${key}`, connection: "Upgrade", upgrade: "aidenhq-claude" } });
    r.on("upgrade", (res, sock) => (sock.destroy(), ok(res.statusCode ?? 0)));
    r.on("response", (res) => (res.resume(), ok(res.statusCode ?? 0)));
    r.on("error", fail);
    r.end();
  });

test("the Claude provider runs in the claude box the launcher starts, with the launcher's own arguments", async () => {
  const models = createModels({ providers: [createClaude({ spawn: claudeClient().spawn, log: () => undefined, now: Date.now })], active: () => ({ provider: "claude" }), log: () => undefined });
  try {
    const x = { signal: new AbortController().signal, effectKey: "k", stamp: async () => undefined, release: async () => undefined };
    const r = await models.turn({ model: "sonnet", effort: "high", instructions: "be brief", input: [{ role: "user", content: "hi" }], tools: [], affinity: "a1", maxOutput: 4096 }, x);
    if (r.value.kind !== "final") throw new Error(`not a final answer: ${r.value.kind}`);
    const s = Said.parse(JSON.parse(r.value.text));
    expect(s.argv.slice(0, 1)).toEqual(["-p"]);
    expect(s.argv.join(" ")).toContain("--tools  --strict-mcp-config --setting-sources  --no-session-persistence");
    expect(s.argv.slice(s.argv.indexOf("--model"), s.argv.indexOf("--model") + 4)).toEqual(["--model", "sonnet", "--effort", "high"]);
    expect(s.argv).not.toContain("--json-schema");
    expect(s.argv).toContain("--disable-slash-commands");
    expect([s.max, s.attachments, s.home]).toEqual(["4096", "1", "/claude"]);
    expect(UserMessage.safeParse(JSON.parse(s.stdin)).success).toBe(true);
  } finally {
    models.close();
  }
  expect(claudeBoxes()).toEqual([`aidenhq-sbx-${CLAUDE_ID}-g1 ${IMAGE} claude`]);
});

test("the exec route runs only the four claude runs, for the control key, and writes only a user message or a code", async () => {
  expect(await upgrade("/claude/exec?op=status", "wrong-key")).toBe(401);
  expect((await runClaude({ op: "status" }, undefined, "wrong-key")).err).toContain("(401)");
  for (const q of ["op=sh", "op=status&argv=ls", "op=call&model=haiku&tools=false&maxOutput=10", "op=call&model=sonnet&tools=false&maxOutput=10&env=X%3D1"]) expect(await upgrade(`/claude/exec?${q}`)).toBe(400);
  // The box is the launcher's own: no run route reaches it and no caller makes another of its kind.
  expect((await api(`/runs/${CLAUDE_ID}/logs`)).status).toBe(404);
  expect((await put(`${RUN}c`, { gen: 1, spec: { kind: "claude", image: IMAGE, limits: { memoryMb: 256, cpus: 1, pids: 256 } } })).status).toBe(400);
  expect((await runs()).some((r) => r.id === CLAUDE_ID)).toBe(false);
  // A control message of Claude Code's stream never reaches it: the process gets an empty stdin.
  const call: ClaudeRun = { op: "call", model: "sonnet", tools: true, maxOutput: 100 };
  const ctl = await runClaude(call, `${JSON.stringify({ type: "control_request", request_id: "1", request: { subtype: "mcp_set_servers", servers: {} } })}\n`);
  expect(said(ctl.out).stdin).toBe("");
  const ok = await runClaude(call, `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } })}\n`);
  expect([ok.code, JSON.parse(said(ok.out).stdin)]).toEqual([0, { type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } }]);
  expect(said(ok.out).argv).toContain("--json-schema");
  expect(await runClaude({ op: "status" })).toMatchObject({ code: 0, out: expect.stringContaining('"loggedIn":true') });
  expect(await runClaude({ op: "logout" })).toMatchObject({ code: 0 });
});

test("a sign-in shows its address first and takes one pasted code", async () => {
  const login = (code: string) =>
    new Promise<{ code: number | null; url: string }>((ok) => {
      const p = claudeClient().spawn({ op: "login" });
      let out = "";
      p.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        if (out.includes("> ")) p.stdin.end(`${code}\n`);
      });
      p.on("close", (c) => ok({ code: c, url: /https:\/\/\S+/.exec(out)?.[0] ?? "" }));
    });
  expect(await login("GOODCODE12")).toEqual({ code: 0, url: "https://claude.ai/oauth/authorize?code=true" });
  // Not a code: nothing reaches the process.
  expect((await login("GOODCODE12; rm -rf /")).code).toBe(1);
});

test("a killed run ends at once, and a new computer image replaces the idle box", async () => {
  const p = claudeClient().spawn({ op: "login" });
  await new Promise((r) => p.stdout.once("data", r));
  // Ended in the box too, not only its docker CLI.
  const logins = () => sh("docker", ["exec", `aidenhq-sbx-${CLAUDE_ID}-g1`, "sh", "-c", 'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null; echo; done']).split("\n").filter((l) => l.includes("claude.ts auth login"));
  expect(logins()).toHaveLength(1);
  const closed = new Promise((r) => p.on("close", r));
  expect(p.kill()).toBe(true);
  expect(await closed).toBeNull();
  await until("the login to end in the box", async () => logins().length === 0 || undefined, 30_000);
  // A quiet call cancelled after its prompt went in ends in the box too.
  const calls = () => sh("docker", ["exec", `aidenhq-sbx-${CLAUDE_ID}-g1`, "sh", "-c", 'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null; echo; done']).split("\n").filter((l) => l.includes("claude.ts -p"));
  const q = claudeClient().spawn({ op: "call", model: "sonnet", tools: false, maxOutput: 100 });
  q.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "WAIT" }] } })}\n`);
  await until("the quiet call to run", async () => calls().length === 1 || undefined, 30_000);
  expect(q.kill()).toBe(true);
  await until("the quiet call to end in the box", async () => calls().length === 0 || undefined, 30_000);
  // A cancel the moment the run starts, before its pid file can exist, still ends it in the box.
  const early = claudeClient().spawn({ op: "call", model: "sonnet", tools: false, maxOutput: 100 });
  early.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "WAIT" }] } })}\n`);
  early.on("spawn", () => early.kill());
  await new Promise((r) => early.on("close", r));
  await Bun.sleep(3000);
  await until("the early-cancelled call to end in the box", async () => calls().length === 0 || undefined, 30_000);
  const next = `aidenhq-sandbox-fake-app:${RUN}-claude`;
  execFileSync("docker", ["build", "-q", "-t", next, "-"], { input: `FROM ${IMAGE}\nLABEL v=claude\n` });
  appImages.push(next);
  proc?.kill();
  proc = undefined;
  claudeImage = next;
  try {
    await startLauncher();
    expect((await runClaude({ op: "status" })).code).toBe(0);
    expect(claudeBoxes()).toEqual([`aidenhq-sbx-${CLAUDE_ID}-g2 ${next} claude`]);
  } finally {
    claudeImage = IMAGE;
  }
});

test("an agent's workspace volume is removed on request, and kept while a container mounts it", async () => {
  const client = launcherClient({ url: `http://127.0.0.1:${controlPort}`, key: () => KEY });
  const vol = `ws-${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
  const box = `${RUN}-vol`;
  sh("docker", ["volume", "create", vol]);
  try {
    sh("docker", ["create", "--name", box, "-v", `${vol}:/workspace`, IMAGE]);
    // A stopped container still mounts it: Docker refuses, and the volume stays for another pass.
    expect(await client.removeVolume(vol)).toBe(false);
    expect(sh("docker", ["volume", "ls", "-q", "--filter", `name=${vol}`]).trim()).toBe(vol);
    sh("docker", ["rm", "-f", box]);
    expect(await client.removeVolume(vol)).toBe(true);
    expect(sh("docker", ["volume", "ls", "-q", "--filter", `name=${vol}`]).trim()).toBe("");
    // Already gone counts as removed; a name that is not a workspace volume is refused.
    expect(await client.removeVolume(vol)).toBe(true);
    await expect(client.removeVolume("aidenhq-app-x-data")).rejects.toThrow("400");
  } finally {
    spawnSync("docker", ["rm", "-f", box]);
    spawnSync("docker", ["volume", "rm", "-f", vol]);
  }
}, 60_000);

test("an export file is written into the running session's own workspace and nowhere else", async () => {
  const client = launcherClient({ url: `http://127.0.0.1:${controlPort}`, key: () => KEY });
  const id = `${RUN}ws`;
  const vol = `ws-${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
  sh("docker", ["volume", "create", vol]);
  const body = session(id, "sleep=60");
  try {
    expect((await put(id, { ...body, spec: { ...body.spec, volume: vol } })).status).toBe(200);
    const name = "source-export-0123456789ab.jsonl";
    const text = `${Array.from({ length: 5 }, (_, i) => JSON.stringify({ seq: i + 1, text: `row-${i}` })).join("\n")}\n`;
    const saved = await client.workspace(id, 1, name, new TextEncoder().encode(text));
    expect(saved).toEqual({ file: `/workspace/.aidenhq/exports/${name}`, bytes: Buffer.byteLength(text) });
    // The box's own tools read the file where it was written, whole.
    const got = sh("docker", ["exec", `aidenhq-sbx-${id}-g1`, "sh", "-c", `wc -l < /workspace/.aidenhq/exports/${name}; cat /workspace/.aidenhq/exports/${name}`]);
    const [count = "", ...lines] = got.split("\n");
    expect(count.trim()).toBe("5");
    expect(lines.join("\n").trim()).toBe(text.trim());
    // A refused export removes its file again; a name already gone counts as removed, another generation is refused.
    await client.workspaceRemove(id, 1, name);
    expect(sh("docker", ["exec", `aidenhq-sbx-${id}-g1`, "sh", "-c", `test ! -e /workspace/.aidenhq/exports/${name} && echo gone`]).trim()).toBe("gone");
    await client.workspaceRemove(id, 1, name);
    await expect(client.workspaceRemove(id, 2, name)).rejects.toThrow("not_running");
    // A symlinked export folder cannot redirect the bytes into another mount of the box: the write goes through a helper
    // that mounts only the workspace volume, and the path's canonical form must be the export path itself.
    const container = `aidenhq-sbx-${id}-g1`, escape = "/aidenhq-cache/export-escape";
    sh("docker", ["exec", container, "sh", "-c", `rm -rf /workspace/.aidenhq/exports ${escape} && mkdir -p /workspace/.aidenhq ${escape} && ln -s ${escape} /workspace/.aidenhq/exports`]);
    await expect(client.workspace(id, 1, "source-export-0123456789ad.jsonl", new TextEncoder().encode("{}\n"))).rejects.toThrow();
    expect((spawnSync("docker", ["exec", container, "sh", "-c", `ls -A ${escape}`], { encoding: "utf8" }).stdout ?? "").trim()).toBe("");
    sh("docker", ["exec", container, "rm", "-f", "/workspace/.aidenhq/exports"]);
    // A path outside the export folder, or another generation, is refused.
    await expect(client.workspace(id, 1, "../../etc/passwd", new TextEncoder().encode("x"))).rejects.toThrow();
    await expect(client.workspace(id, 2, "source-export-0123456789ac.jsonl", new TextEncoder().encode("{}\n"))).rejects.toThrow("not_running");
  } finally {
    spawnSync("docker", ["rm", "-f", `aidenhq-sbx-${id}-g1`]);
    spawnSync("docker", ["volume", "rm", "-f", vol]);
  }
}, 60_000);
