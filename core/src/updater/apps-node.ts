// A legacy tailnet install served its agent-built apps on a tailnet node of their own, `https://<node>.<tailnet>.ts.net:<port>` (legacy's
// `apps-edge`). The core opens each app at its door instead, but old links and bookmarks name the node, so its identity is kept and does
// one thing: each old port answers with a redirect to the app's door (caddy.ts, a site per port on the host's tailnet address). The node
// is the host's own tailscale package as a second userspace daemon over the carried state (docs/operations/migrate-host.md, "Moving onto
// the core: addresses"). A userspace daemon hands a connection to any port it does not serve to 127.0.0.1, so the unit may not reach
// loopback at all: legacy's container had an empty loopback of its own, and the host's holds the board, the gate and Postgres.
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { APPS_NODE_MAX, appSitePort, type AppPort } from "./compose.ts";
import { appPortProblem } from "./caddy.ts";
import { writeWhole, type Exec } from "./host.ts";

/** What legacy's apps node served: its name, the old app URLs' ports, and its state folder. */
export type LegacyAppsNode = { name: string; ports: AppPort[]; state: string };

const Serve = z.object({ Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() }).loose()).optional() }).loose()).optional() }).loose();

/**
 * Legacy's apps node from its `APPS_URL_BASE` (`https://<node>.<tailnet>.ts.net`) and the serve config apps-mcp wrote for it
 * (`<data>/apps-edge/serve/serve.json`: each `${TS_CERT_DOMAIN}:<port>` proxied to the app's `edge-<app>` alias). Null when legacy had no
 * node, or it served nothing that is still an app. A pull request preview (`<app>-pr-<n>`) went with its pull request: not kept.
 */
export function legacyAppsNode(urlBase: string | undefined, serveJson: string | null, state: string): LegacyAppsNode | null {
  if (!urlBase || !URL.canParse(urlBase) || serveJson === null || !existsSync(join(state, "tailscaled.state"))) return null;
  const parsed = Serve.safeParse((() => {
    try {
      return JSON.parse(serveJson);
    } catch {
      return null;
    }
  })());
  if (!parsed.success) return null;
  const ports: AppPort[] = [];
  for (const [hostPort, w] of Object.entries(parsed.data.Web ?? {})) {
    const port = Number(hostPort.split(":").pop());
    const app = /^https?:\/\/edge-([a-z][a-z0-9-]*):\d+\/?$/.exec(w.Handlers?.["/"]?.Proxy ?? "")?.[1];
    if (app && !/-pr-\d+$/.test(app) && appPortProblem({ port, app }) === null) ports.push({ port, app });
  }
  return ports.length ? { name: new URL(urlBase).hostname, ports: ports.sort((a, b) => a.port - b.port).slice(0, APPS_NODE_MAX), state } : null;
}

export const APPS_NODE_UNIT = "aidenhq-apps-node.service";
const SOCKET = "/run/aidenhq-apps-node/tailscaled.sock";

export const appsNodeUnit = (dir: string) => `[Unit]
Description=AidenHQ: a migrated install's old tailnet apps node, redirecting each old app URL to the app's door
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
ExecStart=/usr/sbin/tailscaled --tun=userspace-networking --port=0 --statedir=${dir} --state=${dir}/tailscaled.state --socket=${SOCKET}
RuntimeDirectory=aidenhq-apps-node
Restart=on-failure
IPAddressDeny=localhost
# The resolver stub is on loopback: the daemon reads the upstream servers instead.
BindReadOnlyPaths=-/run/systemd/resolve/resolv.conf:/etc/resolv.conf
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
`;

/** The node's whole serve config: each old port over HTTPS on the node's own name, to its redirect site on the host's tailnet address
 * `ip`. It replaces the carried one (which still names legacy's app containers, previews included). Set raw, as legacy's container set
 * it: the CLI's per-port form refuses a non-loopback target before tailscale 1.92. */
export function appsServeConfig(node: Pick<LegacyAppsNode, "name" | "ports">, ip: string): string {
  const port = (p: AppPort) => String(p.port);
  return JSON.stringify({
    TCP: Object.fromEntries(node.ports.map((p) => [port(p), { HTTPS: true }])),
    Web: Object.fromEntries(node.ports.map((p, i) => [`${node.name}:${port(p)}`, { Handlers: { "/": { Proxy: `http://${ip}:${appSitePort(p, i)}` } } }])),
  });
}

/** The board's loopback site: an address every install answers on, so the filter's own effect can be told from a listener that is down. */
const LOOPBACK_PROBE_PORT = 3121;

