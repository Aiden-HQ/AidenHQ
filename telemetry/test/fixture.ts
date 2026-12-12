// Valid batches of every kind, for the tests and the deployed receiver's end-to-end check (deploy/e2e.ts).
import { createHash } from "node:crypto";
import type { Batch, TelemetryEvent } from "../../core/src/kinds/telemetry.ts";

export const id = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);

export const env: Batch["env"] = { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 27, host_kind: "server", exposure: "public", install_age_days: 12, tz_offset_min: 240 };

/** The kernel's and the updater's events for one install on one UTC day (`day`, at noon). */
export function events(install: string, day: string): { kernel: TelemetryEvent[]; updater: TelemetryEvent[] } {
  const at = `${day}T12:00:00.000Z`;
  return {
    kernel: [
      { kind: "connection.transition", id: id(install, day, "t1"), at, connection: "github", module: "github", scope: "connection", from: "connected", to: "problem", reason: "http_5xx", down_s: null },
      { kind: "connection.transition", id: id(install, day, "t2"), at, connection: "github", module: "github", scope: "connection", from: "problem", to: "connected", reason: null, down_s: 420 },
      { kind: "upgrade.problem", id: id(install, day, "p1"), at, check: "runs", module: "github", subject: "github", run_end: "harness_failed" },
      { kind: "usage.daily", id: id(install, day, "u"), at, day, agents_enabled: 7, official_modules: ["github", "slack"], local_modules: 1, third_party_modules: 0, connections_connected: ["github"], custom_connected: 1, runs: 40, runs_failed: 3, tasks_created: 12, tasks_by_owner: 5, tasks_by_agent: 7, apps_enabled: 2, spend_band: "1-10" },
    ],
    updater: [
      { kind: "update.outcome", id: id(install, day, "o"), at, from: "core-2026.12.10", to: "core-2026.12.11", trigger: "night", outcome: "good", failed_step: null, error_class: null, rolled_back: false, phase_s: { verified: 3, pulled: 40, good: 5 }, dark_s: 18, killed_at_grace: false, dumped: true, migrated: true },
      { kind: "host.daily", id: id(install, day, "h"), at, day, running: "core-2026.12.11", latest_seen: "core-2026.12.11", auto_update: true, phase: "good", retry_pending: false },
    ],
  };
}

export function batch(install: string, producer: Batch["producer"], evs: TelemetryEvent[], o: { email?: string; sentAt?: string } = {}): Batch {
  return { v: 1, install_id: install, producer, release: "core-2026.12.11", sent_at: o.sentAt ?? new Date().toISOString(), env, ...(o.email ? { contact_email: o.email } : {}), events: evs };
}
