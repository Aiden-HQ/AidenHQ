// The apps service's Docker access survives the daemon replacing its socket: a file bind pins the inode the container saw at
// start, so after a daemon restart every docker call talks to a dead socket. compose.yaml mounts the socket's directory and
// the image's /var/run/docker.sock is a link into it (Dockerfile), so the CLI's default path follows a replacement.
import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";
import { parse } from "yaml";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const services = () => (parse(readFileSync(join(repo, "compose.yaml"), "utf8")).services ?? {}) as Record<string, { volumes?: string[] }>;

type Mount = { source: string; target: string; readOnly: boolean };
const mounts = (service: { volumes?: string[] }): Mount[] => (service.volumes ?? []).flatMap((v) => {
  const m = /^(.+?):(\/[^:]+)(?::([a-z,]+))?$/.exec(v);
  return m ? [{ source: m[1]!, target: m[2]!, readOnly: (m[3] ?? "").split(",").includes("ro") }] : [];
});

/** The host path a container path resolves to under a directory mount, and the mount it came from; undefined when none holds it. */
const hostPath = (ms: Mount[], path: string) => ms.flatMap((mount) => (path === mount.target ? [{ mount, host: mount.source }] : path.startsWith(`${mount.target}/`) ? [{ mount, host: join(mount.source, path.slice(mount.target.length + 1)) }] : []))[0];

const call = (path: string) => new Promise<string>((ok, no) => { const c = connect(path); let body = ""; c.on("data", (d) => (body += d)); c.on("end", () => ok(body)); c.on("error", no); });
const listen = (path: string, reply: string) => new Promise<Server>((ok) => { const s = createServer((c) => c.end(reply)); s.listen(path, () => ok(s)); });
const close = (s: Server) => new Promise<void>((ok) => s.close(() => ok()));

describe("the apps service's Docker socket", () => {
  it("is the only one, mounted by its directory and read-only", () => {
    const all = services();
    const holders = Object.entries(all).filter(([, s]) => mounts(s).some((m) => /docker(\/|\\.sock)/.test(m.source) || /docker/.test(m.target)));
    expect(holders.map(([name]) => name)).toEqual(["apps-mcp"]);
    const socket = mounts(all["apps-mcp"]!).find((m) => /docker/.test(m.target));
    expect(socket).toBeDefined();
    expect(socket!.source).not.toMatch(/docker\.sock$/); // the directory, never the single file
    expect(socket!.readOnly).toBe(true);
  });

  it("follows a socket the daemon replaces", async () => {
    const dockerfile = readFileSync(join(repo, "modules/apps-platform/apps-mcp/Dockerfile"), "utf8");
    const link = /ln -s (\S+) \/var\/run\/docker\.sock/.exec(dockerfile);
    expect(link?.[1]).toBeTruthy();
    const resolved = hostPath(mounts(services()["apps-mcp"]!), link![1]!);
    expect(resolved).toBeDefined();
    expect(link![1]).toBe(resolved!.host.replace(resolved!.mount.source, resolved!.mount.target));

    // The daemon's replacement: the listener at the mounted directory's socket is closed and unlinked, then a new one listens
    // at the same path. The image's link into that directory reaches the new listener; a file bind would hold the dead socket.
    const host = mkdtempSync(join(tmpdir(), "docker-host-")), image = mkdtempSync(join(tmpdir(), "docker-image-"));
    const socket = join(host, "docker.sock");
    symlinkSync(socket, join(image, "docker.sock")); // the image's /var/run/docker.sock -> the mount's docker.sock
    const first = await listen(socket, "first");
    expect(await call(join(image, "docker.sock"))).toBe("first");
    await close(first); // node unlinks the socket file on close; the daemon's replacement leaves a new inode
    const second = await listen(socket, "second");
    expect(await call(join(image, "docker.sock"))).toBe("second");
    await close(second);
  });
});
