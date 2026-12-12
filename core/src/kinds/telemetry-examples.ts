// A valid example of every telemetry kind (telemetry.ts), for each producer allowed to send it. A new kind adds its example
// here (core/test/flows/telemetry-contract.test.ts fails until it does). The distro's release workflow posts these, built from
// the release's own contract, to the live receiver's dry-run endpoint before it cuts the release, and stops on any refusal.
import type { Batch, TelemetryEvent } from "./telemetry.ts";

type Producer = Batch["producer"];

// Fixed ids: an example is checked, never stored.
const id = (n: number) => n.toString(16).padStart(32, "0");

export const exampleEnv: Batch["env"] = { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 27, host_kind: "server", exposure: "public", install_age_days: 12, tz_offset_min: 240 };

/** Each producer's example events on one UTC day (`day`, YYYY-MM-DD, at noon). */
export function telemetryExamples(day: string): Record<Producer, TelemetryEvent[]> {
  const at = `${day}T12:00:00.000Z`;
  return {
    kernel: [
      { kind: "connection.transition", id: id(1), at, connection: "github", module: "github", scope: "connection", from: "connected", to: "problem", reason: "http_5xx", down_s: null },
      { kind: "connection.transition", id: id(2), at, connection: "github", module: "github", scope: "connection", from: "problem", to: "connected", reason: null, down_s: 420 },
      { kind: "upgrade.problem", id: id(3), at, check: "runs", module: "github", subject: "github", run_end: "harness_failed" },
      { kind: "usage.daily", id: id(4), at, day, agents_enabled: 7, official_modules: ["github", "slack"], local_modules: 1, third_party_modules: 0, connections_connected: ["github"], custom_connected: 1, runs: 40, runs_failed: 3, tasks_created: 12, tasks_by_owner: 5, tasks_by_agent: 7, apps_enabled: 2, spend_band: "1-10" },
      { kind: "telemetry.gap", id: id(5), at, lost: 2, pruned: false },
      { kind: "run.hourly", id: id(20), at, hour: `${day}T11:00:00.000Z`, agent: "chief-of-staff", harness: "codex", provider: "openrouter", model: "deepseek/deepseek-v4-flash", end: "done", runs: 9, dur_s: [1, 2, 3, 1, 1, 1, 0, 0, 0, 0], steps: [0, 1, 2, 3, 2, 1, 0, 0] },
      { kind: "model.hourly", id: id(21), at, hour: `${day}T11:00:00.000Z`, agent: "kernel", provider: "openrouter", model: "deepseek/deepseek-v4-flash", outcome: "transient", http_status: 502, calls: 3, latency_ms: [0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0], first_token_ms: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], tokens_in: 1200, tokens_cached: 800, tokens_out: 40, cost_usd: 0.002 },
      { kind: "tool.hourly", id: id(22), at, hour: `${day}T11:00:00.000Z`, connection: "github", access: "read", calls: 40, failed: 2, failures: { refused: 1, schema: 1 }, ms: [5, 10, 12, 8, 3, 1, 0, 0, 0, 0, 0] },
      { kind: "setup.milestone", id: id(23), at, milestone: "first_model", after_s: 540 },
      { kind: "board.health", id: id(24), at: `${day}T11:00:00.000Z`, actions: [{ action: "task.load", outcomes: { ok: 12, failed: 1 }, ms: [3, 5, 2, 1, 1, 1, 0, 0] }], live: { visible_s: 3600, polling_s: 120, resets: 0, drops: 1 } },
    ],
    updater: [
      { kind: "update.outcome", id: id(6), at, from: "core-2026.12.10", to: "core-2026.12.11", trigger: "night", outcome: "good", failed_step: null, error_class: null, rolled_back: false, phase_s: { verified: 3, pulled: 40, good: 5 }, dark_s: 18, killed_at_grace: false, dumped: true, migrated: true },
      { kind: "host.daily", id: id(7), at, day, running: "core-2026.12.11", latest_seen: "core-2026.12.11", auto_update: true, phase: "good", retry_pending: false },
      { kind: "telemetry.gap", id: id(8), at, lost: 1, pruned: false },
    ],
  };
}

/** One batch per producer, as that producer would send its examples. */
export function exampleBatches(install: string, day: string, sentAt: string): Batch[] {
  const ex = telemetryExamples(day);
  return (["kernel", "updater"] as const).map((producer) => ({ v: 1, install_id: install, producer, release: "core-2026.12.11", sent_at: sentAt, env: exampleEnv, events: ex[producer] }));
}
