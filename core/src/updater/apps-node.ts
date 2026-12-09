// A legacy tailnet install served its agent-built apps on their own tailnet node, `https://<user>-apps.<tailnet>:<port>` (legacy's
// `apps-edge`). The core has no such node, but the owner's old links and bookmarks name it, so the node's identity is kept and does
// one thing: each old port answers with a redirect to the app's page on the board. The node is the host's own tailscale package in a
// second userspace daemon (its state is the carried one), serving each port to a loopback site of Caddy that redirects.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { APPS_MAX, appPortProblem, appsBackend, type AppPort } from "./compose.ts";
import type { Exec } from "./host.ts";
import { writeWhole } from "./host.ts";

/** What legacy's apps node served, and where its identity is kept. */
export type LegacyAppsNode = { name: string; ports: AppPort[]; state: string };

/** The apps node's FQDN from legacy's `APPS_URL_BASE` (`https://<name>.<tailnet>.ts.net`), and the ports of its serve config, each
 * proxied to the app's `edge-<app>` alias (modules/apps-platform/apps-mcp `edgeAlias`). Null when legacy had no node. */
export function legacyAppsNode(urlBase: string | undefined, serveJson: string | null, state: string): LegacyAppsNode | null {
  if (!urlBase || !URL.canParse(urlBase) || serveJson === null || !existsSync(state)) return null;
  const Serve = z.object({ Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() }).loose()).optional() }).loose()).optional() }).loose();
  let serve: z.infer<typeof Serve>;
  try {
    serve = Serve.parse(JSON.parse(serveJson));
  } catch {
    return null;
  }
  const ports: AppPort[] = [];
  for (const [hostPort, w] of Object.entries(serve.Web ?? {})) {
    const port = Number(hostPort.split(":").pop());
    const app = /^https?:\/\/edge-([a-z][a-z0-9-]*):\d+\/?$/.exec(w.Handlers?.["/"]?.Proxy ?? "")?.[1];
    // A pull request preview (`<app>-pr-<n>`) is gone with its pull request: its URL is not preserved.
    if (app && !/-pr-\d+$/.test(app) && appPortProblem({ port, app }) === null) ports.push({ port, app });
  }
  return ports.length ? { name: new URL(urlBase).hostname, ports: ports.sort((a, b) => a.port - b.port).slice(0, APPS_MAX), state } : null;
}

const APPS_NODE_DIR = "/var/lib/aidenhq/apps-node";
const UNIT = "aidenhq-apps-node.service";
const SOCKET = "/run/aidenhq-apps-node/tailscaled.sock";
export const appsNodeUnit = (dir: string) => `[Unit]
Description=AidenHQ legacy apps node: redirects the old tailnet app URLs to the board
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
ExecStart=/usr/sbin/tailscaled --tun=userspace-networking --port=0 --state=${dir}/tailscaled.state --socket=${SOCKET}
RuntimeDirectory=aidenhq-apps-node
Restart=on-failure

[Install]
WantedBy=multi-user.target
`;

/** The serve commands that make each old port answer from its loopback redirect site, over the node's own HTTPS name. */
export const appsServeArgs = (ports: AppPort[]): string[][] => ports.map((p, i) => ["tailscale", "--socket", SOCKET, "serve", "--bg", `--https=${p.port}`, `http://127.0.0.1:${appsBackend(i)}`]);

/** Keeps legacy's apps node alive: its state is copied once (never over a state that is already there), the node runs as a second
 * daemon, and every old port is served. Idempotent: a rerun converges. */
export async function startAppsNode(o: { run: Exec; node: LegacyAppsNode; dir?: string; unitDir?: string; copy(from: string, to: string): Promise<void>; sleep?(ms: number): Promise<void> }): Promise<void> {
  const dir = o.dir ?? APPS_NODE_DIR;
  const ok = async (argv: string[], what: string) => {
    const r = await o.run(argv, { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
    return r;
  };
  if (!existsSync(join(dir, "tailscaled.state"))) await o.copy(join(o.node.state, "tailscaled.state"), join(dir, "tailscaled.state"));
  writeWhole(join(o.unitDir ?? "/etc/systemd/system", UNIT), appsNodeUnit(dir));
  await ok(["systemctl", "daemon-reload"], "systemctl daemon-reload");
  await ok(["systemctl", "enable", "--now", UNIT], `starting ${UNIT}`);
  // `enable --now` returns before the daemon has opened its socket and loaded the identity: each serve is retried for a while.
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (const argv of appsServeArgs(o.node.ports)) {
    for (let tries = 1; ; tries++) {
      try {
        await ok(argv, `serving ${argv.at(-2)}`);
        break;
      } catch (e) {
        if (tries >= 30) throw e;
        await sleep(2000);
      }
    }
  }
}

export const readOptional = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);
