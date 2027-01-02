import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlServer } from "../../launcher/api.ts";
import { loadConfig } from "../../launcher/config.ts";
import { boxes, daemonGone, dockerArgs, EXTRA } from "../../launcher/docker.ts";
import { boxServer } from "../../launcher/forward.ts";
import { launchInputs, runArgs } from "../../launcher/kinds.ts";
import { containerName, KERNEL_ANSWER, LABEL, PutRun } from "../../launcher/protocol.ts";
import { type Box, type LaunchInputs, podName, type Runtime } from "../../launcher/runtime.ts";
import { planCompose } from "../../src/updater/index.ts";
import { manifest } from "../updater/world.ts";

// ── docker: the launcher's socket is a file bind: once Docker recreates its socket, only a restart of the launcher container reaches the
// new one, so the sweep exits on exactly that failure and the restart policy brings it back.
test("only Docker's own can't-connect answer reads as the daemon gone", () => {
  expect(daemonGone(new Error("docker ps failed: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"))).toBe(true);
  expect(daemonGone(new Error("docker ps failed: failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory"))).toBe(true);
  expect(daemonGone(new Error("docker inspect failed: Error: No such object: x"))).toBe(false);
  expect(daemonGone("network computer-net is missing")).toBe(false);
});

test("a host sleep moves the time limit of a check it caught running, not of one already over", async () => {
  const bin = mkdtempSync(join(tmpdir(), "docker-bin-"));
  const path = process.env.PATH, real = Date.now, t = real();
  const box = (id: string, State: object) => ({
    Id: id, Name: `/${id}`, RestartCount: 0, HostConfig: { Memory: 0 }, State: { ExitCode: 0, OOMKilled: false, StartedAt: new Date(t - 60_000).toISOString(), ...State },
    Config: { Labels: { [LABEL.sandbox]: id, [LABEL.gen]: "1", [LABEL.kind]: "check", [EXTRA.deadline]: String(t + 60_000) } },
  });
  const list = [box("caught", { Status: "running", FinishedAt: "0001-01-01T00:00:00Z" }), box("over", { Status: "exited", FinishedAt: new Date(t - 30_000).toISOString() })];
  writeFileSync(join(bin, "docker"), `#!/bin/sh\n[ "$1" = ps ] && { echo caught; echo over; exit; }\ncat <<'EOF'\n${JSON.stringify(list)}\nEOF\n`);
  chmodSync(join(bin, "docker"), 0o755);
  try {
    process.env.PATH = `${bin}:${path}`;
    const limits = async () => (await boxes()).map((b) => Math.round(((b.deadline ?? 0) - t) / 60_000));
    expect(await limits()).toEqual([1, 1]);
    // The wall clock jumps on the wake; the monotonic one stood still.
    Date.now = () => real() + 8 * 3_600_000;
    expect(await limits()).toEqual([481, 1]);
  } finally {
    Date.now = real;
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  }
});

