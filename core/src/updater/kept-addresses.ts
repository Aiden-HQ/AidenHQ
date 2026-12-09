// A legacy install keeps the addresses it had when the bridge moves it onto the core (docs/operations/migrate-host.md, "Moving onto
// the core: addresses"). Its board's https origin is what vendors' redirect lists, Web Push subscriptions, an installed phone app and
// MCP clients name, so it stays the board's origin; its other addresses (Paperclip's 443, the admin listener's 8446) redirect to the
// board. Recorded once at the cutover in `<updater dir>/kept.json`; every later resolve of the same mode on the same host gets them
// back, so a settings push, an installer rerun or a switch away and back never moves the board. A new install has no record.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DOOR_PORT, keptPorts, type AppPort, type Exposure } from "./compose.ts";
import type { LegacyAppsNode } from "./apps-node.ts";
import { checked, portProblem, tunnelHosts } from "./caddy.ts";
import type { Switch } from "./exposure.ts";
import { writeWhole } from "./host.ts";

/** `host` is the tailnet name, the public IPv4 or (cloudflare) the domain. `board` and `admin` are a cloudflare install's own hostnames
 * where they are not `board.<domain>` and `signin.<domain>`. */
export const Kept = z.object({ mode: z.enum(["tailscale", "public", "cloudflare"]), host: z.string(), port: z.number().int().optional(), redirect: z.array(z.number().int()), board: z.string().optional(), admin: z.string().optional(), apps: z.array(z.object({ port: z.number().int(), app: z.string() })).optional() });
export type Kept = z.infer<typeof Kept>;

export function keptStore(dir: string) {
  const file = join(dir, "kept.json");
  return {
    read(): Kept | null {
      return existsSync(file) ? Kept.parse(JSON.parse(readFileSync(file, "utf8"))) : null;
    },
    write(k: Kept) {
      writeWhole(file, `${JSON.stringify(k, null, 2)}\n`, 0o600);
    },
  };
}

/** `e` with the kept addresses when they are this mode's on this host (the tailnet name, or the public IPv4); otherwise `e`. */
export function withKept(e: Exposure, k: Kept | null): Exposure {
  if (!k || k.mode !== e.mode) return e;
  if (e.mode === "cloudflare") return k.host === e.domain ? { ...e, ...(k.board ? { board: k.board } : {}), ...(k.admin ? { admin: k.admin } : {}) } : e;
  const redirect = k.redirect.length ? { redirect: k.redirect } : {};
  if (e.mode === "tailscale" && k.host === e.name) return { ...e, ...(k.port && k.port !== 443 ? { port: k.port } : {}), ...redirect, ...(k.apps?.length ? { apps: k.apps } : {}) };
  if (e.mode === "public" && k.host === e.ip) return { ...e, ...redirect };
  return e;
}

/** One `tailscale serve` rule on this host: its port, how it listens (https, plain http, or a TCP forward), the path it is mounted
 * at, and the upstream it proxies (null for a TCP forward or a text handler). */
export type Served = { port: number; listen: "https" | "http" | "tcp"; path: string; proxy: string | null };

/** The rules in `tailscale serve status --json`; empty for anything unreadable (no tailscale, nothing served). */
export function servedRules(json: string): Served[] {
  const S = z.object({ TCP: z.record(z.string(), z.object({ HTTP: z.boolean().optional() }).loose()).optional(), Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() }).loose()).optional() }).loose()).optional() }).loose();
  let s: z.infer<typeof S>;
  try {
    s = S.parse(JSON.parse(json || "{}"));
  } catch {
    return [];
  }
  const out: Served[] = [];
  for (const [hostPort, w] of Object.entries(s.Web ?? {})) {
    const port = Number(hostPort.split(":").pop());
    const listen = s.TCP?.[String(port)]?.HTTP ? "http" : "https";
    for (const [path, h] of Object.entries(w.Handlers ?? {})) out.push({ port, listen, path, proxy: h.Proxy?.replace(/\/$/, "") ?? null });
  }
  // A Web entry's port is also listed under TCP (as HTTPS or HTTP); only a bare forward is a TCP rule of its own.
  const web = new Set(out.map((r) => r.port));
  for (const p of Object.keys(s.TCP ?? {}).map(Number)) if (!web.has(p)) out.push({ port: p, listen: "tcp", path: "/", proxy: null });
  return out.filter((r) => Number.isInteger(r.port));
}

