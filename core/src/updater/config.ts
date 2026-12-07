// The owner's host settings as the updater holds them (`config.json` beside state.json) and the one function that applies a push:
// a changed exposure goes through the verified switch (failure keeps the old mode and tells the owner once), a changed set of
// foreign-runtime modules re-renders compose and starts or stops only those services.
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import type { Config, ConfigResult } from "./api.ts";
import type { Exposure } from "./compose.ts";
import { publicIPv4Problem, switchExposure, type exposureStore, type ExposureOps } from "./exposure.ts";
import { writeWhole } from "./host.ts";

const Stored = z.object({
  auto_update: z.boolean(),
  timezone: z.string(),
  deadman_url: z.string().nullable(),
  foreign_enabled: z.array(z.string()),
  // The values of the settings the enabled official modules' services read, by module (what `foreign_settings` last placed).
  foreign_settings: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  // The module services the owner's settings last placed (identifiers): an unchanged list in a push is not a change.
  module_services: z.array(z.object({ module: z.string(), service: z.string() })).default([]),
  revision: z.string(),
});
export type StoredConfig = z.infer<typeof Stored>;
export const DEFAULTS: StoredConfig = { auto_update: true, timezone: "UTC", deadman_url: null, foreign_enabled: [], foreign_settings: {}, module_services: [], revision: "" };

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

// One stable order, so an unchanged push compares equal whatever order the kernel sent its keys in.
const sortedSettings = (s: Record<string, Record<string, string>>) => Object.fromEntries(Object.entries(s).sort(([a], [b]) => a.localeCompare(b)).map(([m, v]) => [m, Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))]));
const sameExposure = (a: Exposure, b: Exposure) => JSON.stringify(a) === JSON.stringify(b);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : typeof v === "string" ? v === "on" || v === "true" : fallback);

export type ApplyDeps = {
  config: ReturnType<typeof configStore>;
  exposure: ReturnType<typeof exposureStore>;
  ops: ExposureOps;
  verify(e: Exposure): Promise<{ ok: true; url: string; notes: string[] } | { ok: false; hop: string }>;
  /** The Exposure for a mode the owner picked (public: this host's public address; tailscale: its tailnet name); throws with the reason. */
  resolve(mode: string, domain: string | undefined): Promise<Exposure>;
  /** Re-renders compose for these foreign-runtime modules (and the settings their services read) and starts or stops only their services. */
  foreign(enabled: string[], settings: Record<string, Record<string, string>>): Promise<void>;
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
    const cur = d.config.read();
    // Placing a module's own containers is not built here: a push that changes that list is refused; the same list again (every push
    // carries it) is not a change, so unrelated settings still apply.
    const services = (c.module_services ?? []).map((s) => `${s.module}/${s.service}`).sort();
    if (JSON.stringify(services) !== JSON.stringify(cur.module_services.map((s) => `${s.module}/${s.service}`).sort())) return failed("module services are placed by the module host's own apply, which this updater does not run yet");
    try {
      let next: Exposure;
      try {
        next = mode === undefined ? d.exposure.read() : await d.resolve(mode, typeof c.domain === "string" && c.domain ? c.domain : undefined);
      } catch (e) {
        return failed(e instanceof Error ? e.message : String(e));
      }
      const previous = d.exposure.read();
      const enabled = [...c.foreign_enabled].sort();
      const settings = sortedSettings(c.foreign_settings ?? {});
      const changedForeign = JSON.stringify(enabled) !== JSON.stringify([...cur.foreign_enabled].sort()) || JSON.stringify(settings) !== JSON.stringify(sortedSettings(cur.foreign_settings));
      const stored: StoredConfig = { auto_update: bool(c.auto_update, cur.auto_update), timezone: typeof c.timezone === "string" && c.timezone ? c.timezone : cur.timezone, deadman_url: typeof c.deadman_url === "string" && c.deadman_url ? c.deadman_url : null, foreign_enabled: enabled, foreign_settings: settings, module_services: cur.module_services, revision: c.revision };
      // The foreign set first, the exposure switch next (it verifies a real route), and the settings last: a revision that reports
      // failed leaves neither a new route nor new settings, and a switch cut short is undone at the next start.
      if (changedForeign) await d.foreign(enabled, settings);
      if (!sameExposure(previous, next)) {
        const r = await switchExposure(d.ops, d.verify, d.exposure, previous, next);
        if (!r.ok) {
          if (changedForeign) await d.foreign([...cur.foreign_enabled].sort(), cur.foreign_settings).catch(() => undefined);
          await d.alert(`exposure:${c.revision}`, `Switching to ${next.mode} failed (${r.hop}); the board stays on ${previous.mode}${r.restored ? "" : ", and it did not come back: run the installer again to repair access"}.`);
          return failed(r.hop);
        }
      }
      d.config.write(stored);
      return { revision: c.revision, state: "applied" };
    } catch (e) {
      return failed(e instanceof Error ? e.message : String(e));
    }
  };
}
