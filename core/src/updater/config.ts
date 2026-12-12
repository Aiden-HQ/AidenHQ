// The owner's host settings as the updater holds them (`config.json` beside state.json) and the one function that applies a push:
// a changed exposure goes through the verified switch (failure keeps the old mode and tells the owner once), a changed set of
// foreign-runtime modules re-renders compose and starts or stops only those services, and a changed front door (app_front)
// re-renders compose and recreates Caddy, putting the old one back when the new address can't be bound.
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Config, ConfigResult } from "./api.ts";
import { checked, parseFront, publicIPv4Problem, tunnelHosts } from "./caddy.ts";
import { originOf, withoutFront, type Exposure, type Front } from "./compose.ts";
import { applyExposure, retiredMode, switchExposure, type exposureStore, type ExposureOps } from "./exposure.ts";
import { TRUSTED_WEB, appOwns } from "./trusted-web.ts";
import { writeWhole } from "./host.ts";
import { ModuleServiceSpec, errText } from "../kinds/index.ts";

const Stored = z.object({
  auto_update: z.boolean(),
  timezone: z.string(),
  deadman_url: z.string().nullable(),
  foreign_enabled: z.array(z.string()),
  // The environment the enabled adapters run with (their modules' settings), by module then variable.
  foreign_env: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  // The module services the owner's settings last placed, whole: every render (this push's and any later one's) carries them, or compose
  // would remove their containers as orphans.
  module_services: z.array(ModuleServiceSpec).default([]),
  // A module door exists: 8447 is published, routed and opened only while it does.
  module_door: z.boolean().default(false),
  // Where a front door reaches the gate (app_front), null when none does.
  front: z.object({ address: z.string(), port: z.number() }).nullable().default(null),
  revision: z.string(),
});
type StoredConfig = z.infer<typeof Stored>;
export const DEFAULTS: StoredConfig = { auto_update: true, timezone: "UTC", deadman_url: null, foreign_enabled: [], foreign_env: {}, module_services: [], module_door: false, front: null, revision: "" };

export function configStore(dir: string) {
  const file = join(dir, "config.json");
  return {
    read(): StoredConfig {
      try {
        return Stored.parse(JSON.parse(readFileSync(file, "utf8")));
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === "ENOENT") return DEFAULTS;
        throw e;
      }
    },
    write(c: StoredConfig) {
      writeWhole(file, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
    },
  };
}

const sameExposure = (a: Exposure, b: Exposure) => JSON.stringify(a) === JSON.stringify(b);
// What a route depends on: in cloudflare the tunnel's own names and rules, never the apps the domain's wildcard already covers.
const routeOf = (e: Exposure) => (e.mode === "cloudflare" ? { mode: e.mode, domain: e.domain, hosts: e.hosts ?? [] } : e);
const sameRoute = (a: Exposure, b: Exposure) => JSON.stringify(routeOf(a)) === JSON.stringify(routeOf(b));
/** The trusted web services a render would publish: in cloudflare an app's own name is never taken by one (`unknown`: the
 * first render after an upgrade, before the kernel's host list, publishes none). */
const servedTrusted = (e: Exposure, enabled: string[]) =>
  e.mode !== "cloudflare" ? "" : e.apps === undefined ? "unknown" : TRUSTED_WEB.filter((t) => enabled.includes(t.module) && !appOwns(t, e.domain, e.apps)).map((t) => t.module).sort().join(",");
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : typeof v === "string" ? v === "on" || v === "true" : fallback);

type ApplyDeps = {
  config: ReturnType<typeof configStore>;
  exposure: ReturnType<typeof exposureStore>;
  ops: ExposureOps;
  verify(e: Exposure): Promise<{ ok: true; url: string; notes: string[] } | { ok: false; hop: string }>;
  /** The Exposure for a mode the owner picked (public: this host's public address; tailscale: its tailnet name), with the addresses a migrated install kept; throws with the reason. */
  resolve(mode: string, domain: string | undefined): Promise<Exposure>;
  /** Re-renders compose for these foreign-runtime modules and the local and third-party modules' own services, starting or stopping only theirs. */
  foreign(enabled: string[], env: Record<string, Record<string, string>>, services: ModuleServiceSpec[], door: boolean): Promise<void>;
  /** Re-renders compose for this front door (null: none) and recreates Caddy; throws when it doesn't come up. */
  front(f: Front | null): Promise<void>;
  /** The tunnel's routes only (the same exposure, other app hostnames): its config again and cloudflared recreated, nothing else. */
  routes(e: Exposure): Promise<void>;
  alert(id: string, text: string): Promise<void>;
};

/** A dead-man URL is a public https address: no other scheme, no credentials, no IP literal in a private or loopback range, no
 * `localhost`/`.internal` name. (Redirects are never followed by the ping; a name that resolves privately is the owner's own doing.) */