/** The `tailscale serve` arguments that turn one rule off: its own listener and, below `/`, its own mount path. */
export const serveOff = (r: Served): string[] => ["serve", `--${r.listen}=${r.port}`, ...(r.listen !== "tcp" && r.path !== "/" ? [`--set-path=${r.path}`] : []), "off"];

// What legacy served from loopback that the core no longer runs: Paperclip, the kernel's admin listener and the old board.
const RETIRED = /^https?:\/\/(127\.0\.0\.1|localhost):(3100|3120|3121)\/?$/;
const usable = (p: number) => portProblem(p) === null;

/** What legacy's `.env` and `tailscale serve` say about its addresses: `board` is `BOARD_LAN_URL`, `admin` `AIDENHQ_ADMIN_URL`. */
export type LegacyAddresses = { board?: string | undefined; admin?: string | undefined; served: Served[]; /** The tailnet apps node: its old app URLs redirect to each app's page on the board. */ apps?: AppPort[] | undefined };

/** The https port `url` names on `host`, or null when it is not an https address of this host. */
function portOn(url: string | undefined, host: string): number | null {
  if (!url || !URL.canParse(url)) return null;
  const u = new URL(url);
  return u.protocol === "https:" && u.hostname.toLowerCase() === host.toLowerCase() ? Number(u.port || 443) : null;
}

/**
 * The addresses a legacy install keeps on `host` in `mode`, or null when it has nothing beyond the core's own 443. The board's port is
 * `BOARD_LAN_URL`'s (the origin legacy built its sign-in callbacks and links from), else the port `tailscale serve` sent to the old
 * board, else 443; a public board was always on 443. Every other address of legacy's on this host redirects: the admin listener's, and
 * each `tailscale serve` port that proxied a service the core retired.
 */
export function carriedAddresses(mode: "tailscale" | "public", host: string, a: LegacyAddresses): Kept | null {
  const served = mode === "tailscale" ? a.served : [];
  const boardServed = served.filter((r) => r.proxy !== null && /:3121\/?$/.test(r.proxy)).map((r) => r.port).filter(usable).sort((x, y) => x - y)[0];
  const fromEnv = portOn(a.board, host);
  const port = mode === "public" ? 443 : (fromEnv !== null && usable(fromEnv) ? fromEnv : (boardServed ?? 443));
  const others = [portOn(a.admin, host), ...served.filter((r) => r.proxy !== null && RETIRED.test(r.proxy)).map((r) => r.port)];
  // 443 redirects by itself when the board kept another port (compose.ts redirectPorts); a public 443 is the board.
  const redirect = [...new Set(others.filter((p): p is number => p !== null && p !== port && p !== 443 && usable(p)))].sort((x, y) => x - y);
  const apps = mode === "tailscale" ? (a.apps ?? []) : [];
  if (port === 443 && redirect.length === 0 && apps.length === 0) return null;
  return { mode, host, ...(port !== 443 ? { port } : {}), redirect, ...(apps.length ? { apps } : {}) };
}

/** What legacy's tunnel routed (its compiled `config/cloudflared.yml`): the zone, the board's and the sign-in listener's hostnames, and
 * every hostname that went to the apps gate (the apps', My apps', the module door's, a shared app's previews'). */
export type LegacyTunnel = { tunnel?: string | undefined; domain: string; board: string; admin?: string | undefined; hosts: string[] };

const tunnelId = (credentials: string): string | undefined => {
  try {
    return z.object({ TunnelID: z.string() }).parse(JSON.parse(credentials)).TunnelID;
  } catch {
    return undefined;
  }
};
const Ingress = z.object({ tunnel: z.string().optional(), ingress: z.array(z.object({ hostname: z.string().optional(), service: z.string() }).loose()) }).loose();
const BOARD_SERVICE = "http://127.0.0.1:3121";
const ADMIN_SERVICE = "http://127.0.0.1:3120";

