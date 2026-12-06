// The owner's host settings as the updater holds them (`config.json` beside state.json) and the one function that applies a push:
// a changed exposure goes through the verified switch (failure keeps the old mode and tells the owner once), a changed set of
// foreign-runtime modules re-renders compose and starts or stops only those services.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Config, ConfigResult } from "./api.ts";
import type { Exposure } from "./compose.ts";
import { switchExposure, type exposureStore, type ExposureOps } from "./exposure.ts";
import { writeWhole } from "./host.ts";

const Stored = z.object({
  auto_update: z.boolean(),
  timezone: z.string(),
  deadman_url: z.string().nullable(),
  foreign_enabled: z.array(z.string()),
  revision: z.string(),
});
export type StoredConfig = z.infer<typeof Stored>;
export const DEFAULTS: StoredConfig = { auto_update: true, timezone: "UTC", deadman_url: null, foreign_enabled: [], revision: "" };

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

export type ApplyDeps = {
  config: ReturnType<typeof configStore>;
  exposure: ReturnType<typeof exposureStore>;
  ops: ExposureOps;
  verify(e: Exposure): Promise<{ ok: true; url: string; notes: string[] } | { ok: false; hop: string }>;
  /** The Exposure for a mode the owner picked (public: this host's public address; tailscale: its tailnet name); throws with the reason. */
  resolve(mode: string, domain: string | undefined): Promise<Exposure>;
  /** Re-renders compose for these foreign-runtime modules and starts or stops only their services. */
  foreign(enabled: string[]): Promise<void>;
  alert(id: string, text: string): Promise<void>;
};

export function applyConfig(d: ApplyDeps): (c: Config) => Promise<ConfigResult> {
  return async (c) => {
    const failed = (detail: string): ConfigResult => ({ revision: c.revision, state: "failed", detail });
    const mode = typeof c.exposure === "string" ? c.exposure : "local";
    if (mode === "gateway") return failed("gateway runs on the hosted platform: it has no updater");
    const cur = d.config.read();
    try {
      let next: Exposure;
      try {
        next = await d.resolve(mode, typeof c.domain === "string" && c.domain ? c.domain : undefined);
      } catch (e) {
        return failed(e instanceof Error ? e.message : String(e));
      }
      const previous = d.exposure.read();
      if (!sameExposure(previous, next)) {
        const r = await switchExposure(d.ops, d.verify, d.exposure, previous, next);
        if (!r.ok) {
          await d.alert(`exposure:${c.revision}`, `Switching to ${next.mode} failed (${r.hop}); the board stays on ${previous.mode}${r.restored ? "" : ", and it did not come back: run the installer again to repair access"}.`);
          return failed(r.hop);
        }
      }
      const enabled = [...c.foreign_enabled].sort();
      if (JSON.stringify(enabled) !== JSON.stringify([...cur.foreign_enabled].sort())) await d.foreign(enabled);
      d.config.write({ auto_update: bool(c.auto_update, cur.auto_update), timezone: typeof c.timezone === "string" && c.timezone ? c.timezone : cur.timezone, deadman_url: typeof c.deadman_url === "string" && c.deadman_url ? c.deadman_url : null, foreign_enabled: enabled, revision: c.revision });
      return { revision: c.revision, state: "applied" };
    } catch (e) {
      return failed(e instanceof Error ? e.message : String(e));
    }
  };
}