// ── runtime: the launcher's control API on a runtime of the test's own: every start is seen as structured inputs, and the boxes it lists
// are the ones it started.
describe("the launcher control API", () => {
  let state = "";
  const started: LaunchInputs[] = [];
  const fake: Runtime = {
    runtimeClass: "runsc",
    async start(i) {
      started.push(i);
    },
    async list(sandbox) {
      return started
        .filter((i) => !sandbox || i.labels[LABEL.sandbox] === sandbox)
        .map((i): Box => ({ name: i.name, cid: i.name, id: i.labels[LABEL.sandbox] ?? "", gen: Number(i.labels[LABEL.gen]), kind: i.labels[LABEL.kind] ?? "", deadline: null, config: null, image: i.image, service: null, state: "running", exitCode: null, oom: false, memoryMb: i.resources.memoryMb, restarts: 0, startedAt: "2026-12-10T00:00:00Z", finishedAt: null }));
    },
    async remove() {},
    async stop() {},
    exec: () => Promise.reject(new Error("no exec here")),
    logs: async function* () {},
    stats: async () => ({}),
    resolveDigest: async (ref) => ref,
    ended: async function* () {},
    inspect: async () => undefined,
    imageId: async (ref) => ref,
    volumes: { exists: async () => false, inUse: async () => false, remove: async () => {}, run: async () => ({ exitCode: 0, output: "" }), running: async () => false },
    disk: async () => ({ free: 1, total: 2 }),
    images: async () => [],
  };
  let cfg: ReturnType<typeof loadConfig>;
  let server: ReturnType<typeof controlServer>;
  let base = "";
  beforeAll(async () => {
    state = mkdtempSync(join(tmpdir(), "launcher-rt-"));
    writeFileSync(join(state, "key"), "k");
    cfg = loadConfig({ LAUNCHER_STATE: state, LAUNCHER_KEY_FILE: join(state, "key"), KERNEL_URL: "http://127.0.0.1:1", LAUNCHER_LISTEN: "127.0.0.1:9", LAUNCHER_NETWORK: "aidenhq-boxes", LAUNCHER_NET_BRIDGE: "br-x", LAUNCHER_NET_SUBNET: "10.9.0.0/24", LAUNCHER_NET_GATEWAY: "10.9.0.1", SANDBOX_RUNTIME: "runsc", LAUNCHER_APP_POOL: "10.10.0.0/16" });
    server = controlServer(cfg, fake);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const at = server.address();
    base = `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}`;
  });
  afterAll(() => {
    server.closeClaude();
    server.close();
    rmSync(state, { recursive: true, force: true });
  });

  const iso = () => new Date(Date.now() + 3_600_000).toISOString();
  const session = (id: string, gen: number) =>
    PutRun.parse({
      gen,
      spec: {
        kind: "session", image: "img", token: `token-${id}`, limits: { memoryMb: 256, cpus: 1, pids: 256 }, deadlineAt: iso(), ownCache: true,
        sessionJson: { sandbox: id, mode: "agent", prompt: "p", handbook: "", fresh: true, web: true, repos: [], agent: "Aiden", harness: "codex", model: "m", effort: "high", models: ["m"], skills: [], deadlineAt: iso(), kernelUrl: "http://kernel.invalid" },
      },
    });
  const put = (id: string, body: unknown) => fetch(`${base}/runs/${id}`, { method: "PUT", headers: { authorization: "Bearer k", "content-type": "application/json" }, body: JSON.stringify(body) });

  test("a session launch is one start on the runtime, with the binds and labels its docker line carries", async () => {
    const run = session("rt1", 2);
    const r = await put("rt1", run);
    expect(r.status).toBe(200);
    const res = await fetch(`${base}/runs/rt1/result?gen=2`, { headers: { authorization: "Bearer k" } });
    expect(await res.json()).toMatchObject({ result: null, memoryMb: 256 });
    expect(started).toHaveLength(1);
    const got = started[0];
    expect(got?.name).toBe(containerName("rt1", 2));
    expect(got?.labels).toMatchObject({ [LABEL.sandbox]: "rt1", [LABEL.gen]: "2", [LABEL.kind]: "session" });
    expect(got?.binds.map((b) => b.target)).toEqual(["/etc/resolv.conf", "/aidenhq-out", "/aidenhq-in"]);
    // The token reaches the box in its run-scoped credential file, never in the inputs' plain environment.
    expect(JSON.stringify(got?.env)).not.toContain("token-rt1");
    expect(got?.envFile).toBeString();
    // The same inputs are today's docker line.
    const ctx = { state, runtime: "runsc", network: "aidenhq-boxes", boxUrl: cfg.boxUrl, user: got?.user ?? "", now: 0, ...(got?.envFile ? { envFile: got.envFile } : {}) };
    if (!got || run.spec.kind !== "session") throw new Error("no session");
    expect(dockerArgs(got)).toEqual(runArgs("rt1", 2, run.spec, ctx));
    expect(launchInputs("rt1", 2, run.spec, ctx)).toEqual(got);
    // Again at the same generation: the running box answers, nothing new starts.
    expect((await put("rt1", run)).status).toBe(200);
    expect(started).toHaveLength(1);
  });

  test("an untrusted app on a host without gVisor is refused with 400 before anything starts", async () => {
    const runc = controlServer(cfg, { ...fake, runtimeClass: "runc" });
    await new Promise<void>((resolve) => runc.listen(0, "127.0.0.1", resolve));
    try {
      const at = runc.address();
      const url = `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}/runs/app-untrusted`;
      const spec = { kind: "app", image: `sha256:${"a".repeat(64)}`, port: 8080, health: "/health", limits: { memoryMb: 256, cpus: 1, pids: 256 }, stateful: false, env: {}, secrets: {}, untrusted: true };
      const before = started.length;
      const r = await fetch(url, { method: "PUT", headers: { authorization: "Bearer k", "content-type": "application/json" }, body: JSON.stringify({ gen: 1, spec }) });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error: "refused" });
      expect(started).toHaveLength(before);
    } finally {
      runc.closeClaude();
      runc.close();
    }
  });

  test("a launch at a generation below the running one is refused before anything starts", async () => {
    const r = await put("rt1", session("rt1", 1));
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: "stale_gen" });
    expect(started).toHaveLength(1);
  });
});

