// A module's own web service that signs people in itself (monitoring's Grafana): it gets its own https site on the board's host in
// public and tailscale, and its own name under the domain through the tunnel (cloudflare). Never an app behind the apps gate. A leaf
// (no imports) both the Caddyfile and the compose file read, so the two cannot disagree on a port or an upstream. `grafana.<domain>` is
// the module's, as `board` and `signin` are the core's: an app cannot also be served there.

export type TrustedWeb = {
  module: string;
  /** The compose service (`<module>-<service>`) Caddy reaches on the module's network, and the port it listens on there. */
  upstream: string;
  /** The port on the board's own host in public and tailscale (as the module door's 8447). */
  port: number;
  /** The tunnel name (`<label>.<domain>`) in cloudflare. */
  label: string;
  /** The module setting that carries the service's own public address, so its links name the address it is reached at. */
  rootUrlSetting: string;
};

export const TRUSTED_WEB: TrustedWeb[] = [{ module: "monitoring", upstream: "monitoring-grafana:3000", port: 8444, label: "grafana", rootUrlSetting: "grafana_root_url" }];

/** The trusted sites of the enabled modules. */
export const trustedOf = (enabled: string[] = []): TrustedWeb[] => TRUSTED_WEB.filter((t) => enabled.includes(t.module));

/** In cloudflare, whether an app is shared at the module's tunnel name: that name stays the app's, never Grafana's. */
export const appOwns = (t: TrustedWeb, domain: string, hosts: string[] = []): boolean => hosts.includes(`${t.label}.${domain}`);

/** The loopback address legacy's `tailscale serve` proxied Grafana from (scripts/host-serve.ts): the one serve rule this updater may remove. */
const LOOPBACK_GRAFANA = "http://127.0.0.1:3131";

/**
 * Caddy binds `<tailnet address>:<port>`, which a `tailscale serve` on the same port already holds (legacy installs served Grafana
 * on 8444 that way, and an operator may have restored it by hand): the second bind would fail the whole release. A serve rule that
 * only proxies the legacy loopback Grafana is removed (Caddy replaces it); a port held by anything else is left alone and the site
 * is not bound (the caller says so). Returns whether the port is free for Caddy. Best effort: no tailscale CLI means nothing holds it.
 */
export async function freeTailscalePort(run: (argv: string[], o?: { timeoutMs?: number }) => Promise<{ code: number; out: string }>, port: number): Promise<boolean> {
  const r = await run(["tailscale", "serve", "status", "--json"], { timeoutMs: 15_000 }).catch(() => undefined);
  if (!r || r.code !== 0) return true;
  let conf: { TCP?: Record<string, unknown>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> };
  try {
    conf = JSON.parse(r.out || "{}");
  } catch {
    return true;
  }
  const webs = Object.entries(conf.Web ?? {}).filter(([host]) => host.endsWith(`:${port}`));
  const held = String(port) in (conf.TCP ?? {}) || webs.length > 0;
  if (!held) return true;
  const ours = webs.length > 0 && webs.every(([, w]) => Object.values(w.Handlers ?? {}).every((h) => h.Proxy?.replace(/\/$/, "") === LOOPBACK_GRAFANA));
  if (!ours) return false;
  const off = await run(["tailscale", "serve", `--https=${port}`, "off"], { timeoutMs: 15_000 });
  return off.code === 0;
}
