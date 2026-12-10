// A migrated install keeps its board origin and redirects its other addresses (docs/operations/migrate-host.md, "Moving onto the core: addresses").
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DOOR_PORT, appsNodeSites, keptPorts, withoutFront, type AppPort, type Exposure, type Front } from "./compose.ts";
import type { LegacyAppsNode } from "./apps-node.ts";
import { checked, portProblem } from "./caddy.ts";
import type { Switch } from "./exposure.ts";
import { writeWhole } from "./host.ts";

/** `apps`: a tailnet install's old apps-node URLs (apps-node.ts), each redirecting to its app's door. */
export const Kept = z.object({ mode: z.enum(["tailscale", "public"]), host: z.string(), port: z.number().int().optional(), redirect: z.array(z.number().int()), apps: z.array(z.object({ port: z.number().int(), app: z.string(), site: z.number().int().optional() })).optional() });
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

/** The `tailscale serve` arguments that turn one rule off: its own listener and mount path, root included. */
export const serveOff = (r: Served): string[] => ["serve", `--${r.listen}=${r.port}`, ...(r.listen !== "tcp" ? [`--set-path=${r.path}`] : []), "off"];

// What legacy served from loopback that the core no longer runs: Paperclip, the kernel's admin listener and the old board.
const RETIRED = /^https?:\/\/(127\.0\.0\.1|localhost):(3100|3120|3121)\/?$/;
const usable = (p: number) => portProblem(p) === null;

/** What legacy's `.env` and `tailscale serve` say about its addresses: `board` is `BOARD_LAN_URL`, `admin` `AIDENHQ_ADMIN_URL`. */
/** `apps`: the old URLs of legacy's tailnet apps node (apps-node.ts), when it had one. */
export type LegacyAddresses = { board?: string | undefined; admin?: string | undefined; served: Served[]; apps?: AppPort[] | undefined };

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
export function carriedAddresses(mode: "tailscale" | "public", host: string, a: LegacyAddresses, reserved: number[] = []): Kept | null {
  const served = mode === "tailscale" ? a.served : [];
  const boardServed = served.filter((r) => r.proxy !== null && /:3121\/?$/.test(r.proxy)).map((r) => r.port).filter(usable).sort((x, y) => x - y)[0];
  const fromEnv = portOn(a.board, host);
  const port = mode === "public" ? 443 : (fromEnv !== null && usable(fromEnv) ? fromEnv : (boardServed ?? 443));
  const others = [portOn(a.admin, host), ...served.filter((r) => r.proxy !== null && RETIRED.test(r.proxy)).map((r) => r.port)];
  // 443 redirects by itself when the board kept another port (compose.ts redirectPorts); a public 443 is the board.
  const redirect = [...new Set(others.filter((p): p is number => p !== null && p !== port && p !== 443 && usable(p)))].sort((x, y) => x - y);
  const apps = mode === "tailscale" ? (a.apps ?? []) : [];
  if (port === 443 && redirect.length === 0 && apps.length === 0) return null;
  // Each old URL's redirect site gets its own free port here, once: it is published beside the board's ports and the front door's
  // (compose.ts appsNodeSites), and kept so a later render and the node's serve always agree on it.
  const sites = appsNodeSites(apps.length, [port, ...redirect, ...reserved]);
  return { mode, host, ...(port !== 443 ? { port } : {}), redirect, ...(apps.length ? { apps: apps.map((x, i) => ({ ...x, site: sites[i] })) } : {}) };
}

type CarryDeps = {
  /** Legacy's exposure mode (`config/exposure`), or null. */
  mode: string | null;
  /** The new core's exposure now: the carry runs only while it is still the cutover's local. */
  current: Exposure;
  addresses(): Promise<LegacyAddresses>;
  /** Legacy's cloudflare domain (`instance.yaml` `settings.domain`), or null. */
  domain?(): Promise<string | null>;
  /** The Exposure for a mode on this host (wire.ts resolve, which applies a kept record itself). */
  resolve(mode: string, domain?: string): Promise<Exposure>;
  kept: { read(): Kept | null; write(k: Kept): void };
  /** The front door (`app_front`) this install runs: its own port is never kept too. */
  front?: Front | null;
  /** Turns off legacy's `tailscale serve` rules that `pick` names, and only those. */
  retire(pick: (r: Served) => boolean): Promise<void>;
  switch(previous: Exposure, next: Exposure): Promise<Switch>;
  /** Legacy's tailnet apps node (its old app URLs and identity), and running it as the node that only redirects (apps-node.ts). */
  appsNode(): Promise<LegacyAppsNode | null>;
  /** `ip`: the host's tailnet address, where Caddy's redirect sites listen. */
  startNode(node: LegacyAppsNode, ip: string): Promise<void>;
};

