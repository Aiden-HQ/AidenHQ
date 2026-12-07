// A one-shot's answer must come back through the Docker socket proxy, not over the hijacked attach stream. The CLI's
// `docker run` attaches stdout and calls CloseWrite on that socket at once when it has no stdin (hijackedIOStreamer), and
// systemd-socket-proxyd tears the whole pair down on that half-close: an attached answer is simply gone. These tests run the
// real one-shot argv (the app_api, identity and render helpers included) against a fake daemon behind a proxyd-shaped
// forwarder; the stand-in Docker CLI behaves like the real one on the attach (the fixture's header says how).
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import { SEND_SCRIPT } from "../src/api.js";
import { IDENTITY_SCRIPT, identityProbeArgs } from "../src/checks.js";
import { oneShotAnswer, oneShotInput, oneShotName, oneShotRun } from "../src/one-shot.js";
import { createPlatform } from "../src/platform.js";
import { BROWSER_IMAGE, renderArgs } from "../src/view.js";

const CLI = fileURLToPath(new URL("./fixtures/docker-cli.mjs", import.meta.url));
const quiet = { warn: () => {}, info: () => {} };
const ID = "a".repeat(64);
const frame = (t: number, s: string) => { const b = Buffer.from(s); const h = Buffer.alloc(8); h[0] = t; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
const body = (req: import("node:http").IncomingMessage) => new Promise<string>((ok) => { let s = ""; req.on("data", (d) => (s += d)).on("end", () => ok(s)); });

interface Fake { id: string; name: string; cmd: string[]; env: string[]; done: Promise<void>; code?: number; out: string; err: string; closed: boolean }
/** A fake daemon: create/start/wait/logs/remove over ordinary HTTP, and the attach upgrade over a hijack. The container's
 * command runs locally (the helpers are node scripts), and its output is what `logs` serves. */
function fakeDaemon(path: string) {
  const cs = new Map<string, Fake>();
  const srv = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x"); const p = url.pathname.replace(/^\/v\d+\.\d+/, "");
    const sent = await body(req);
    if (p !== "/version" && p !== "/_ping" && req.method !== "DELETE" && p !== "/containers/create") seen.push(p);
    if (p === "/version" || p === "/_ping") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ApiVersion: "1.52", Version: "29.10.1", Os: "linux", Arch: "amd64", Experimental: false, MinAPIVersion: "1.24" })); }
    if (req.method === "POST" && p === "/containers/create") {
      const name = url.searchParams.get("name") || ID;
      const cfg = JSON.parse(sent) as { Cmd: string[]; Env: string[] };
      const c: Fake = { id: ID, name, cmd: cfg.Cmd, env: cfg.Env ?? [], done: Promise.resolve(), out: "", err: "", closed: false };
      cs.set(name, c); cs.set(ID, c);
      res.writeHead(201, { "content-type": "application/json" }); return res.end(JSON.stringify({ Id: ID, Warnings: [] }));
    }
    let m = /^\/containers\/([^/]+)\/start$/.exec(p);
    if (m && req.method === "POST") {
      const c = cs.get(decodeURIComponent(m[1]!)); if (!c) { res.writeHead(404); return res.end("{}"); }
      const [cmd, ...args] = c.cmd; const child = spawn(cmd!, args, { env: { ...process.env, ...Object.fromEntries(c.env.map((e) => { const i = e.indexOf("="); return [e.slice(0, i), e.slice(i + 1)]; })) }, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (d) => (c.out += d)); child.stderr.on("data", (d) => (c.err += d));
      c.done = new Promise<void>((ok) => child.on("close", (code) => { c.code = code ?? 0; ok(); }));
      res.writeHead(204); return res.end();
    }
    m = /^\/containers\/([^/]+)\/(wait|logs|json)$/.exec(p);
    if (m) {
      const k = cs.get(decodeURIComponent(m[1]!)); if (!k) { res.writeHead(404); return res.end("{}"); }
      await k.done;
      if (m[2] === "wait") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ StatusCode: k.code ?? 0, Error: null })); }
      if (m[2] === "logs") { res.writeHead(200, { "content-type": "application/vnd.docker.raw-stream" }); return res.end(Buffer.concat([frame(1, k.out), frame(2, k.err)])); }
      res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ Id: k.id, Name: `/${k.name}`, Config: { Tty: false }, State: { Running: k.code === undefined }, HostConfig: { LogConfig: { Type: "json-file" } } }));
    }
    m = /^\/containers\/([^/]+)$/.exec(p);
    if (m && req.method === "DELETE") { cs.delete(decodeURIComponent(m[1]!)); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end("{}");
  });
  srv.on("upgrade", (req: object, socket: Socket) => {
    const p = new URL((req as { url?: string }).url ?? "/", "http://x").pathname.replace(/^\/v\d+\.\d+/, "");
    const m = /^\/containers\/([^/]+)\/attach$/.exec(p); const c = m ? cs.get(decodeURIComponent(m[1]!)) : undefined;
    socket.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    if (!c) return socket.destroy();
    socket.on("error", () => {}).on("close", () => (c.closed = true));
    c.done.then(() => { if (!c.closed && !socket.destroyed) socket.end(Buffer.concat([frame(1, c.out), frame(2, c.err)])); });
  });
  return new Promise<HttpServer>((ok) => srv.listen(path, () => ok(srv)));
}