/** The tunnel's routes from legacy's compiled cloudflared config. The zone is `base`, the doors' base of legacy's gate config (its
 * `domain`), whose `*.<domain>` rule must be there; an install without a domain has none, which the core's cloudflare mode needs, so
 * it fails here and the owner reruns the installer. */
export function legacyTunnel(yaml: string, base: string | undefined): LegacyTunnel {
  const parsed = Ingress.parse(Bun.YAML.parse(yaml));
  const rules = parsed.ingress.flatMap((r) => (r.hostname ? [{ host: r.hostname, service: r.service }] : []));
  const wild = base && rules.some((r) => r.host === `*.${base}`) ? base : undefined;
  if (!wild) throw new Error("legacy's tunnel has no domain: run the installer with --exposure cloudflare --domain <domain>");
  const board = rules.find((r) => r.service === BOARD_SERVICE)?.host;
  if (!board) throw new Error("legacy's tunnel routes no board hostname");
  const admin = rules.find((r) => r.service === ADMIN_SERVICE)?.host;
  return { ...(parsed.tunnel ? { tunnel: parsed.tunnel } : {}), domain: wild, board, ...(admin ? { admin } : {}), hosts: rules.filter((r) => r.service.startsWith("unix:") && r.host !== `*.${wild}`).map((r) => r.host) };
}

/** The vault name `tunnelOf` (exposure.ts) reads the tunnel's credentials by. */
export const TUNNEL_CREDENTIALS = "cloudflared_credentials.json";

type CarryDeps = {
  /** Legacy's exposure mode (`config/exposure`), or null. */
  mode: string | null;
  /** The new core's exposure now: the carry runs only while it is still the cutover's local. */
  current: Exposure;
  addresses(): Promise<LegacyAddresses>;
  /** The Exposure for a mode on this host (wire.ts resolve, which applies a kept record itself). */
  resolve(mode: string, domain?: string): Promise<Exposure>;
  /** Legacy's tunnel: its compiled config, and (read only when the core's vault has none) its credentials. */
  tunnel(): Promise<{ yaml: string; base: string | undefined; credentials(): Promise<string> }>;
  /** The core's vault: the tunnel's credentials go in once, in place. */
  vault: { get(name: string): string | undefined; put(name: string, value: string): void };
  kept: { read(): Kept | null; write(k: Kept): void };
  /** Turns off legacy's `tailscale serve` rules that `pick` names, and only those. */
  retire(pick: (r: Served) => boolean): Promise<void>;
  switch(previous: Exposure, next: Exposure): Promise<Switch>;
  /** Legacy's apps node (its old app URLs and identity), and keeping it alive as the redirecting node. */
  appsNode(): Promise<LegacyAppsNode | null>;
  startNode(node: LegacyAppsNode): Promise<void>;
};

/**
 * Legacy's tailscale or public exposure carried onto the core with the addresses it had. The record is written before any serve rule
 * is touched, so a resume (whose `tailscale serve` is already cleared) keeps exactly what the first run read. Only the rules on ports
 * the core's Caddy now binds are turned off; a rule on any other port (an owner's own, or Grafana's, which the monitoring site adopts)
 * stays. Throws when the route does not verify (the board is then on local and the caller tells the owner); answers the route's
 * notes (an old address that does not redirect), which the caller tells too.
 */
