// A module's own web service that signs people in itself (monitoring's Grafana): it gets its own https site on the board's host in
// public and tailscale, and its own name under the domain on the hosted platform. Never an app behind the apps gate. A leaf
// (no imports) both the Caddyfile and the compose file read, so the two cannot disagree on a port or an upstream. `grafana.<domain>` is
// the module's, as `board` and `signin` are the core's: an app cannot also be served there.

export type TrustedWeb = {
  module: string;
  /** The compose service (`<module>-<service>`) Caddy reaches on the module's network, and the port it listens on there. */
  upstream: string;
  /** The port on the board's own host in public and tailscale (as the module door's 8447). */
  port: number;
  /** The hosted platform's name (`<label>.<domain>`). */
  label: string;
  /** The module setting that carries the service's own public address, so its links name the address it is reached at. */
  rootUrlSetting: string;
};

export const TRUSTED_WEB: TrustedWeb[] = [{ module: "monitoring", upstream: "monitoring-grafana:3000", port: 8444, label: "grafana", rootUrlSetting: "grafana_root_url" }];

/** The trusted sites of the enabled modules. */
export const trustedOf = (enabled: string[] = []): TrustedWeb[] => TRUSTED_WEB.filter((t) => enabled.includes(t.module));

/**
 * Caddy binds `<tailnet address>:<port>`, which a `tailscale serve` on the same port may already hold (an operator's own): the second
 * bind would fail the whole release, so a held port is left alone and the site is not bound (the caller says so). Returns whether the
 * port is free for Caddy. Best effort: no tailscale CLI means nothing holds it.
 */
export async function freeTailscalePort(run: (argv: string[], o?: { timeoutMs?: number }) => Promise<{ code: number; out: string }>, port: number): Promise<boolean> {
  const r = await run(["tailscale", "serve", "status", "--json"], { timeoutMs: 15_000 }).catch(() => undefined);
  if (!r || r.code !== 0) return true;
  let conf: { TCP?: Record<string, unknown>; Web?: Record<string, unknown> };
  try {
    conf = JSON.parse(r.out || "{}");
  } catch {
    return true;
  }
  return !(String(port) in (conf.TCP ?? {}) || Object.keys(conf.Web ?? {}).some((host) => host.endsWith(`:${port}`)));
}