/**
 * Proves the host enforces the unit's `IPAddressDeny=localhost` before the node starts: a connect from a unit with the filter must fail
 * while the same connect from the updater succeeds. A systemd that ignores the filter, or a loopback that does not answer, leaves the
 * node off rather than expose the host's loopback (the admin listener, Postgres) to the tailnet ([R:safety.inbound]). Null when enforced.
 */
export async function loopbackProblem(run: Exec): Promise<string | null> {
  // The subshell contains an `exec` that fails, so the shell itself carries on to print the result.
  const probe = `(exec 3<>/dev/tcp/127.0.0.1/${LOOPBACK_PROBE_PORT}) 2>/dev/null && echo connected || echo blocked`;
  const up = await run(["/bin/bash", "-c", probe], { timeoutMs: 10_000 });
  if (up.out.trim() !== "connected") return `a loopback listener on 127.0.0.1:${LOOPBACK_PROBE_PORT} did not answer, so the filter cannot be proven`;
  const denied = await run(["systemd-run", "--quiet", "--wait", "--pipe", "--collect", "-p", "IPAddressDeny=localhost", "/bin/bash", "-c", probe], { timeoutMs: 20_000 });
  const out = denied.out.trim();
  if (out === "blocked") return null;
  if (out === "connected") return `the host ignored IPAddressDeny=localhost: a unit that set it still reached 127.0.0.1:${LOOPBACK_PROBE_PORT}`;
  return `the filter could not be exercised (systemd-run: ${(denied.err || denied.out).trim().slice(0, 200) || `exit ${denied.code}`})`;
}

/**
 * Runs legacy's apps node as the redirecting node: its state copied once (never over one already there), the unit enabled and started,
 * and its serve config set. Idempotent: a rerun converges. `enable --now` returns before the daemon has its socket and identity, so the
 * serve config is retried for up to two minutes.
 */
export async function startAppsNode(o: { run: Exec; node: LegacyAppsNode; ip: string; dir: string; unitDir?: string; sleep?: (ms: number) => Promise<void> }): Promise<void> {
  const unisolated = await loopbackProblem(o.run);
  if (unisolated) throw new Error(`not starting ${APPS_NODE_UNIT}: ${unisolated}`);
  const ok = async (argv: string[], what: string) => {
    const r = await o.run(argv, { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.err || r.out).trim().slice(0, 300)}`);
  };
  if (!existsSync(join(o.dir, "tailscaled.state"))) cpSync(o.node.state, o.dir, { recursive: true });
  writeWhole(join(o.unitDir ?? "/etc/systemd/system", APPS_NODE_UNIT), appsNodeUnit(o.dir));
  await ok(["systemctl", "daemon-reload"], "reloading systemd");
  await ok(["systemctl", "enable", "--now", APPS_NODE_UNIT], `starting ${APPS_NODE_UNIT}`);
  const config = join(o.dir, "serve.json");
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // One budget for the whole wait: the apps node is optional, and the board's switch waits on it.
  const end = Date.now() + 120_000;
  for (;;) {
    // The routes go on the name the daemon has now (a node renamed since legacy wrote APPS_URL_BASE keeps its URLs).
    const status = await o.run(["tailscale", "--socket", SOCKET, "status", "--json"], { timeoutMs: 15_000 });
    const name = status.code === 0 ? selfName(status.out) : null;
    const tail = (r: { code: number; out: string; err: string }) => `exit ${r.code}: ${(r.err || r.out).trim().slice(0, 300)}`;
    let why = status.code === 0 ? "the node has no name yet (is it still signed in to the tailnet?)" : `its status: ${tail(status)}`;
    if (name) {
      writeWhole(config, appsServeConfig({ ...o.node, name }, o.ip), 0o600);
      const r = await o.run(["tailscale", "--socket", SOCKET, "serve", "set-raw"], { stdinFile: config, timeoutMs: 15_000 });
      if (r.code === 0) return;
      why = tail(r);
    }
    if (Date.now() >= end) throw new Error(`setting the apps node's serve config failed: ${why}`);
    await sleep(2_000);
  }
}

/** The node's own DNS name from `tailscale status --json` (`Self.DNSName`, its trailing dot dropped), or null before it has one. */
function selfName(json: string): string | null {
  try {
    const name = z.object({ Self: z.object({ DNSName: z.string() }).loose() }).loose().parse(JSON.parse(json)).Self.DNSName.replace(/\.$/, "");
    return name || null;
  } catch {
    return null;
  }
}

export const readOptional = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);