test("a box's name as a pod is a DNS label: kept when it is one, hashed apart when it is not", () => {
  expect(podName("aidenhq-sbx-rt1-g2")).toBe("aidenhq-sbx-rt1-g2");
  const a = podName("aidenhq-sbx-app-dash-g3_db"), b = podName("aidenhq-sbx-app-dash-g3-db");
  expect(a).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
  expect(a).not.toBe(b);
  const long = podName(`aidenhq-sbx-${"x".repeat(80)}-g1`);
  expect(long.length).toBeLessThanOrEqual(63);
  expect(long).toBe(podName(`aidenhq-sbx-${"x".repeat(80)}-g1`));
});

// ── forward: the box-side forwarder against a kernel that dies mid-request: a read is sent again, a write never is (the box is told to).
const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
const listen = async (s: http.Server) => {
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};

test("box forwarding reaches the kernel's direct loopback port, not the board's Caddy proxy", async () => {
  const plan = planCompose(manifest(), { mode: "local", lan: false }, { launcher: true });
  const kernel = plan.services.kernel as unknown as { ports?: string[] };
  const launcher = plan.services.launcher as unknown as { environment?: Record<string, string> };
  const published = /^127\.0\.0\.1:(\d+):3000$/.exec(kernel.ports?.[0] ?? "");
  expect(published).not.toBeNull();
  expect(launcher.environment?.KERNEL_URL).toBe(`http://127.0.0.1:${published?.[1]}`);
  expect(launcher.environment?.KERNEL_URL).not.toBe("http://127.0.0.1:3121");

  const seen: { path: string; launcher: string | undefined }[] = [];
  const direct = http.createServer((req, res) => {
    seen.push({ path: req.url ?? "", launcher: typeof req.headers["x-aidenhq-launcher"] === "string" ? req.headers["x-aidenhq-launcher"] : undefined });
    res.writeHead(200, { [KERNEL_ANSWER]: "1" }).end("ok");
  });
  const port = await listen(direct);
  const box = await listen(boxServer({ kernelUrl: `http://127.0.0.1:${port}`, key: "launcher-key" }));
  const r = await fetch(`http://127.0.0.1:${box}/api/v1/models`, { headers: { authorization: "Bearer box-token" } });
  expect([r.status, await r.text()]).toEqual([200, "ok"]);
  expect(seen).toEqual([{ path: "/sandbox/api/v1/models", launcher: "launcher-key" }]);
});

test("a read cut before its answer is sent again; a cut write is not, and its box is told to retry", async () => {
  const seen: string[] = [];
  // The kernel drops each route's first request without answering (as a killed kernel does), then answers.
  const kernel = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (seen.filter((s) => s === `${req.method} ${req.url}`).length === 1) return void req.socket.destroy();
    res.end("ok");
  });
  const kernelPort = await listen(kernel);
  const box = await listen(boxServer({ kernelUrl: `http://127.0.0.1:${kernelPort}`, key: "k", retryMs: 20 }));
  const read = await fetch(`http://127.0.0.1:${box}/git/local/demo/bundle`);
  expect([read.status, await read.text()]).toEqual([200, "ok"]);
  const write = await fetch(`http://127.0.0.1:${box}/api/v1/responses`, { method: "POST", body: "{}" });
  expect([write.status, write.headers.get("retry-after")]).toEqual([503, "5"]);
  expect(seen).toEqual(["GET /sandbox/git/local/demo/bundle", "GET /sandbox/git/local/demo/bundle", "POST /sandbox/api/v1/responses"]);
});

test("the git token route passes as a write: sent once, with the bearer", async () => {
  const seen: { line: string; auth: string | undefined }[] = [];
  const kernel = http.createServer((req, res) => {
    seen.push({ line: `${req.method} ${req.url}`, auth: req.headers.authorization });
    res.end("{}");
  });
  const kernelPort = await listen(kernel);
  const box = await listen(boxServer({ kernelUrl: `http://127.0.0.1:${kernelPort}`, key: "k", retryMs: 20 }));
  const r = await fetch(`http://127.0.0.1:${box}/git-token`, { method: "POST", headers: { authorization: "Bearer t" }, body: '{"repo":"acme/app"}' });
  expect(r.status).toBe(200);
  expect(seen).toEqual([{ line: "POST /sandbox/git-token", auth: "Bearer t" }]);
  expect((await fetch(`http://127.0.0.1:${box}/git-token`)).status).toBe(404);
});

