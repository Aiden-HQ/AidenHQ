// The apps service reaches the daemon through a socket proxy, never a bind of the socket file: a file bind pins the inode the
// container saw at start, so after dockerd replaces /var/run/docker.sock every call talks to a dead socket. compose.yaml
// mounts the proxy's own directory (ops/units/aidenhq-docker-proxy.socket), whose every connection is forwarded to the socket
// the daemon has now; the image links the CLI's default path into that mount.
import { linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import { parse } from "yaml";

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
});