function deadmanProblem(u: string): string | null {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return `${u} is not a URL`;
  }
  if (url.protocol !== "https:") return "the dead-man URL must be https";
  if (url.username || url.password) return "the dead-man URL carries credentials";
  const h = url.hostname;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return `${h} is not a public name`;
  if (isIPv4(h)) return publicIPv4Problem(h);
  if (h.startsWith("[")) return "the dead-man URL names an IPv6 address";
  return null;
}

export function applyConfig(d: ApplyDeps): (c: Config) => Promise<ConfigResult> {
  return async (c) => {
    const failed = (detail: string): ConfigResult => ({ revision: c.revision, state: "failed", detail });
    // An exposure the owner never set leaves the route as it is: it is not a request to go local.
    const mode = typeof c.exposure === "string" ? c.exposure : undefined;
    if (mode === "gateway") return failed("gateway runs on the hosted platform: it has no updater");
    const dead = typeof c.deadman_url === "string" && c.deadman_url ? deadmanProblem(c.deadman_url) : null;
    if (dead) return failed(dead);
    const parsed = typeof c.app_front === "string" && c.app_front ? parseFront(c.app_front) : null;
    if (parsed && "problem" in parsed) return failed(parsed.problem);
    const front: Front | null = parsed;
    const cur = d.config.read();
    const previous = d.exposure.read();
    const retired = retiredMode(previous, mode);
    if (retired) return failed(retired);
    const changedFront = !isDeepStrictEqual(front, cur.front);
    // A push without the list keeps the stored one. Each spec is the kernel's own strict shape (the socket checked it); the same
    // container twice would be one compose service silently replacing the other.
    const hold = new Set(c.foreign_hold ?? []);
    const sent = c.module_services ?? cur.module_services;
    // A module the kernel has not loaded is unknown, not off: its services stay as they run until the kernel says otherwise.
    const services = [...sent, ...cur.module_services.filter((s) => hold.has(s.module) && !sent.some((x) => x.module === s.module && x.service === s.service))];
    const seen = new Set<string>();
    for (const s of services) {
      const at = `${s.module}/${s.service}`;
      if (seen.has(at)) return failed(`module service ${at} is listed twice`);
      seen.add(at);
    }
    const sortedServices = (l: ModuleServiceSpec[]) => JSON.stringify([...l].sort((a, b) => `${a.module}/${a.service}`.localeCompare(`${b.module}/${b.service}`)));
    try {
      let next: Exposure;
      try {
        const domain = typeof c.domain === "string" && c.domain ? c.domain : undefined;
        next = mode !== undefined ? await d.resolve(mode, domain) : changedFront && previous.mode !== "local" ? await d.resolve(previous.mode, previous.mode === "cloudflare" ? previous.domain : undefined) : previous;
      } catch (e) {
        return failed(errText(e));
      }
      // Every hostname an app is shared at (the kernel's own check ran first): the tunnel routes the ones outside the domain's
      // wildcard, and the render needs them all so a module's own name never takes an app's.
      if (next.mode === "cloudflare") {
        const apps = [...new Set(c.app_hosts ?? next.apps ?? [])].sort();
        const hosts = tunnelHosts(next.domain, apps);
        try {
          checked({ mode: "cloudflare", domain: next.domain, hosts, apps });
        } catch (e) {
          return failed(errText(e));
        }
        next = { mode: "cloudflare", domain: next.domain, ...(hosts.length ? { hosts } : {}), apps };
      }
      if (front && withoutFront(next, front).dropped.length) return failed(`app_front ${front.address}:${front.port} is an address the board or an old app URL's redirect publishes (${originOf(next)}): choose another port`);
      const kept = cur.foreign_enabled.filter((n) => hold.has(n) && !c.foreign_enabled.includes(n));
      const enabled = [...c.foreign_enabled, ...kept].sort();
      const env: Record<string, Record<string, string>> = { ...(c.foreign_env ?? cur.foreign_env) };
      for (const n of kept) {
        const was = cur.foreign_env[n];
        if (was && !(n in env)) env[n] = was;
      }
      // The door fronts a module's service: it stays while a held module the updater runs (its service or its enabled runtime) (whether that one wanted it is unknown), and goes
      // with the last of them when the owner turns them off.
      const door = (c.module_door ?? (hold.size ? false : cur.module_door)) || (cur.module_door && (kept.length > 0 || services.some((s) => hold.has(s.module))));
      const changedForeign = JSON.stringify(enabled) !== JSON.stringify([...cur.foreign_enabled].sort()) || JSON.stringify(env) !== JSON.stringify(cur.foreign_env) || sortedServices(services) !== sortedServices(cur.module_services) || door !== cur.module_door;
      const stored: StoredConfig = { auto_update: bool(c.auto_update, cur.auto_update), timezone: typeof c.timezone === "string" && c.timezone ? c.timezone : cur.timezone, deadman_url: typeof c.deadman_url === "string" && c.deadman_url ? c.deadman_url : null, foreign_enabled: enabled, foreign_env: env, module_services: services, module_door: door, front, revision: c.revision };
      // A revision that reports failed leaves neither a new route nor new settings; a switch cut short is undone at the next start.
      let movedFirst = false;
      // Putting the old front door, exposure and foreign set back; what doesn't come back is said in the revision's failure.
      const undo = async (): Promise<string> => {
        const failures: string[] = [];
        if (changedFront) await d.front(cur.front).catch((e: unknown) => void failures.push(`the old front door did not come back either (${errText(e)})`));
        if (movedFirst) {
          const back = await switchExposure(d.ops, d.verify, d.exposure, next, previous);
          if (!back.ok) failures.push(`the old exposure did not come back (${back.hop})`);
        }
        if (changedForeign) await d.foreign([...cur.foreign_enabled].sort(), cur.foreign_env, cur.module_services, cur.module_door).catch(() => undefined);
        return failures.length ? `; ${failures.join("; ")}` : "";
      };
      const switchTo = async (): Promise<string | null> => {
        const r = await switchExposure(d.ops, d.verify, d.exposure, previous, next);
        if (r.ok) return null;
        await d.alert(`exposure:${c.revision}`, `Switching to ${next.mode} failed (${r.hop}); the board stays on ${previous.mode}${r.restored ? "" : ", and it did not come back: run the installer again to repair access"}.`);
        return `${r.hop}${await undo()}`;
      };
      if (changedForeign) {
        try {
          await d.foreign(enabled, env, services, door);
        } catch (e) {
          // A half-applied set (compose written, `up` cut short) goes back to the old one before the revision is reported failed.
          await d.foreign([...cur.foreign_enabled].sort(), cur.foreign_env, cur.module_services, cur.module_door).catch(() => undefined);
          return failed(errText(e));
        }
      }
      const moving = !sameExposure(previous, next);
      // A front door that needs the port the board holds now waits until the switch has released it.
      const frontNeedsRoom = changedFront && moving && withoutFront(previous, front).dropped.length > 0;
      if (frontNeedsRoom) {
        // The old front door may hold a port the new exposure reclaims: release it before the switch can use that port.
        if (cur.front && withoutFront(next, cur.front).dropped.length) {
          try {
            await d.front(null);
          } catch (e) {
            return failed(`releasing the old front door failed: ${errText(e)}${await undo()}`);
          }
        }
        const why = await switchTo();
        if (why) return failed(why);
        movedFirst = true;
      }
      if (changedFront) {
        try {
          await d.front(front);
        } catch (e) {
          const after = await undo();
          return failed(`the front door at ${front ? `${front.address}:${front.port}` : "its old address"} did not come up: ${errText(e)}${after}`);
        }
      }
      const routesOnly = previous.mode === "cloudflare" && next.mode === "cloudflare" && previous.domain === next.domain;
      if (!sameRoute(previous, next) && routesOnly) {
        // Only the app hostnames changed: not an exposure switch, so no route to verify and no other container touched.
        // A name a module's own service owns (or gives back) is a Caddyfile change, so the whole site is applied instead.
        const served = servedTrusted(previous, enabled) !== servedTrusted(next, enabled);
        const restore = served ? () => applyExposure(d.ops, previous) : () => d.routes(previous);
        try {
          if (served) await applyExposure(d.ops, next);
          else await d.routes(next);
          // A connector that started is not one that serves: the route is verified (as a switch verifies its own) before it is kept.
          const ok = await d.verify(next);
          if (!ok.ok) throw new Error(`${ok.hop} with the new routes`);
          d.exposure.write(next);
        } catch (e) {
          // The old routes (and site) back on disk and in the running tunnel, so a failed update leaves nothing of the new ones.
          const back = await restore().then(() => "", (r: unknown) => `; the old routes did not come back either (${errText(r)})`);
          const after = (await undo()) + back;
          return failed(`the tunnel's routes did not apply: ${errText(e)}${after}`);
        }
      } else if (!sameRoute(previous, next)) {
        if (!movedFirst) {
          const why = await switchTo();
          if (why) return failed(why);
        }
      } else if (!sameExposure(previous, next)) {
        // A shared name inside the domain's wildcard changes no route, but is kept so the render never gives it to a module's service.
        const served = servedTrusted(previous, enabled) !== servedTrusted(next, enabled);
        try {
          if (served) await applyExposure(d.ops, next);
          d.exposure.write(next);
        } catch (e) {
          // The old site back on disk and running, and the foreign set and front door with it, so a failed change leaves nothing of the new one.
          const back = served ? await applyExposure(d.ops, previous).then(() => "", (r: unknown) => `; the old site did not come back either (${errText(r)})`) : "";
          return failed(`${errText(e)}${(await undo())}${back}`);
        }
      }
      d.config.write(stored);
      return { revision: c.revision, state: "applied" };
    } catch (e) {
      return failed(errText(e));
    }
  };
}