export async function carryExposure(d: CarryDeps): Promise<string[]> {
  const mode = d.mode;
  // The guard comes first: a resume after the switch must not touch the new core's routes.
  if ((mode !== "tailscale" && mode !== "public" && mode !== "cloudflare") || d.current.mode !== "local") return [];
  if (mode === "cloudflare") return carryTunnel(d);
  const fresh = await d.resolve(mode);
  const host = fresh.mode === "tailscale" ? fresh.name : fresh.mode === "public" ? fresh.ip : "";
  let k = d.kept.read();
  if (!k || k.mode !== mode || k.host !== host) {
    k = carriedAddresses(mode, host, await d.addresses());
    if (k) d.kept.write(k);
  }
  const next = checked(withKept(fresh, k));
  // The apps node's identity answers the old app URLs. Its failure is told, never a reason to leave the board on local.
  const notes: string[] = [];
  const node = k?.apps?.length && mode === "tailscale" ? await d.appsNode().catch(() => null) : null;
  if (node) await d.startNode(node).catch((e: unknown) => void notes.push(`the old app URLs on ${node.name} do not redirect yet (${e instanceof Error ? e.message : String(e)})`));
  // Caddy binds 443 and the kept ports; the module door's 8447 only while a door exists, so a rule there goes only if it was legacy's
  // own door (scripts/host-serve.ts: https, mounted at /, to the gate on loopback), never another.
  const taken = new Set([443, ...keptPorts(next)]);
  const legacyDoor = (r: Served) => r.port === DOOR_PORT && r.listen === "https" && r.path === "/" && r.proxy === "http://127.0.0.1:3130";
  if (mode === "tailscale") await d.retire((r) => taken.has(r.port) || legacyDoor(r));
  const r = await d.switch(d.current, next);
  if (!r.ok) throw new Error(`the board's ${mode} route did not verify (${r.hop}); it stays on local: run the installer with --exposure ${mode}`);
  return [...notes, ...r.notes];
}

/**
 * Legacy's cloudflare exposure carried onto the core: the same tunnel (its credentials, in the vault once), the same zone, the board at
 * its own hostname and the sign-in hostname redirecting to it where they are not the core's `board.<domain>` and `signin.<domain>`, and
 * the apps' hostnames routed until the kernel's first settings push names them. Legacy's cloudflared is stopped by then, so the tunnel
 * has one connector.
 */
async function carryTunnel(d: CarryDeps): Promise<string[]> {
  const legacy = await d.tunnel();
  const t = legacyTunnel(legacy.yaml, legacy.base);
  const held = d.vault.get(TUNNEL_CREDENTIALS);
  if (held === undefined) d.vault.put(TUNNEL_CREDENTIALS, await legacy.credentials());
  else if (t.tunnel && tunnelId(held) !== t.tunnel) throw new Error(`the core's vault holds credentials for another tunnel (${tunnelId(held) ?? "unreadable"}) than legacy's (${t.tunnel}): keep one, and run the installer with --exposure cloudflare --domain ${t.domain}`);
  const board = t.board !== `board.${t.domain}` ? t.board : undefined;
  const admin = t.admin !== undefined && t.admin !== `signin.${t.domain}` ? t.admin : undefined;
  // The core keeps board.<domain> and signin.<domain> for the board and sign-in; an app legacy served there would be taken over.
  for (const [own, name] of [[board, `board.${t.domain}`], [admin, `signin.${t.domain}`]] as const) if (own && t.hosts.includes(name)) throw new Error(`legacy serves an app at ${name}, which the core keeps for its own ${name.startsWith("board") ? "board" : "sign-in"}: move that app to another hostname, then run the installer with --exposure cloudflare --domain ${t.domain}`);
  const have = d.kept.read();
  if (board || admin) {
    if (!have || have.mode !== "cloudflare" || have.host !== t.domain || have.board !== board || have.admin !== admin) d.kept.write({ mode: "cloudflare", host: t.domain, redirect: [], ...(board ? { board } : {}), ...(admin ? { admin } : {}) });
  }
  const fresh = await d.resolve("cloudflare", t.domain);
  const hosts = tunnelHosts(t.domain, t.hosts);
  const kept = withKept(fresh, d.kept.read());
  if (kept.mode !== "cloudflare") throw new Error(`the core resolved ${kept.mode} for a cloudflare install`);
  const next = checked({ mode: "cloudflare", domain: kept.domain, ...(hosts.length ? { hosts } : {}), ...(kept.board ? { board: kept.board } : {}), ...(kept.admin ? { admin: kept.admin } : {}) });
  const r = await d.switch(d.current, next);
  if (!r.ok) throw new Error(`the board's cloudflare route did not verify (${r.hop}); it stays on local: run the installer with --exposure cloudflare --domain ${t.domain}`);
  return r.notes;
}