/** Legacy's exposure carried onto the core with the addresses it had; throws when the route does not verify. */
export async function carryExposure(d: CarryDeps): Promise<string[]> {
  const mode = d.mode;
  // The guard comes first: a resume after the switch must not touch the new core's routes.
  if (d.current.mode !== "local") return [];
  if (mode === "cloudflare") {
    const domain = (await d.domain?.()) ?? null;
    if (!domain) throw new Error("legacy's cloudflare exposure has no settings.domain in its instance: the board stays on local");
    const next = await d.resolve(mode, domain);
    const r = await d.switch(d.current, next);
    if (!r.ok) throw new Error(`the board's ${mode} route did not verify (${r.hop}); it stays on local: run the installer with --exposure cloudflare --domain ${domain}`);
    return [];
  }
  if (mode !== "tailscale" && mode !== "public") return [];
  const fresh = await d.resolve(mode);
  const host = fresh.mode === "tailscale" ? fresh.name : fresh.mode === "public" ? fresh.ip : "";
  let k = d.kept.read();
  if (!k || k.mode !== mode || k.host !== host) {
    // The front door's own port is published on the same address: an old app URL's redirect site is allocated around it.
    const frontPort = d.front && fresh.mode === "tailscale" && d.front.address === fresh.ip ? [d.front.port] : [];
    k = carriedAddresses(mode, host, await d.addresses(), frontPort);
    if (k) d.kept.write(k);
  }
  const frontAdjust = withoutFront(withKept(fresh, k), d.front);
  const next = checked(frontAdjust.exposure);
  // Caddy binds 443 and the kept ports; the module door's 8447 only while a door exists, so a rule there goes only if it was legacy's
  // own door (scripts/host-serve.ts: https, mounted at /, to the gate on loopback), never another.
  const taken = new Set([443, ...keptPorts(next), ...frontAdjust.dropped]);
  const legacyDoor = (r: Served) => r.port === DOOR_PORT && r.listen === "https" && r.path === "/" && r.proxy === "http://127.0.0.1:3130";
  const retired = (r: Served) => r.proxy !== null && RETIRED.test(r.proxy);
  if (mode === "tailscale") await d.retire((r) => taken.has(r.port) || legacyDoor(r) || retired(r));
  // Before the switch, so a resume (which stops at the guard once the board has moved) starts it again. Its serve reaches Caddy's
  // redirect sites once the switch renders them. A node that fails is told; it never keeps the board on local.
  const nodeNote = next.mode === "tailscale" && next.apps?.length ? await startNode(d, next.ip, next.apps) : [];
  const r = await d.switch(d.current, next);
  if (!r.ok) throw new Error(`the board's ${mode} route did not verify (${r.hop}); it stays on local: run the installer with --exposure ${mode}`);
  const frontNote = frontAdjust.dropped.length && d.front ? [`the front door uses ${d.front.address}:${d.front.port}, so the board did not keep that address`] : [];
  return [...frontNote, ...nodeNote, ...r.notes];
}

async function startNode(d: CarryDeps, ip: string, apps: AppPort[]): Promise<string[]> {
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
  try {
    const node = await d.appsNode();
    if (!node) return ["the old app URLs do not redirect: legacy's apps node was not found"];
    // The redirect sites' ports come from the kept record, so the node's serve and Caddy's sites name the same ones.
    await d.startNode({ ...node, ports: apps }, ip);
    return [];
  } catch (e) {
    return [`the old app URLs do not redirect yet (${why(e)})`];
  }
}
