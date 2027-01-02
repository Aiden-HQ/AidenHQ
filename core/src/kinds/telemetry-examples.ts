// A valid example of every telemetry kind (telemetry.ts), for each producer allowed to send it. A new kind adds its example
// here (core/test/flows/telemetry-contract.test.ts fails until it does). The distro's release workflow posts these, built from
// the release's own contract, to the live receiver's dry-run endpoint before it cuts the release, and stops on any refusal.
import type { Batch, TelemetryEvent } from "./telemetry.ts";

type Producer = Batch["producer"];

// Fixed ids: an example is checked, never stored.
const id = (n: number) => n.toString(16).padStart(32, "0");

export const exampleEnv: Batch["env"] = { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 27, host_kind: "server", exposure: "public", install_age_days: 12, tz_offset_min: 240 };
/** A release-graduation install's host: the dry run sends the updater's examples under it, so a receiver that predates `test` fails the gate. */
const graduationEnv: Batch["env"] = { ...exampleEnv, host_kind: "test" };

/** Each producer's example events on one UTC day (`day`, YYYY-MM-DD, at noon). */
export function telemetryExamples(day: string): Record<Producer, TelemetryEvent[]> {
  const at = `${day}T12:00:00.000Z`;
  const hour = `${day}T11:00:00.000Z`;
  const buckets = (first: number) => [first, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  return {
    kernel: [
      { kind: "connection.transition", id: id(1), at, connection: "github", module: "github", scope: "connection", from: "connected", to: "problem", reason: "http_5xx", down_s: null, worked: true },
      { kind: "connection.transition", id: id(2), at, connection: "github", module: "github", scope: "connection", from: "problem", to: "connected", reason: null, down_s: 420, by: "itself", how: "check", cause: "http_5xx" },
      { kind: "upgrade.problem", id: id(3), at, check: "runs", module: "github", subject: "github", run_end: "harness_failed" },
      { kind: "usage.daily", id: id(4), at, day, agents_enabled: 7, official_modules: ["github", "slack"], local_modules: 1, third_party_modules: 0, connections_connected: ["github"], custom_connected: 1, runs: 40, runs_failed: 3, tasks_created: 12, tasks_by_owner: 5, tasks_by_agent: 7, apps_enabled: 2 },
      { kind: "telemetry.gap", id: id(5), at, lost: 2, pruned: false },
      { kind: "error.fingerprint", id: id(9), at, hour, origin: "server", component: "sources", name: "TypeError", code: "ECONNRESET", frames: ["core/src/sources/pass.ts:412"], fingerprint: "0123456789abcdef", count: 14 },
      { kind: "error.fingerprint", id: id(104), at, hour, origin: "server", component: "update loop", name: "Error", code: null, status: 500, source: "slack", frames: ["core/src/lifecycle/kernel.ts:300"], fingerprint: "a1b2c3d4e5f60718", count: 1 },
      { kind: "error.fingerprint", id: id(10), at, hour, origin: "board", component: "board", name: "TypeError", code: null, frames: ["assets/index-Bx9_k2.js:1:48211"], fingerprint: "fedcba9876543210", count: 2 },
      { kind: "board.health", id: id(13), at: hour, actions: [{ action: "home.load", outcomes: { ok: 40, failed: 1 }, ms: [30, 6, 3, 1, 1, 0, 0, 0] }, { action: "other", outcomes: { refused: 2 }, ms: [2, 0, 0, 0, 0, 0, 0, 0] }], live: { visible_s: 3_000, polling_s: 60, resets: 0, drops: 1 } },
      { kind: "kernel.liveness", id: id(11), at, hour, uptime_s: 86_000, wake_wait_s: 2, steps: { count: 21_000, overran: 1, max_ms: 5_200, buckets: buckets(20_996) }, loop_lag: { max_ms: 900, buckets: buckets(7_196) }, dead_events: { poison: 1 }, feeds: [{ source: "slack", scopes: 4, poll_age_s: null, poll_late_s: 40, finished: 40, failed: { rate_limited: 2 }, gaps: 0 }, { source: "custom", scopes: 1, poll_age_s: null, finished: 3, failed: {}, gaps: 0 }], db_bytes: 4_200_000_000, largest_tables: [{ table: "events.log", bytes: 1_100_000_000 }, { table: "src", bytes: 900_000_000 }], listen_ends: [{ source: "slack", reason: "worker_restarted", n: 2 }, { source: "custom", reason: "lease", n: 1 }], update_blocked: { to: "core-2026.12.12", reason: "review_refused", refused_as: "malicious" }, slept_s: 1_500, down_s: 40, refreshes: [{ connection: "slack", ok: 2, no_answer: 1, refused: { invalid_refresh_token: 1 } }] },
      {
        kind: "owner.daily", id: id(101), at, day,
        asks: { opened: 4, unanswered_15m: 1, answered: 3, wait_s: [1, 1, 0, 1, 0, 0, 0, 0, 0], via: { board: 2, slack: 1 } },
        approvals: { opened: 11, unanswered_15m: 2, approved: 8, rejected: 1, stale: 1, expired: 0, cancelled: 1, wait_s: [3, 4, 1, 1, 0, 0, 0, 0, 0], via: { board: 6, channel: 3 } },
        notices: { decision: { delivered: 10, unknown: 1 }, reply: { delivered: 5 } },
        replies: { slack: { messages: 3, replied: 2, unanswered_15m: 1, reply_s: [1, 0, 1, 0, 0, 0, 0, 0, 0], delivered: 2, delivery_unknown: 0 } },
        summons: { acknowledged: 6, unconfirmed_24h: 1 }, pages: { provider: 2, task_failed: 1 }, queued_over_24h: 0,
      },
      {
        kind: "work.daily", id: id(102), at, day,
        reopened: { owner: 1, agent: 2 }, writes: { delivered: 30, failed: 2, refused: 1 }, held: 11, routed_unreached: 1,
        review: { blocked: 1, escalated: 3, overridden: 2, upheld: 1 },
        routines: { filed: 24, late: 1, late_s: [0, 0, 1, 0, 0, 0, 0, 0, 0], skipped: { paused: 3, needs_connection: 2 } },
        stranded: { open: 2, age: [0, 1, 0, 1, 0, 0, 0], cycles: 0 }, estimates: { open: 1, age: [1, 0, 0, 0, 0, 0, 0], zeroed_7d: 0 },
        stops: { itself: { n: 2, s: [0, 1, 1, 0, 0, 0, 0, 0, 0] }, person: { n: 1, s: [0, 0, 0, 0, 0, 1, 0, 0, 0] }, retried: 1, continued: 0, open: 1, silent: [1, 1, 0, 0, 0], told: 1 },
      },
      { kind: "apps.daily", id: id(103), at, day, deploys: 3, healthy: 2, first_serves: 1, failures: { deploy_failed: 1, unhealthy: 1 }, outages: 1, recoveries: 1, recovery_s: [0, 0, 1, 0, 0, 0, 0, 0, 0] },
      { kind: "run.hourly", id: id(105), at, hour: `${day}T11:00:00.000Z`, agent: "chief-of-staff", harness: "codex", provider: "openrouter", model: "deepseek/deepseek-v4-flash", end: "no_reply", cause: "model_output", runs: 2, dur_s: [2, 0, 0, 0, 0, 0, 0, 0, 0, 0], steps: [2, 0, 0, 0, 0, 0, 0, 0] },
      { kind: "run.hourly", id: id(20), at, hour: `${day}T11:00:00.000Z`, agent: "chief-of-staff", harness: "codex", provider: "openrouter", model: "deepseek/deepseek-v4-flash", end: "done", runs: 9, dur_s: [1, 2, 3, 1, 1, 1, 0, 0, 0, 0], steps: [0, 1, 2, 3, 2, 1, 0, 0] },
      { kind: "model.hourly", id: id(21), at, hour: `${day}T11:00:00.000Z`, agent: "kernel", provider: "openrouter", model: "deepseek/deepseek-v4-flash", outcome: "transient", http_status: 502, calls: 3, latency_ms: [0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0], first_token_ms: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], tokens_in: 1200, tokens_cached: 800, tokens_out: 40, cost_usd: 0.002 },
      { kind: "tool.hourly", id: id(22), at, hour: `${day}T11:00:00.000Z`, connection: "github", access: "read", calls: 40, failed: 2, failures: { refused: 1, schema: 1 }, failed_tools: [{ tool: "list_issues", n: 2 }], ms: [5, 10, 12, 8, 3, 1, 0, 0, 0, 0, 0] },
      { kind: "setup.milestone", id: id(23), at, milestone: "first_model", after_s: 540 },
      { kind: "connection.transition", id: id(106), at, connection: "slack", module: "slack", scope: "connection", from: "needs_connect", to: "connected", reason: null, down_s: 5_400, by: "person", signin: "again", cause: "refresh_refused" },
      { kind: "connection.transition", id: id(107), at, connection: "slack", module: "slack", scope: "app", from: "connected", to: "needs_connect", reason: "app_outdated", down_s: null },
      { kind: "connection.transition", id: id(108), at, connection: "github", module: "github", scope: "need", from: "connected", to: "needs_connect", reason: "sso_required", down_s: null },
    ],
    updater: [
      { kind: "update.outcome", id: id(6), at, from: "core-2026.12.10", to: "core-2026.12.11", trigger: "night", outcome: "good", failed_step: null, error_class: null, rolled_back: false, phase_s: { verified: 3, pulled: 40, good: 5 }, dark_s: 18, killed_at_grace: false, dumped: true, migrated: true },
      { kind: "host.daily", id: id(7), at, day, running: "core-2026.12.11", latest_seen: "core-2026.12.11", auto_update: true, phase: "good", retry_pending: false },
      { kind: "telemetry.gap", id: id(8), at, lost: 1, pruned: false },
      { kind: "upgrade.problem", id: id(24), at, check: "box_network", module: "kernel", subject: null, run_end: null },
      { kind: "host.health", id: id(12), at: `${day}T11:40:00.000Z`, hour, disk_free_pct: 38, disk_free_gb: 180, disk_forecast_gb: 172, kernel_live: true, update: { phase: "migrated", phase_s: 120, overdue: false }, containers: [{ role: "kernel", running: true, restarts: 1, exit_code: null, oom_killed: false }, { role: "module", running: false, restarts: 4, exit_code: 137, oom_killed: true }], oom_kills: 1 },
      { kind: "host.usage", id: id(25), at: `${day}T11:40:00.000Z`, hour, window_s: 3600, vcpus: 8, mem_total_bytes: 16_000_000_000, agent_boxes: 2, roles: { postgres: { cpu_cores: 0.031, mem_bytes: 900_000_000 }, agent: { cpu_cores: 0.4, mem_bytes: 0 }, updater: { cpu_cores: null, mem_bytes: 70_000_000 } } },
    ],
  };
}

/** One batch per producer, as that producer would send its examples. */
export function exampleBatches(install: string, day: string, sentAt: string): Batch[] {
  const ex = telemetryExamples(day);
  return (["kernel", "updater"] as const).map((producer) => ({ v: 1, install_id: install, producer, release: "core-2026.12.11", sent_at: sentAt, env: producer === "updater" ? graduationEnv : exampleEnv, events: ex[producer] }));
}
