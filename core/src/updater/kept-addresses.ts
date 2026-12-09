// A legacy install keeps the addresses it had when the bridge moves it onto the core (docs/operations/migrate-host.md, "Moving onto
// the core: addresses"). Its board's https origin is what vendors' redirect lists, Web Push subscriptions, an installed phone app and
// MCP clients name, so it stays the board's origin; its other addresses (Paperclip's 443, the admin listener's 8446) redirect to the
// board. Recorded once at the cutover in `<updater dir>/kept.json`; every later resolve of the same mode on the same host gets them
// back, so a settings push, an installer rerun or a switch away and back never moves the board. A new install has no record.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DOOR_PORT, keptPorts, type Exposure } from "./compose.ts";
import { checked } from "./caddy.ts";
import type { Switch } from "./exposure.ts";
import { writeWhole } from "./host.ts";

export const Kept = z.object({ mode: z.enum(["tailscale", "public"]), host: z.string(), port: z.number().int().optional(), redirect: z.array(z.number().int()) });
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
  if (e.mode === "tailscale" && k.host === e.name) return { ...e, ...(k.port && k.port !== 443 ? { port: k.port } : {}), ...redirect };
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
// The ports the core keeps for itself: never a kept address (the loopback sites, the module door, monitoring's Grafana site).
const OWN = new Set([3121, 3130, DOOR_PORT, 8444]);
const usable = (p: number) => Number.isInteger(p) && (p === 443 || (p >= 1024 && p <= 65535)) && !OWN.has(p);

/** What legacy's `.env` and `tailscale serve` say about its addresses: `board` is `BOARD_LAN_URL`, `admin` `AIDENHQ_ADMIN_URL`. */
export type LegacyAddresses = { board?: string | undefined; admin?: string | undefined; served: Served[] };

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
  if (port === 443 && redirect.length === 0) return null;
  return { mode, host, ...(port !== 443 ? { port } : {}), redirect };
}

type CarryDeps = {
  /** Legacy's exposure mode (`config/exposure`), or null. */
  mode: string | null;
  /** The new core's exposure now: the carry runs only while it is still the cutover's local. */
  current: Exposure;
  addresses(): Promise<LegacyAddresses>;
  /** The Exposure for a mode on this host (wire.ts resolve, which applies a kept record itself). */
  resolve(mode: string): Promise<Exposure>;
  kept: { read(): Kept | null; write(k: Kept): void };
  /** Turns off legacy's `tailscale serve` rules that `pick` names, and only those. */
  retire(pick: (r: Served) => boolean): Promise<void>;
  switch(previous: Exposure, next: Exposure): Promise<Switch>;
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
  if ((mode !== "tailscale" && mode !== "public") || d.current.mode !== "local") return [];
  const fresh = await d.resolve(mode);
  const host = fresh.mode === "tailscale" ? fresh.name : fresh.mode === "public" ? fresh.ip : "";
  let k = d.kept.read();
  if (!k || k.mode !== mode || k.host !== host) {
    k = carriedAddresses(mode, host, await d.addresses());
    if (k) d.kept.write(k);
  }
  const next = checked(withKept(fresh, k));
  // Caddy binds 443 and the kept ports; the module door's 8447 only while a door exists, so a rule there goes only if it was legacy's
  // own door (scripts/host-serve.ts: https, mounted at /, to the gate on loopback), never another.
  const taken = new Set([443, ...keptPorts(next)]);
  const legacyDoor = (r: Served) => r.port === DOOR_PORT && r.listen === "https" && r.path === "/" && r.proxy === "http://127.0.0.1:3130";
  if (mode === "tailscale") await d.retire((r) => taken.has(r.port) || legacyDoor(r));
  const r = await d.switch(d.current, next);
  if (!r.ok) throw new Error(`the board's ${mode} route did not verify (${r.hop}); it stays on local: run the installer with --exposure ${mode}`);
  return r.notes;
}