/** One-shot calls the fake daemon saw, so a test can assert none is the hijacked attach. */
const seen: string[] = [];

/** systemd-socket-proxyd's teardown: one connection to the target per client; when either side ends it tears the pair down. */
const teardownProxy = (path: string, target: string) => new Promise<Server>((ok) => {
  const s = createServer((c) => {
    const up = connect(target);
    const kill = () => { c.destroy(); up.destroy(); };
    c.on("data", (d) => up.write(d)); up.on("data", (d) => c.write(d));
    for (const x of [c, up]) for (const ev of ["end", "close", "error"] as const) x.on(ev, kill);
  });
  s.listen(path, () => ok(s));
});

/** The platform's own Docker client: the stand-in CLI, pointed at the forwarder. Rejects like platform.ts's exec does. */
const cliThrough = (socket: string) => (args: string[], o?: { timeout?: number }) => new Promise<string>((ok, no) => {
  const p = execFile(process.execPath, [CLI, ...args], { env: { ...process.env, DOCKER_HOST: `unix://${socket}` }, encoding: "utf8", timeout: o?.timeout, maxBuffer: 50e6 }, (err, stdout) => {
    if (err) return no(Object.assign(new Error(`docker ${args.slice(0, 3).join(" ")} failed: ${String(err.stderr || err.message).trim().slice(-600)}`), { stdout: String(stdout ?? ""), code: typeof err.code === "number" ? err.code : 1, killed: false }));
    ok(stdout);
  });
  p.stdin?.end();
});

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), "one-shot-"));
  const daemonPath = join(dir, "daemon.sock"), proxyPath = join(dir, "proxy.sock");
  const daemon = await fakeDaemon(daemonPath);
  const forward = await teardownProxy(proxyPath, daemonPath);
  return { dir, socket: proxyPath, docker: cliThrough(proxyPath), close: async () => { await new Promise<void>((ok) => forward.close(() => ok())); await new Promise<void>((ok) => daemon.close(() => ok())); } };
}

