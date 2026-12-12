// The owner's host settings as the updater holds them (`config.json` beside state.json, the route in exposure.json) and the one
// function that applies a push: the host state it describes (route, foreign modules, module services, door, front door) is applied
// as one desired state, verified where it changed, and on failure the previous state is applied again the same way.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Config, ConfigResult } from "./api.ts";
import { checked, parseFront, publicIPv4Problem } from "./caddy.ts";
import { boardPort, type Exposure, type Front } from "./compose.ts";
import { StoredExposure, type exposureStore } from "./exposure.ts";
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
  // The owner's telemetry setting as last applied; the gate reads the journal's record first (telemetry.ts `consent`).
  telemetry: z.boolean().default(true),
  revision: z.string(),
});
type StoredConfig = z.infer<typeof Stored>;
export const DEFAULTS: StoredConfig = { auto_update: true, timezone: "UTC", deadman_url: null, foreign_enabled: [], foreign_env: {}, module_services: [], module_door: false, front: null, telemetry: true, revision: "" };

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


/** What the host runs from the settings: the route, the foreign modules and their environment, the module services, the module
 *  door and the front door. */
export type HostState = { exposure: Exposure; enabled: string[]; env: Record<string, Record<string, string>>; services: ModuleServiceSpec[]; door: boolean; front: Front | null };
const HostStateSchema = z.object({ exposure: StoredExposure, enabled: z.array(z.string()), env: z.record(z.string(), z.record(z.string(), z.string())), services: z.array(ModuleServiceSpec), door: z.boolean(), front: z.object({ address: z.string(), port: z.number() }).nullable() });
// `settings`: config.json as it was before the apply, so a crash after the push's settings were written puts them back too.
const Applying = z.object({ previous: HostStateSchema, next: HostStateSchema, settings: Stored });
const LegacySwitch = z.object({ previous: StoredExposure, next: StoredExposure });
const byName = (l: ModuleServiceSpec[]) => [...l].sort((a, b) => `${a.module}/${a.service}`.localeCompare(`${b.module}/${b.service}`));
/** The same host state, whatever order the kernel listed the modules and services in. */
const sameHost = (a: HostState, b: HostState) => isDeepStrictEqual({ ...a, enabled: [...a.enabled].sort(), services: byName(a.services) }, { ...b, enabled: [...b.enabled].sort(), services: byName(b.services) });

/** The host state as stored, and `applying.json`: an apply in progress (what ran before, what was being applied), so one the updater
 *  died in the middle of is put back at its next start. */
export function hostStore(dir: string, exposure: ReturnType<typeof exposureStore>, config: ReturnType<typeof configStore>) {
  const marker = join(dir, "applying.json");
  const legacyMarker = join(dir, "switch.json");
  const read = (): HostState => {
    const c = config.read();
    return { exposure: exposure.read(), enabled: c.foreign_enabled, env: c.foreign_env, services: c.module_services, door: c.module_door, front: c.front };
  };
  return {
    read,
    /** The host part of the settings: the rest of config.json (and its revision) is the push's, written once it applied. */
    write(s: HostState) {
      exposure.write(s.exposure);
      config.write({ ...config.read(), foreign_enabled: s.enabled, foreign_env: s.env, module_services: s.services, module_door: s.door, front: s.front });
    },
    begin(previous: HostState, next: HostState) {
      writeWhole(marker, `${JSON.stringify({ previous, next, settings: config.read() }, null, 2)}\n`, { mode: 0o600 });
    },
    /** The settings an interrupted apply started from, written back before its previous host state is. */
    rewind(settings: StoredConfig) {
      config.write(settings);
    },
    end() {
      rmSync(marker, { force: true });
      rmSync(legacyMarker, { force: true });
    },
    interrupted(): { previous: HostState; next: HostState; settings?: StoredConfig } | null {
      // An older updater's marker covered the route alone: the rest of its state is what is stored.
      if (existsSync(legacyMarker)) {
        const m = LegacySwitch.parse(JSON.parse(readFileSync(legacyMarker, "utf8")));
        const rest = read();
        return { previous: { ...rest, exposure: checked(m.previous) }, next: { ...rest, exposure: checked(m.next) } };
      }
      let text: string;
      try {
        text = readFileSync(marker, "utf8");
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
        throw e;
      }
      const m = Applying.parse(JSON.parse(text));
      return { previous: { ...m.previous, exposure: checked(m.previous.exposure) }, next: { ...m.next, exposure: checked(m.next.exposure) }, settings: m.settings };
    },
  };
}
type HostStore = ReturnType<typeof hostStore>;

export type HostDeps = {
  store: HostStore;
  /** The stored state on the host: the compose file and Caddyfile rendered from it, `up -d --remove-orphans`, the host firewall and
   *  the kernel's module networks; throws on the first failure. */
  up(): Promise<void>;
  verify(e: Exposure): Promise<{ ok: true } | { ok: false; hop: string }>;
  /** Resolves once the gate answers through this front door; throws otherwise. */
  frontAnswers(f: Front): Promise<void>;
};
export type Applied = { ok: true } | { ok: false; hop: string; restored: boolean };