test("a box's browser at <app>.app-session.localhost reaches the kernel's relay read-only, with its cookies and nothing AidenHQ-named", async () => {
  const seen: { method: string; url: string; headers: http.IncomingHttpHeaders }[] = [];
  const kernel = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "theme=dark" }).end("<h1>app</h1>");
  });
  const kernelPort = await listen(kernel);
  const box = await listen(boxServer({ kernelUrl: `http://127.0.0.1:${kernelPort}`, key: "launcher-key" }));
  // fetch can't set Host: a raw request names the app's host as Chrome would.
  const ask = (method: string, host: string, path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((ok, no) => {
      const r = http.request({ host: "127.0.0.1", port: box, method, path, headers: { host, ...headers } }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => ok({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      r.on("error", no);
      r.end(method === "POST" ? "{}" : undefined);
    });
  const r = await ask("GET", `roadmap.app-session.localhost:${box}`, "/plans?week=2", { cookie: "aidenhq-app-session=t; theme=light", authorization: "Bearer box-token", "x-aidenhq-launcher": "forged", "x-aidenhq-identity": "forged", accept: "text/html" });
  expect([r.status, r.body, r.headers["set-cookie"]]).toEqual([200, "<h1>app</h1>", ["theme=dark"]]);
  expect(seen[0]?.method).toBe("GET");
  expect(seen[0]?.url).toBe("/sandbox/app-session/roadmap/plans?week=2");
  // The launcher's own key, the browser's cookies and headers; never the box's bearer or a header the box named AidenHQ.
  expect(seen[0]?.headers).toMatchObject({ "x-aidenhq-launcher": "launcher-key", cookie: "aidenhq-app-session=t; theme=light", accept: "text/html" });
  expect(seen[0]?.headers.authorization).toBeUndefined();
  expect(seen[0]?.headers["x-aidenhq-identity"]).toBeUndefined();
  expect((await ask("HEAD", "roadmap.app-session.localhost", "/")).status).toBe(200);
  // A write never leaves the box listener; a host that isn't an app's is the ordinary routes' (none here).
  expect((await ask("POST", "roadmap.app-session.localhost", "/x")).status).toBe(405);
  expect((await ask("GET", "Roadmap.evil.localhost", "/")).status).toBe(404);
  expect(seen).toHaveLength(2);
});

test("while a proxy answers for a restarting kernel, a read is held until the kernel answers; a write is told to retry and never resent", async () => {
  const seen: string[] = [];
  let down = 3;
  // A proxy in front of the kernel: its own 502 (no kernel header) while the kernel is down, then the kernel's answers.
  const proxy = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url === "/sandbox/git-token") return void res.writeHead(502, { [KERNEL_ANSWER]: "1" }).end("the kernel's own 502");
    if (down-- > 0) return void res.writeHead(502).end();
    res.writeHead(200, { [KERNEL_ANSWER]: "1" }).end("ok");
  });
  const port = await listen(proxy);
  const box = await listen(boxServer({ kernelUrl: `http://127.0.0.1:${port}`, key: "k", retryMs: 10 }));
  const read = await fetch(`http://127.0.0.1:${box}/input`);
  expect([read.status, await read.text()]).toEqual([200, "ok"]);
  expect(seen.filter((s) => s === "GET /sandbox/input")).toHaveLength(4);
  down = 1;
  const write = await fetch(`http://127.0.0.1:${box}/api/v1/responses`, { method: "POST", body: "{}" });
  expect(write.status).toBe(503);
  expect(write.headers.get("retry-after")).toBe("5");
  expect(await write.json()).toMatchObject({ error: { type: "kernel_unreachable" } });
  expect(seen.filter((s) => s === "POST /sandbox/api/v1/responses")).toHaveLength(1);
  // The kernel's own 502 is its answer: passed on as it is.
  const own = await fetch(`http://127.0.0.1:${box}/git-token`, { method: "POST", body: "{}" });
  expect([own.status, await own.text()]).toEqual([502, "the kernel's own 502"]);
  expect(seen.filter((s) => s === "POST /sandbox/git-token")).toHaveLength(1);
});
