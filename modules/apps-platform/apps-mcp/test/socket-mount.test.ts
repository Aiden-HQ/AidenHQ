// The apps service reaches the daemon through a socket proxy, never a bind of the socket file: a file bind pins the inode the
// container saw at start, so after dockerd replaces /var/run/docker.sock every call talks to a dead socket. compose.yaml
// mounts the proxy's own directory (ops/units/aidenhq-docker-proxy.socket), whose every connection is forwarded to the socket
// the daemon has now; the image links the CLI's default path into that mount.
import { execFile } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, existsSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import { parse } from "yaml";
import { SEND_SCRIPT } from "../src/api.js";
import { identityProbeArgs } from "../src/checks.js";
import { oneShotInput } from "../src/one-shot.js";
import { renderArgs, VIEW_SCRIPT } from "../src/view.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const services = () => (parse(readFileSync(join(repo, "compose.yaml"), "utf8")).services ?? {}) as Record<string, { volumes?: string[] }>;
const unit = (name: string) => readFileSync(join(repo, "ops/units", name), "utf8");

type Mount = { source: string; target: string; readOnly: boolean };
const mountList = (service: { volumes?: string[] }): Mount[] => (service.volumes ?? []).flatMap((v) => {
  const m = /^(.+?):(\/[^:]+)(?::([a-z,]+))?$/.exec(v);
  return m ? [{ source: m[1]!, target: m[2]!, readOnly: (m[3] ?? "").split(",").includes("ro") }] : [];
});
/** A mount that reaches the daemon: the socket file, the directory that holds it, or the proxy directory. */
const dockerAccess = (m: Mount) => m.source === "/var/run/docker.sock" || m.source === "/run/docker.sock" || /^(\/var)?\/run$/.test(m.source) || /\/docker-proxy$/.test(m.source);

const call = (path: string) => new Promise<string>((ok, no) => { const c = connect(path); let body = ""; c.on("data", (d) => (body += d)); c.on("end", () => ok(body)); c.on("error", no); });
const listen = (path: string, reply: string) => new Promise<Server>((ok) => { const s = createServer((c) => c.end(reply)); s.listen(path, () => ok(s)); });
const close = (s: Server) => new Promise<void>((ok) => s.close(() => ok()));
/** What systemd-socket-proxyd (ops/units/aidenhq-docker-proxy.service) does: one connection to the target, opened per client. */
const proxy = (path: string, target: string) => new Promise<Server>((ok) => {
  const s = createServer((c) => { const up = connect(target); up.on("error", () => c.destroy()); c.on("error", () => up.destroy()); c.pipe(up).pipe(c); });
  s.listen(path, () => ok(s));
});

/**
 * systemd-socket-proxyd pairs a client's socket with one to the daemon and shovels each direction through its own buffer;
 * when either side ends it tears the pair down. That is what loses a one-shot's answer: `docker run -i` sends its request
 * on stdin and half-closes to signal EOF, so the CLI's reply is dropped and stdout is empty. `proxy` above ends only the
 * one direction (a plain pipe), so a stdin client still works there; this forwarder reproduces the failing teardown.
 */
const teardownProxy = (path: string, target: string) => new Promise<Server>((ok) => {
  const s = createServer((c) => {
    const up = connect(target);
    const kill = () => { c.destroy(); up.destroy(); };
    c.on("data", (d) => up.write(d));
    up.on("data", (d) => c.write(d));
    for (const x of [c, up]) for (const ev of ["end", "close", "error"]) x.on(ev, kill);
  });
  s.listen(path, () => ok(s));
});
/** A one-shot docker client: writes the request and half-closes to signal EOF, then collects whatever stdout comes back. */
const oneShotClient = (path: string, body: string) => new Promise<string>((ok) => {
  const c = connect(path);
  let out = "";
  c.on("data", (d) => (out += d));
  c.on("close", () => ok(out));
  c.on("error", () => ok(out));
  c.end(body);
});

