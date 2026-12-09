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
import type { Exposure, Front } from "./compose.ts";
import { switchExposure, type exposureStore, type ExposureOps } from "./exposure.ts";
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
  // The last apply left services it could not name (an enabled module still loading): the next complete set prunes them.
  incomplete: z.boolean().default(false),
  revision: z.string(),
});
type StoredConfig = z.infer<typeof Stored>;
export const DEFAULTS: StoredConfig = { auto_update: true, timezone: "UTC", deadman_url: null, foreign_enabled: [], foreign_env: {}, module_services: [], module_door: false, front: null, incomplete: false, revision: "" };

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
      writeWhole(file, `${JSON.stringify(c, null, 2)}\n`, 0o600);
    },
  };
}

const sameExposure = (a: Exposure, b: Exposure) => JSON.stringify(a) === JSON.stringify(b);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : typeof v === "string" ? v === "on" || v === "true" : fallback);

type ApplyDeps = {
  config: ReturnType<typeof configStore>;
  exposure: ReturnType<typeof exposureStore>;
  ops: ExposureOps;
  verify(e: Exposure): Promise<{ ok: true; url: string; notes: string[] } | { ok: false; hop: string }>;
  /** The Exposure for a mode the owner picked (public: this host's public address; tailscale: its tailnet name); throws with the reason. */
  resolve(mode: string, domain: string | undefined): Promise<Exposure>;
  /** Re-renders compose for these foreign-runtime modules and the local and third-party modules' own services, starting or stopping only theirs.
   * `removeOrphans: false` (a reapply) only adds and starts what is missing: it never prunes a service the render no longer names. */
  foreign(enabled: string[], env: Record<string, Record<string, string>>, services: ModuleServiceSpec[], door: boolean, o?: { removeOrphans?: boolean; retain?: string[]; stop?: string[] }): Promise<void>;
  /** Re-renders compose for this front door (null: none) and recreates Caddy; throws when it doesn't come up. */
  front(f: Front | null, o?: { keepOrphans?: boolean }): Promise<void>;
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
    // A push without the list keeps the stored one. Each spec is the kernel's own strict shape (the socket checked it); the same
    // container twice would be one compose service silently replacing the other.
    const services = c.module_services ?? cur.module_services;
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
        next = mode === undefined ? d.exposure.read() : await d.resolve(mode, typeof c.domain === "string" && c.domain ? c.domain : undefined);
      } catch (e) {
        return failed(errText(e));
      }
      // The tunnel also routes every hostname an app is shared at: a plain list of DNS names (the kernel's own check ran first).
      // Only the tunnel reads them; stored as the names that need a rule of their own, so a name the domain's wildcard covers is no change.
      if (next.mode === "cloudflare") {
        const hosts = tunnelHosts(next.domain, c.app_hosts ?? []);
        try {
          checked({ mode: "cloudflare", domain: next.domain, hosts });
        } catch (e) {
          return failed(errText(e));
        }
        next = { mode: "cloudflare", domain: next.domain, ...(hosts.length ? { hosts } : {}) };
      }
      const previous = d.exposure.read();
      const enabled = [...c.foreign_enabled].sort();
      const env = c.foreign_env ?? cur.foreign_env;
      const door = c.module_door ?? cur.module_door;
      // The kernel names the enabled modules it cannot resolve yet. What the host already ran for them stays rendered, with the
      // environment it last had: an incomplete push never drops a running service the owner did not disable.
      const retain = [...new Set(c.retain ?? [])].filter((n) => !enabled.includes(n)).sort();
      const carried = retain.filter((n) => cur.foreign_enabled.includes(n));
      const renderEnabled = [...new Set([...enabled, ...carried])].sort();
      // Previously rendered, still wanted by neither the new set nor the deferred one: an explicit disable. An incomplete set must
      // still stop it rather than let it keep running as an orphan.
      const stop = cur.foreign_enabled.filter((n) => !renderEnabled.includes(n)).sort();
      const renderEnv = { ...env };
      // A carried module keeps the environment it last had; one that never had any adds none.
      for (const n of carried) {
        const v = env[n] ?? cur.foreign_env[n];
        if (v) renderEnv[n] = v;
      }
      // A kernel start or module convergence replays the complete state: render and start it even when config.json already matches,
      // so an apply that once left compose without its module services is repaired without a same-value settings save.
      const reapply = c.reapply === true;
      // A set the kernel knows is incomplete adds services but prunes none. A reapply of a complete set prunes, so an install
      // left with stale services is reconciled to the owner's set rather than only adding what is missing.
      const keepOrphans = c.keep_orphans === true;
      const changedForeign = JSON.stringify(renderEnabled) !== JSON.stringify([...cur.foreign_enabled].sort()) || JSON.stringify(renderEnv) !== JSON.stringify(cur.foreign_env) || sortedServices(services) !== sortedServices(cur.module_services) || door !== cur.module_door;
      // A complete set after an incomplete one prunes what the incomplete apply had to retain (a module disabled before it loaded).
      const replayForeign = changedForeign || reapply || (cur.incomplete && !keepOrphans);
      const changedFront = !isDeepStrictEqual(front, cur.front);
      const stored: StoredConfig = { auto_update: bool(c.auto_update, cur.auto_update), timezone: typeof c.timezone === "string" && c.timezone ? c.timezone : cur.timezone, deadman_url: typeof c.deadman_url === "string" && c.deadman_url ? c.deadman_url : null, foreign_enabled: renderEnabled, foreign_env: renderEnv, module_services: services, module_door: door, front, incomplete: keepOrphans, revision: c.revision };
      // The foreign set first, the front door next, the exposure switch last (it verifies a real route), and the settings after
      // them: a revision that reports failed leaves neither a new route nor new settings, and a switch cut short is undone at the
      // next start.
      // Putting the old front door and foreign set back; what doesn't come back is said in the revision's failure.
      const undo = async (): Promise<string> => {
        const failures: string[] = [];
        if (changedFront) await d.front(cur.front, { keepOrphans }).catch((e: unknown) => void failures.push(`the old front door did not come back either (${errText(e)})`));
        if (changedForeign) await d.foreign([...cur.foreign_enabled].sort(), cur.foreign_env, cur.module_services, cur.module_door, { removeOrphans: !keepOrphans }).catch(() => undefined);
        return failures.length ? `; ${failures.join("; ")}` : "";
      };
      if (replayForeign) {
        try {
          // An incomplete set never prunes; a complete one, including a reapply, does, so a retained service cannot outlive its module.
          await d.foreign(renderEnabled, renderEnv, services, door, { removeOrphans: !keepOrphans, retain: carried, ...(keepOrphans ? { stop } : {}) });
        } catch (e) {
          // A half-applied set (compose written, `up` cut short) goes back to the old one before the revision is reported failed.
          if (changedForeign) await d.foreign([...cur.foreign_enabled].sort(), cur.foreign_env, cur.module_services, cur.module_door, { removeOrphans: !keepOrphans }).catch(() => undefined);
          return failed(errText(e));
        }
      }
      if (changedFront) {
        try {
          await d.front(front, { keepOrphans });
        } catch (e) {
          const after = await undo();
          return failed(`the front door at ${front ? `${front.address}:${front.port}` : "its old address"} did not come up: ${errText(e)}${after}`);
        }
      }
      const routesOnly = previous.mode === "cloudflare" && next.mode === "cloudflare" && previous.domain === next.domain;
      if (!sameExposure(previous, next) && routesOnly) {
        // Only the app hostnames changed: not an exposure switch, so no route to verify and no other container touched.
        try {
          await d.routes(next);
          // A connector that started is not one that serves: the route is verified (as a switch verifies its own) before it is kept.
          const ok = await d.verify(next);
          if (!ok.ok) throw new Error(`${ok.hop} with the new routes`);
          d.exposure.write(next);
        } catch (e) {
          // The old routes back on disk and in the running tunnel, so a failed update leaves nothing of the new ones.
          const back = await d.routes(previous).then(() => "", (r: unknown) => `; the old routes did not come back either (${errText(r)})`);
          const after = (await undo()) + back;
          return failed(`the tunnel's routes did not apply: ${errText(e)}${after}`);
        }
      } else if (!sameExposure(previous, next)) {
        const r = await switchExposure(d.ops, d.verify, d.exposure, previous, next, keepOrphans);
        if (!r.ok) {
          const after = await undo();
          await d.alert(`exposure:${c.revision}`, `Switching to ${next.mode} failed (${r.hop}); the board stays on ${previous.mode}${r.restored ? "" : ", and it did not come back: run the installer again to repair access"}.`);
          return failed(`${r.hop}${after}`);
        }
      }
      d.config.write(stored);
      return { revision: c.revision, state: "applied" };
    } catch (e) {
      return failed(errText(e));
    }
  };
}