/** Stores `to`, brings it up and checks what changed from `from`: the route when the exposure moved, the front door when it moved. */
async function bring(d: HostDeps, from: HostState, to: HostState): Promise<string | null> {
  try {
    d.store.write(to);
    await d.up();
    if (!isDeepStrictEqual(from.exposure, to.exposure)) {
      const r = await d.verify(to.exposure);
      if (!r.ok) return r.hop;
    }
    if (to.front && !isDeepStrictEqual(from.front, to.front)) {
      await d.frontAnswers(to.front).catch((e: unknown) => {
        throw new Error(`the front door at ${to.front?.address}:${to.front?.port} did not come up: ${errText(e)}`);
      });
    }
    return null;
  } catch (e) {
    return errText(e);
  }
}

/** Applies `next` as one desired state, then `commit`. A failure applies `previous` again and verifies its route; once that verified, the marker goes
 *  (otherwise it stays, so the next start tries again). */
export async function applyHost(d: HostDeps, previous: HostState, next: HostState, commit: () => void = () => undefined): Promise<Applied> {
  d.store.begin(previous, next);
  // `commit`: the rest of the settings, written while the marker still lets a failure (or a crash) put the previous state back.
  const hop = await bring(d, previous, next).then((h) => h ?? (commit(), null)).catch((e: unknown) => errText(e));
  if (hop === null) {
    d.store.end();
    return { ok: true };
  }
  const back = await bring(d, next, previous);
  if (back === null) d.store.end();
  return { ok: false, hop: back === null ? hop : `${hop}; putting the previous settings back failed too (${back})`, restored: back === null };
}

/** At the updater's start: an apply it died in the middle of is undone (the previous state applied and verified), because the new
 *  one never verified. Returns what happened, for an alert; null when nothing was interrupted. */
export async function recoverHost(d: HostDeps): Promise<{ undone: Exposure["mode"]; restored: boolean; hop?: string } | null> {
  const cut = d.store.interrupted();
  if (!cut) return null;
  if (cut.settings) d.store.rewind(cut.settings);
  const back = await bring(d, cut.next, cut.previous);
  if (back === null) d.store.end();
  return back === null ? { undone: cut.next.exposure.mode, restored: true } : { undone: cut.next.exposure.mode, restored: false, hop: back };
}

const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : typeof v === "string" ? v === "on" || v === "true" : fallback);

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

type ApplyDeps = {
  config: ReturnType<typeof configStore>;
  store: HostStore;
  apply(previous: HostState, next: HostState, commit: () => void): Promise<Applied>;
  /** An apply left unfinished (a rollback that failed too) is undone again before anything new is applied. */
  recover(): Promise<{ restored: boolean; hop?: string } | null>;
  /** The Exposure for a mode the owner picked (public: this host's public address; tailscale: its tailnet name); throws with the reason. */
  resolve(mode: string): Promise<Exposure>;
  alert(id: string, text: string): Promise<void>;
};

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
    const left = await d.recover();
    if (left && !left.restored) return failed(`an earlier settings change could not be undone (${left.hop ?? "unknown"}), so what the host runs is unknown: fix that and push again`);
    const cur = d.config.read();
    const previous = d.store.read();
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
    try {
      let exposure: Exposure;
      try {
        // A new front door renders the board's own address afresh too (a public address may have changed since).
        exposure = mode !== undefined ? await d.resolve(mode) : front && !isDeepStrictEqual(front, previous.front) && previous.exposure.mode !== "local" ? await d.resolve(previous.exposure.mode) : previous.exposure;
      } catch (e) {
        return failed(errText(e));
      }
      if (front && exposure.mode === "tailscale" && front.address === exposure.ip && front.port === boardPort(exposure)) return failed(`app_front ${front.address}:${front.port} is the board's own address (${exposure.name}:${front.port}): choose another port`);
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
      const next: HostState = { exposure, enabled, env, services, door, front };
      const commit = () => d.config.write({ auto_update: bool(c.auto_update, cur.auto_update), timezone: typeof c.timezone === "string" && c.timezone ? c.timezone : cur.timezone, deadman_url: typeof c.deadman_url === "string" && c.deadman_url ? c.deadman_url : null, foreign_enabled: enabled, foreign_env: env, module_services: services, module_door: door, front, telemetry: c.telemetry ?? cur.telemetry, revision: c.revision });
      if (sameHost(previous, next)) commit();
      else {
        // A revision that reports failed leaves neither new host state nor new settings.
        const r = await d.apply(previous, next, commit);
        if (!r.ok) {
          if (!isDeepStrictEqual(previous.exposure, next.exposure)) await d.alert(`exposure:${c.revision}`, `Switching to ${next.exposure.mode} failed (${r.hop}); the board stays on ${previous.exposure.mode}${r.restored ? "" : ", and it did not come back: run the installer again to repair access"}.`);
          else if (!r.restored) await d.alert(`settings:${c.revision}`, `A settings change failed (${r.hop}), and the previous settings did not come back: run the installer again to repair the host.`);
          return failed(r.hop);
        }
      }
      return { revision: c.revision, state: "applied" };
    } catch (e) {
      return failed(errText(e));
    }
  };
}