describe("the apps service's Docker access", () => {
  it("is the proxy's directory, read-only, and the only one", () => {
    const holders = Object.entries(services()).filter(([, s]) => mountList(s).some(dockerAccess));
    expect(holders.map(([name]) => name)).toEqual(["apps-mcp"]);
    const mounts = mountList(services()["apps-mcp"]!).filter(dockerAccess);
    expect(mounts).toHaveLength(1);
    // Never the daemon's socket file (a dead inode after a replacement) and never /var/run (the host's systemd and
    // tailscaled sockets as well): only the proxy's one-socket directory.
    expect(mounts[0]!.source).toMatch(/\/\.local\/state\/aidenhq\/docker-proxy$/);
    expect(mounts[0]!.readOnly).toBe(true);

    // The proxy listens where the container mounts, with the private modes that keep it to the instance user.
    const socket = unit("aidenhq-docker-proxy.socket");
    const listen = /^ListenStream=(\S+)$/m.exec(socket)?.[1] ?? "";
    expect(listen).toBe(`%h${mounts[0]!.source.replace(/^\$\{HOME\}|^\$HOME/, "")}/docker.sock`);
    expect(socket).toMatch(/^DirectoryMode=0700$/m);
    expect(socket).toMatch(/^SocketMode=0600$/m);
    // Every accepted connection is forwarded to the daemon's socket as it is then, so a replaced one is followed.
    expect(unit("aidenhq-docker-proxy.service")).toMatch(/^ExecStart=\/usr\/lib\/systemd\/systemd-socket-proxyd \/run\/docker\.sock$/m);

    // scripts/bootstrap.sh starts the proxy, so the documented plain `docker compose up` after it finds the socket listening
    // (apps-mcp runs `docker inspect` before it serves, and exits without it).
    const bootstrap = readFileSync(join(repo, "scripts/bootstrap.sh"), "utf8");
    expect(bootstrap).toMatch(/cp ops\/units\/aidenhq-docker-proxy\.socket ops\/units\/aidenhq-docker-proxy\.service/);
    expect(bootstrap).toMatch(/systemctl --user enable --now --quiet aidenhq-docker-proxy\.socket/);
  });

  it("follows a socket the daemon replaces, where a file bind holds the dead inode", async () => {
    const dockerfile = readFileSync(join(repo, "modules/apps-platform/apps-mcp/Dockerfile"), "utf8");
    const link = /ln -s (\S+) \/var\/run\/docker\.sock/.exec(dockerfile);
    expect(link?.[1]).toBeTruthy();
    expect(link![1]).toBe(`${mountList(services()["apps-mcp"]!).find(dockerAccess)!.target}/docker.sock`);

    // The daemon's socket is replaced (dockerd restarts: the listener closes and a new one listens at the same path). The
    // proxy reopens the target for each connection, so the image's link into the mounted directory reaches the new listener;
    // a single-file bind of the old socket keeps the dead inode and fails.
    const host = mkdtempSync(join(tmpdir(), "docker-host-")), state = mkdtempSync(join(tmpdir(), "docker-state-")), image = mkdtempSync(join(tmpdir(), "docker-image-"));
    const daemon = join(host, "docker.sock"), mount = join(state, "docker-proxy", "docker.sock"), fileBind = join(image, "pinned.sock");
    mkdirSync(dirname(mount), { recursive: true });
    symlinkSync(mount, join(image, "docker.sock")); // the image's /var/run/docker.sock -> the mounted directory's docker.sock
    const first = await listen(daemon, "first");
    linkSync(daemon, fileBind); // a single-file bind: the same inode, at the container's own path
    const forward = await proxy(mount, daemon);
    expect(await call(join(image, "docker.sock"))).toBe("first");
    expect(await call(fileBind)).toBe("first");
    await close(first);
    const second = await listen(daemon, "second");
    expect(await call(join(image, "docker.sock"))).toBe("second");
    await expect(call(fileBind)).rejects.toThrow();
    await close(forward);
    await close(second);
  });

  // A one-shot helper reads its request on stdin, half-closes to signal EOF, and prints its answer. Through the
  // forwarder the answer never comes back (empty stdout, `Unexpected end of JSON input` in the caller); the platform now
  // carries the request in a read-only file the helper reads instead, so the one-shot path doesn't depend on the attach
  // stream at all. The regression: the stdin shape loses its answer, and the file shape returns it through the real script.
  it("carries a one-shot's request in a read-only file, where stdin loses its answer through the forwarder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "one-shot-"));
    const daemonPath = join(dir, "daemon.sock"), proxyPath = join(dir, "docker-proxy.sock");
    // A helper that must see the whole request and its EOF before it answers: stdin's contract.
    // The forwarder has already torn the pair down by the time the helper answers, so its write fails: the client saw nothing.
    const daemon = createServer((c) => { let seen = ""; c.on("data", (d) => (seen += d)).on("end", () => { c.end(JSON.stringify({ ok: JSON.parse(seen).q === 1 })); }).on("error", () => {}); });
    await new Promise<void>((ok) => daemon.listen(daemonPath, ok));
    const forward = await teardownProxy(proxyPath, daemonPath);
    // The old path (request on stdin, `docker run -i`): the client half-closes, the forwarder tears both sockets down.
    expect(await oneShotClient(proxyPath, JSON.stringify({ q: 1 }))).toBe("");

    // The new path: the request is a read-only file the helper reads, so no hijacked attach carries it. Run the real
    // send helper (app_api's script) against a fake app and parse its answer.
    const app = createHttpServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ path: req.url })); });
    await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
    const port = (app.address() as { port: number }).port;
    try {
      const input = oneShotInput(dir, JSON.stringify({ url: `http://127.0.0.1:${port}/health`, method: "GET", headers: {} }), "send");
      const stat = statSync(input.path);
      expect(stat.mode & 0o777).toBe(0o444);
      expect(statSync(input.answer).mode & 0o777).toBe(0o666);
      expect(statSync(join(dir, ".platform", ".one-shot")).mode & 0o777).toBe(0o700);
      // Async: the fake app answers on this process's event loop, which a blocking spawn would hold. The helper writes its
      // answer to the mounted file (one-shot.cjs), never stdout.
      const out = await new Promise<string>((ok, no) => execFile("node", ["-e", SEND_SCRIPT, input.path], { encoding: "utf8", timeout: 10_000, env: { ...process.env, AIDENHQ_ONE_SHOT_ANSWER: input.answer } }, (err, stdout) => (err ? no(err) : ok(stdout))));
      expect(out).toBe("");
      expect(JSON.parse(readFileSync(input.answer, "utf8"))).toMatchObject({ status: 200, body: JSON.stringify({ path: "/health" }) });
      input.cleanup();
      expect(existsSync(input.path)).toBe(false);
      expect(existsSync(input.answer)).toBe(false);
    } finally {
      await new Promise<void>((ok) => app.close(() => ok()));
      await close(forward);
      await close(daemon);
    }

    // Every one-shot argv the platform builds passes the request file the same way (read-only, same path inside as out, its
    // path appended to argv), and never the answer on stdout or stdin: the answer file is its own writable bind.
    const id = "a".repeat(64);
    const answer: string[] = ["--mount", "type=bind,source=/repo/data/apps/.platform/.one-shot/x.answer,target=/repo/data/apps/.platform/.one-shot/x.answer"];
    const [answerMount] = answer.slice(1);
    for (const args of [renderArgs(`container:${id}`, "img", VIEW_SCRIPT, "/repo/data/apps/.platform/.one-shot/render-x.json", answer), identityProbeArgs("img", id, 65534, "/repo/data/apps/.platform/.one-shot/identity-x.json", answer)]) {
      expect(args).not.toContain("-i");
      const m = args[args.indexOf("--mount") + 1]!;
      expect(m).toMatch(/^type=bind,source=(\/\S+),target=\1,readonly$/);
      expect(args.at(-1)).toBe(m.slice(m.indexOf("source=") + 7, m.indexOf(",target")));
      expect(args).toContain(answerMount!);
    }
  });
});