describe("a one-shot's answer through the Docker socket proxy", () => {
  it("app_api's send returns the app's complete answer, where the attached shape loses it", async () => {
    const { dir, socket, docker, close } = await rig();
    const app = createHttpServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ path: req.url })); });
    await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
    const registryPath = join(dir, "apps.modules.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: example-org/notes, owner: a, description: d, health: { url: http://web:8080/health, grace_sec: 0 } }\n");
    const p = createPlatform({ registryPath, appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "fakeimg", git: { appsData: dir, gitDir: dir }, exec: docker } as never, quiet);
    const port = (app.address() as { port: number }).port;
    try {
      // The attached shape against the same forwarder: stdout rides the attach, which the proxy drops, so the CLI prints nothing.
      const sent = await new Promise<string>((ok) => execFile(process.execPath, [CLI, "run", "--rm", "fakeimg", "node", "-e", SEND_SCRIPT], { env: { ...process.env, DOCKER_HOST: `unix://${socket}` }, encoding: "utf8" }, (_e, stdout) => ok(stdout)));
      expect(sent).toBe("");

      const r = await p.sendApi(p.find("notes"), { url: `http://127.0.0.1:${port}/queue`, method: "GET", headers: {} }, ID);
      expect(r).toMatchObject({ status: 200, body: JSON.stringify({ path: "/queue" }) });
      expect(r.headers["content-type"]).toEqual(["application/json"]);
    } finally {
      await new Promise<void>((ok) => app.close(() => ok()));
      await close();
    }
  });

  it("a renderer's real argv returns its complete answer through the forwarder", async () => {
    const { dir, docker, close } = await rig();
    const script = 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(JSON.stringify({ rendered: r.url, status: 200 }));';
    const withOneShot = `const VARS = {};\n${readFileSync(fileURLToPath(new URL("../src/scripts/one-shot.cjs", import.meta.url)), "utf8")}${script}`;
    const input = oneShotInput(dir, JSON.stringify({ url: "http://127.0.0.1:8080/" }), "render");
    try {
      const out = await oneShotRun(docker, renderArgs(`container:${ID}`, BROWSER_IMAGE, withOneShot, input.path, input.answerMount), oneShotName("render"), input.answer, { timeout: 20_000 });
      expect(JSON.parse(out)).toEqual({ rendered: "http://127.0.0.1:8080/", status: 200 });
    } finally {
      input.cleanup();
      await close();
    }
  });

  it("a helper that crashes is an error, never an empty success", async () => {
    const { dir, docker, close } = await rig();
    try {
      const answer = oneShotAnswer(dir, "probe");
      await expect(oneShotRun(docker, ["run", "--rm", "fakeimg", "node", "-e", 'process.stderr.write("boom"); process.exit(3)'], oneShotName("crash"), answer.answer, { timeout: 20_000 }))
        .rejects.toThrow(/one-shot helper exited 3 without writing an answer/);
      answer.cleanup();
    } finally {
      await close();
    }
  });

  it("the identity helper's real argv returns a complete parseable answer on the same shape", async () => {
    const { dir, docker, close } = await rig();
    // An empty proc root stands in for the container's pid namespace: the real helper runs with `--pid container:<id>`. With
    // the host's /proc, CI's other uids' processes arrive as `denied` (one of them is CI's own user-agent), so the answer
    // depends on the host, not on the answer file this test covers. The fixture keeps the answer exactly `{sockets:[],denied:[]}`.
    const proc = join(dir, "proc");
    mkdirSync(proc);
    const file = oneShotInput(dir, JSON.stringify({ ports: [], ips: [], probes: [], tls: false, proc }), "identity");
    try {
      const out = await oneShotRun(docker, identityProbeArgs("fakeimg", ID, process.getuid?.() ?? 1000, file.path, file.answerMount), oneShotName("identity"), file.answer, { timeout: 60_000 });
      expect(JSON.parse(out)).toEqual({ sockets: [], denied: [] });
    } finally {
      file.cleanup();
      await close();
    }
  });
});

it("leaves no killed run's files behind: a staged call prunes an orphan older than any run", async () => {
  const { dir, close } = await rig();
  try {
    mkdirSync(join(dir, ".platform", ".one-shot"), { recursive: true, mode: 0o700 });
    const old = join(dir, ".platform", ".one-shot", "orphan.answer");
    writeFileSync(old, "stale");
    utimesSync(old, new Date(Date.now() - 2 * 3_600_000), new Date(Date.now() - 2 * 3_600_000));
    oneShotInput(dir, "{}", "send").cleanup();
    expect(existsSync(old)).toBe(false);
  } finally {
    await close();
  }
});

it("a wait that fails with the helper still there is the platform's error, not an empty answer", async () => {
  const { dir, docker, close } = await rig();
  const answer = oneShotAnswer(dir, "probe");
  // `run` works, `wait` drops its connection, and `inspect` still finds the container: the helper may be running, so this
  // must throw rather than read "no answer" and blame the app.
  const flaky = (async (args: string[]) => {
    if (args[0] === "wait") throw new Error("docker wait failed: socket hang up");
    if (args[0] === "inspect") return "{}";
    return docker(args);
  }) as typeof docker;
  try {
    await expect(oneShotRun(flaky, ["run", "--rm", "fakeimg", "node", "-e", "setTimeout(() => {}, 60_000)"], oneShotName("slow"), answer.answer, { timeout: 20_000 }))
      .rejects.toThrow(/socket hang up/);
  } finally {
    answer.cleanup();
    await close();
  }
});

it("never touches Docker's hijacked attach: every one-shot call is an ordinary request", () => {
  // The attached `docker run` is the CLI's own choice of transport; what the platform issues must not need it. Every call the
  // runner made above went through the ordinary API — create, start, wait, logs, remove — and never an attach.
  expect(seen).toContain(`/containers/${ID}/start`);
  expect(seen.filter((p) => p.endsWith("/attach"))).toEqual([]);
  expect(IDENTITY_SCRIPT.length).toBeGreaterThan(1000);
});
