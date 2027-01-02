// Product telemetry's contract: exactly what an install may send (docs/operations/telemetry.md). Shared by the producers (the
// updater, the kernel) and the receiver (the private Aiden-HQ/aidenhq-telemetry vendors this file at a pinned commit): zod only,
// no I/O. Every field is an enum, a number, a boolean or a bounded pattern: nothing here can carry free text, and every object is
// strict, so a field that is not listed can't be sent.
import { z } from "zod";

export const MAX_EVENTS = 500;
export const MAX_BYTES = 262_144;

export const Release = z.string().regex(/^core-\d{4}\.\d{1,2}\.\d{1,2}(\.\d+)?$|^dev-[0-9a-f]{12}$/);
/** An official module's or connection's shipped name; the producer checks the tier before it names one. */
const OfficialName = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const ToolName = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const EventId = z.string().regex(/^[0-9a-f]{32}$/);
/** A UTC day. */
export const Day = z.iso.date();
const At = z.iso.datetime();
const Count = z.number().int().min(0).max(10_000_000);
const Seconds = z.number().int().min(0).max(86_400 * 366);

const Producer = z.enum(["kernel", "updater"]);
export const Status = z.enum(["connected", "needs_connect", "problem", "disabled"]);
/**
 * Why a connection's status moved: a literal the producer picks at the call site, never parsed from text. Our own doing:
 * `release_changed` (an update moved where its saved sign-in may go), `scopes_added` (the release asks for access the saved sign-in
 * lacked), `app_outdated` (an agent's own app needs a reinstall) and `module_down` (its module did not load or hangs).
 */
export type Reason = z.infer<typeof Reason>;
export const Reason = z.enum([
  "unauthorized", "unavailable", "timeout", "http_5xx", "http_429", "refresh_refused", "no_refresh_token", "parse_error", "owner", "app_changed", "module_refused", "unknown",
  "release_changed", "scopes_added", "app_outdated", "module_down", "check_failed", "sso_required", "org_approval", "app_access",
]);
// The updater's in-flight phases (core/src/updater/decide.ts `InFlight`); the updater producer pins them equal in its tests.
export const InFlightPhase = z.enum(["verified", "preflight", "pulled", "draining", "stopped", "dumped", "migrated", "started", "prepared", "reopening", "rollback", "restored", "reverting"]);
export const Phase = z.union([InFlightPhase, z.enum(["good", "failed", "failed_forward", "failed_hard", "none"])]);
const ErrorClass = z.enum(["timeout", "disk", "network", "docker", "migrate", "health", "other"]);
/** Which of the kernel's after-update checks found an upgrade problem (core/src/lifecycle/problems.ts); `box_network`: the updater's
 *  probe after an install or update found the launcher's listeners unreachable from the box network or the kernel (a host firewall). */
const ProblemCheck = z.enum(["module", "settings", "connection", "schedule", "runs", "box_network"]);
/** How a run that counts as a problem ended: refusal codes are folded into `refused`, so no code text leaves. */
const RunEnd = z.enum(["failed", "harness_failed", "refused"]);
const SpendBand = z.enum(["0", "lt1", "1-10", "10-50", "50-200", "gt200"]);

const HostEnv = z.strictObject({
  os: z.enum(["ubuntu", "debian", "other"]),
  os_major: z.number().int().min(0).max(99).nullable(),
  arch: z.enum(["amd64", "arm64", "other"]),
  docker_major: z.number().int().min(0).max(999).nullable(),
  // `test`: a release-graduation install (the harness sets AIDENHQ_HOST_KIND=test), kept out of user counts.
  host_kind: z.enum(["server", "mac-vm", "test"]),
  exposure: z.enum(["public", "tailscale", "local", "gateway"]).nullable(),
  install_age_days: z.number().int().min(0).max(36_500),
  tz_offset_min: z.number().int().min(-720).max(840),
});
type HostEnv = z.infer<typeof HostEnv>;

// Common to every event: a stable id (resends dedupe on it), when it happened, and the release it happened under when that
// differs from the batch's (a backlog sent after an update).
const base = { id: EventId, at: At, release: Release.optional() };

const UpdateOutcome = z.strictObject({
  ...base,
  kind: z.literal("update.outcome"),
  from: Release.nullable(),
  to: Release,
  trigger: z.enum(["night", "update_now", "install", "cli"]),
  outcome: z.enum(["good", "failed", "failed_forward", "failed_hard"]),
  failed_step: InFlightPhase.nullable(),
  error_class: ErrorClass.nullable(),
  rolled_back: z.boolean(),
  phase_s: z.partialRecord(z.union([InFlightPhase, z.literal("good")]), Seconds),
  dark_s: Seconds.nullable(),
  killed_at_grace: z.boolean(),
  dumped: z.boolean(),
  migrated: z.boolean(),
});
const HostDaily = z.strictObject({
  ...base,
  kind: z.literal("host.daily"),
  day: Day,
  running: Release.nullable(),
  latest_seen: Release.nullable(),
  auto_update: z.boolean(),
  phase: Phase,
  retry_pending: z.boolean(),
});
export const HealedBy = z.enum(["check", "call", "module"]);
export type HealedBy = z.infer<typeof HealedBy>;
const ConnectionTransition = z.strictObject({
  ...base,
  kind: z.literal("connection.transition"),
  connection: z.union([OfficialName, z.literal("custom")]),
  module: z.union([OfficialName, z.literal("custom")]),
  // `account`: one account of a multi-account connection moved (a secondary account's refresh refused), never which one. `app`: an
  // agent's own app, `need`: one part of it (an organization's sign-on) asked for the owner; the connection itself may stay connected.
  scope: z.enum(["connection", "account", "app", "need"]),
  from: Status.nullable(),
  to: Status,
  reason: Reason.nullable(),
  down_s: Seconds.nullable(),
  // With `to: connected`, and absent from releases before they were sent. Who ended it, as the action recorded it: a `person` who
  // signed in, or `itself` (a refresh, a retry, a check, a module back); absent too when what ended it was not seen (a need, an app).
  by: z.enum(["person", "itself"]).optional(),
  // A person finished a sign-in: the connection's first, or one over an earlier one. `from: connected` is one that still worked.
  signin: z.enum(["first", "again"]).optional(),
  // With `by: itself`, what brought it back: a check the kernel made, the next real call, or its module loading again.
  how: HealedBy.optional(),
  // Why it was not connected until now, or why a working one had to be signed in again; null when nothing recorded says.
  cause: Reason.nullable().optional(),
  // With any other `to`: whether it had ever worked. One never connected is set-up, not a lost connection.
  worked: z.boolean().optional(),
});
const UpgradeProblem = z.strictObject({
  ...base,
  kind: z.literal("upgrade.problem"),
  check: ProblemCheck,
  module: z.union([OfficialName, z.literal("kernel")]),
  // The official module, connection or routine owner the check names; `local` for one that is not official.
  subject: z.union([OfficialName, z.literal("local")]).nullable(),
  run_end: RunEnd.nullable(),
});
const UsageDaily = z.strictObject({
  ...base,
  kind: z.literal("usage.daily"),
  day: Day,
  agents_enabled: Count,
  official_modules: z.array(OfficialName).max(200),
  local_modules: Count,
  third_party_modules: Count,
  connections_connected: z.array(OfficialName).max(200),
  custom_connected: Count,
  runs: Count,
  runs_failed: Count,
  tasks_created: Count,
  tasks_by_owner: Count,
  tasks_by_agent: Count,
  apps_enabled: Count,
  // Superseded by the spend ledger's model rollup (`model.hourly`); accepted while older releases still send it.
  spend_band: SpendBand.optional(),
  // Activation: modules turned on this day by their tier, and how many of them are recipes.
  modules_on: z.strictObject({ official: Count, local: Count, third_party: Count, recipes: Count }).optional(),
});
const Gap = z.strictObject({
  ...base,
  kind: z.literal("telemetry.gap"),
  // Events the producer knows it dropped, and whether the kernel's event log was pruned past its cursor.
  lost: Count,
  pruned: z.boolean(),
});

// Phase 2: error fingerprints and kernel liveness, each counted over one UTC hour; host health, one reading taken in each hour (at `at`).
/** The start of a UTC hour. */
export const Hour = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/);
const Ms = z.number().int().min(0).max(86_400_000);
const Bytes = z.number().int().min(0).max(1e15);
/** Each kernel component that logs an error (the literal at its `log("error", …)` call sites; a test pins the list); any other is `other`. */
export const Component = z.enum([
  "agent mcp", "app request", "apps", "board", "board sse", "box call", "connections", "consumer", "credentials", "delivery health", "engine", "executor", "host", "http", "identity", "jobs", "kernel", "kube", "launcher", "lifecycle", "loop", "metrics", "modhost", "modules", "notify", "ops", "owner MCP", "policy", "runners", "runtime", "sandbox", "sandbox gateway", "scheduler", "search", "settings", "setup", "signin", "sources", "spend", "store", "tasks", "telemetry", "unarmed", "update loop", "updater", "upgrade check", "work", "writes", "other",
]);
/** The thrown value's class, from the runtime's and our libraries' own names; anything else is `other`, and `none` for an error line that carried no thrown value. */
export const ErrorName = z.enum(["none", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "AggregateError", "AbortError", "TimeoutError", "DOMException", "ZodError", "DatabaseError", "ModelError", "other"]);
/** System and network error codes the runtime sets (a fixed list), or a Postgres SQLSTATE; never a code a vendor or module chose. */
export const Errno = z.enum([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "EADDRINUSE", "ENOENT", "EACCES", "EPERM", "EEXIST", "EISDIR", "ENOTDIR", "ENOTEMPTY", "EBUSY", "EROFS", "ENOSPC", "EMFILE", "ENFILE", "ENOMEM", "EINVAL",
  "ABORT_ERR", "ConnectionRefused", "ConnectionClosed", "FailedToOpenSocket", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID",
]);
export const SqlState = z.string().regex(/^[0-9A-Z]{5}$/);
/**
 * One stack frame of shipped code: a kernel file relative to the release's `core/` folder with its line, or a Board bundle file with
 * its line and column (the bundle is minified, so the column is what tells two frames apart). Never a host path or a URL.
 */
export const Frame = z.string().regex(/^(core\/(src|bin|modules|launcher|sdk)(\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}){1,8}\.(ts|tsx|js|mjs):\d{1,7}|assets\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.js:\d{1,7}:\d{1,7})$/);
/** Why a source's ingest pass failed, as the pass decided it (sources/decide.ts), never read from its error text. */
export const IngestFailure = z.enum(["error", "rate_limited", "auth", "walk", "overran"]);
export type IngestFailure = z.infer<typeof IngestFailure>;
/** Events no reader acts on, by their disposition (the fleet's `dead_events`). */
const DeadOutcome = z.enum(["poison", "window_expired", "refused", "invalid_item", "too_large"]);
/** The kernel tables that grow, by name (a literal list); a source's table is `src`, anything else `other`. */
export const TableName = z.enum([
  "events.log", "events.keys", "core.attempts", "core.tasks", "core.comments", "core.inputs", "core.spend", "core.tool_calls", "core.tool_use", "core.model_outputs", "core.memory", "core.dispositions", "core.effects", "core.writes", "core.write_ops", "core.task_search", "core.app_access_log", "core.sandboxes", "core.sandbox_inputs", "core.notices", "core.attachments", "core.staged_files", "core.contexts", "core.revisions", "core.revision_changes", "src_meta.ingest_run", "src", "other",
]);
/** Upper bounds (ms) of the latency buckets, the last open-ended: counts per bucket sum across installs into fleet percentiles. */
export const LATENCY_BUCKETS_MS = [10, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000] as const;
const LivenessBuckets = z.array(Count).length(LATENCY_BUCKETS_MS.length + 1);
/** An AidenHQ container by its role: the release's own services by name, a module's or an app's only as that. */
export const ContainerRole = z.enum(["postgres", "kernel", "caddy", "launcher", "gate", "front", "module", "app"]);
/**
 * What `host.usage` splits AidenHQ's CPU and memory into: the container roles, the launcher's boxes (`agent`: sessions and checks,
 * `job`: module jobs and security scans, `runner`: CI runners, `claude`: the Claude plan's standing box), the updater's unit and
 * Docker's (dockerd and containerd).
 */
export const UsageRole = z.enum([...ContainerRole.options, "agent", "job", "runner", "claude", "updater", "docker"]);

/** A source an official module declares, by its shipped name (the SDK's source grammar). */
const SourceName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);

const ErrorFingerprint = z.strictObject({
  ...base,
  kind: z.literal("error.fingerprint"),
  hour: Hour,
  origin: z.enum(["server", "board"]),
  component: Component,
  name: ErrorName,
  code: z.union([Errno, SqlState]).nullable(),
  // The HTTP status the error carried (or its cause), when it had one; absent from releases before it was sent.
  status: z.number().int().min(100).max(599).nullable().optional(),
  // The source whose call failed, when one did.
  source: z.union([SourceName, z.literal("custom")]).optional(),
  frames: z.array(Frame).max(5),
  // sha256 of origin, component, name, code and frames: the same failure on any install has the same one.
  fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
  count: Count,
});
/** How a held vendor connection (a source's `listen`) ended: its worker restarted, its lease was lost or not renewed in time, the
 *  call ran out of time, a new revision replaced its worker (planned), or it failed. */
export const ListenEnd = z.enum(["worker_restarted", "lease", "timeout", "replaced", "failed"]);
export type ListenEnd = z.infer<typeof ListenEnd>;
/** Why the automatic update did not start a waiting release (a routine wait for the night window is not one). */
export const UpdateBlock = z.enum(["manual_upgrade", "review_refused", "updater_refused", "retry_requires_owner"]);
export type UpdateBlock = z.infer<typeof UpdateBlock>;
/** What the AI review of an update refused it as (the SDK's `MALICE_CODES`; pinned equal in the kernel's tests). */
export const ReviewRefusal = z.enum(["malicious", "secret_exfiltration", "prompt_injection"]);
export type ReviewRefusal = z.infer<typeof ReviewRefusal>;
const Feed = z.strictObject({
  source: z.union([SourceName, z.literal("custom")]),
  scopes: Count,
  // Superseded by `poll_late_s`: it counted scopes no longer polled. Null from releases that send that one.
  poll_age_s: Seconds.nullable(),
  // How long past its next planned poll the latest scope is, at the hour's end (null: none is due).
  poll_late_s: Seconds.nullable().optional(),
  finished: Count,
  failed: z.partialRecord(IngestFailure, Count),
  gaps: Count,
});
/** The codes a vendor refuses to renew a sign-in with: OAuth's own, Slack's, GitHub's and OpenAI's names for them, or `other`. */
export const RefreshRefusal = z.enum([
  "invalid_grant", "invalid_client", "unauthorized_client", "invalid_client_id", "bad_client_secret", "incorrect_client_credentials", "invalid_refresh_token", "bad_refresh_token",
  "invalid_token", "invalid_request", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated", "other",
]);
export type RefreshRefusal = z.infer<typeof RefreshRefusal>;
const KernelLiveness = z.strictObject({
  ...base,
  kind: z.literal("kernel.liveness"),
  hour: Hour,
  uptime_s: Seconds,
  // The longest a due timed wake waited to fire, sampled each minute (null: none was due).
  wake_wait_s: Seconds.nullable(),
  // The scheduler's steps and the event loop's lag (a timer's drift, sampled twice a second), as bucket counts and the worst.
  steps: z.strictObject({ count: Count, overran: Count, max_ms: Ms, buckets: LivenessBuckets }),
  loop_lag: z.strictObject({ max_ms: Ms, buckets: LivenessBuckets }),
  dead_events: z.partialRecord(DeadOutcome, Count),
  feeds: z.array(Feed).max(100),
  db_bytes: Bytes.nullable(),
  largest_tables: z.array(z.strictObject({ table: TableName, bytes: Bytes })).max(3),
  // Listeners that ended without being asked to, per source and way; absent from releases before it was sent.
  listen_ends: z.array(z.strictObject({ source: z.union([SourceName, z.literal("custom")]), reason: ListenEnd, n: Count })).max(100).optional(),
  // The waiting release the automatic update did not start in this hour, and why.
  update_blocked: z.strictObject({ to: Release, reason: UpdateBlock, refused_as: ReviewRefusal.optional() }).optional(),
  // Saved sign-ins renewed with the vendor this hour, per connection: renewed, no usable answer, or refused per code.
  refreshes: z.array(z.strictObject({ connection: z.union([OfficialName, z.literal("custom")]), ok: Count, no_answer: Count, refused: z.partialRecord(RefreshRefusal, Count) })).max(100).optional(),
  // Seconds the host slept, and seconds no kernel ran (a restart, an update, a host that was off), each counted whole in the hour it
  // ended: a sleep over several hours has no other row. Absent from releases before they were sent.
  slept_s: Seconds.optional(),
  down_s: Seconds.optional(),
});
const HostHealth = z.strictObject({
  ...base,
  kind: z.literal("host.health"),
  hour: Hour,
  disk_free_pct: z.number().int().min(0).max(100),
  disk_free_gb: z.number().int().min(0).max(1_000_000),
  // Free space 24 h from now on the last 6 h's trend (negative: full before then); null until 6 h of samples.
  disk_forecast_gb: z.number().int().min(-1_000_000).max(1_000_000).nullable(),
  // The updater's own probe of the kernel's /live: a kernel that answers it still sends its own liveness.
  kernel_live: z.boolean(),
  // An update in flight: its phase, how long it has been there, and whether that is past the phase's deadline (a stalled update).
  update: z.strictObject({ phase: z.union([InFlightPhase, z.literal("good")]), phase_s: Seconds, overdue: z.boolean() }).nullable(),
  containers: z.array(z.strictObject({ role: ContainerRole, running: z.boolean(), restarts: Count, exit_code: z.number().int().min(0).max(255).nullable(), oom_killed: z.boolean() })).max(100),
  // The host kernel's out-of-memory kills since boot (/proc/vmstat), null where unreadable.
  oom_kills: Count.nullable(),
});

// AidenHQ's own CPU and memory, one reading taken in each hour (at `at`), never the whole system's.
const HostUsage = z.strictObject({
  ...base,
  kind: z.literal("host.usage"),
  hour: Hour,
  // The seconds before `at` the CPU averages and `agent_boxes` cover (since the previous reading); null when there is none to
  // measure from (the first reading, a reboot, a gap) or the journal can't be read.
  window_s: Seconds.nullable(),
  // The machine's size.
  vcpus: z.number().int().min(1).max(4096).nullable(),
  mem_total_bytes: Bytes.nullable(),
  // Agent boxes that ran at any time in the window.
  agent_boxes: Count.nullable(),
  // Per role that ran: average CPU cores over the window, and the bytes held at `at` without reclaimable file cache.
  roles: z.partialRecord(UsageRole, z.strictObject({ cpu_cores: z.number().min(0).max(4096).nullable(), mem_bytes: Bytes.nullable() })),
});

// The Board's own health over one UTC hour (`at` is the hour's start): a fixed catalogue of meaningful actions, each as outcome
// counts and latency buckets that add up across installs, and how the live-update stream fared while the Board was visible.
/** The Board actions timed: the browser names one from this list (web/src/board-health.ts), the kernel maps any other to `other`. */
export const BOARD_ACTIONS = ["home.load", "task.load", "search", "task.create", "task.comment", "task.close", "chat.send", "approval.decide", "connection.connect", "setting.save", "other"] as const;
export const BoardAction = z.enum(BOARD_ACTIONS);
export type BoardAction = z.infer<typeof BoardAction>;
/** How an action ended: answered, refused (any 4xx), failed (a 5xx or an unreadable answer), or no answer (dropped or timed out). */
export const BoardOutcome = z.enum(["ok", "refused", "failed", "no_answer"]);
/** Latency bucket upper bounds in ms; the last bucket is everything slower. */
export const LATENCY_MS = [100, 250, 500, 1000, 2500, 5000, 10_000] as const;
const Buckets = z.array(Count).length(LATENCY_MS.length + 1);
export const BoardLive = z.strictObject({
  // Seconds the Board was visible, and of those, how many it ran on the 60 s polling fallback (no live stream heard).
  visible_s: Seconds,
  polling_s: Seconds,
  // Stream resets (the log moved past what it could replay) and drops (the browser saw the stream fail).
  resets: Count,
  drops: Count,
});
export const BoardActionCounts = z.strictObject({ action: BoardAction, outcomes: z.partialRecord(BoardOutcome, Count), ms: Buckets });
const BoardHealth = z.strictObject({
  ...base,
  kind: z.literal("board.health"),
  actions: z.array(BoardActionCounts).max(BOARD_ACTIONS.length),
  live: BoardLive,
});

// Owner interactions, work quality and apps: one event per kind per closed UTC day, computed on the install from its own rows and
// log, carrying fixed codes, counts and bucketed times only. An episode counts in the day it settled (answered, recovered), so a
// closed day's numbers never change; `stranded` and `estimates` are a snapshot taken when the newest day is sent.
/**
 * Fixed bucket bounds (upper, inclusive; one more bucket holds everything above the last): an event carries counts per bucket,
 * never a percentile, so the receiver merges any set of days and installs into one distribution.
 */
const CountBuckets = (bounds: readonly number[]) => z.array(Count).length(bounds.length + 1);
/** Seconds the owner took to answer, or an agent to reply: 1 min, 5 min, 15 min, 30 min, 1 h, 4 h, 12 h, 1 day. */
export const WAIT_BUCKETS = [60, 300, 900, 1_800, 3_600, 14_400, 43_200, 86_400] as const;
/** How old something left open is, in seconds: 1 h, 6 h, 1 day, 3 days, 7 days, 30 days. */
export const AGE_BUCKETS = [3_600, 21_600, 86_400, 259_200, 604_800, 2_592_000] as const;
/** Where the owner spoke or answered: the Board (and the owner's MCP), Slack, Telegram, or another channel. */
export const OwnerChannel = z.enum(["board", "slack", "telegram", "other"]);
/** Why a routine's slots passed without a task (core/src/work/scheduler.ts picks one where it decides). */
export const RoutineSkip = z.enum(["still_active", "no_open_work", "check_empty", "paused", "agent_disabled", "needs_connection", "other"]);
export type SkipCode = Exclude<z.infer<typeof RoutineSkip>, "other">;
export const NoticeKind = z.enum(["decision", "done", "info", "alert", "report", "reply"]);
export const NoticeState = z.enum(["queued", "delivered", "unknown", "muted", "duplicate", "digest", "digested"]);
const WriteEnd = z.enum(["delivered", "failed", "unknown", "refused", "cancelled"]);
const ByWhom = z.enum(["owner", "agent", "system"]);
/** How an app's deploy or run failed, as the apps platform names it; `other` for any kind it adds later. */
const AppFailure = z.enum(["deploy_failed", "rollback_failed", "build_failed", "unhealthy", "exited", "other"]);
/** What a delivered alert or decision was about, read from its producer's key. */
export const NoticeCause = z.enum(["spend_limit", "provider", "task_failed", "incident", "connection", "update", "write", "agent", "other"]);
export type NoticeCause = z.infer<typeof NoticeCause>;
const Asks = z.strictObject({
  opened: Count,
  // Opened episodes with no answer 15 minutes in (counted in the day the 15 minutes ran out).
  unanswered_15m: Count,
  answered: Count,
  // Per WAIT_BUCKETS: how long the answered ones waited.
  wait_s: CountBuckets(WAIT_BUCKETS),
  via: z.partialRecord(OwnerChannel, Count),
});
const Approvals = z.strictObject({
  opened: Count,
  unanswered_15m: Count,
  approved: Count,
  rejected: Count,
  // Rejects that cleared a stale or duplicate card: never the owner's veto, and not in `wait_s`.
  stale: Count,
  expired: Count,
  cancelled: Count,
  wait_s: CountBuckets(WAIT_BUCKETS),
  via: z.partialRecord(z.enum(["board", "mcp", "device", "channel"]), Count),
});
const Replies = z.strictObject({
  // The owner's messages in a chat, and the ones an agent answered (a reply recorded).
  messages: Count,
  replied: Count,
  unanswered_15m: Count,
  reply_s: CountBuckets(WAIT_BUCKETS),
  // Of the replies on Slack or Telegram: the channel confirmed delivery, or could not say.
  delivered: Count,
  delivery_unknown: Count,
});
const OwnerDaily = z.strictObject({
  ...base,
  kind: z.literal("owner.daily"),
  day: Day,
  asks: Asks,
  approvals: Approvals,
  // Notices made the day before `day`, by kind and how their delivery settled (a day on, every retry has ended).
  notices: z.partialRecord(NoticeKind, z.partialRecord(NoticeState, Count)),
  replies: z.partialRecord(OwnerChannel, Replies),
  // Summons the kernel acknowledged whose 24 hours ran out this day, and those of them with no answer seen. Absent (like the two
  // below) from releases before it was sent.
  summons: z.strictObject({ acknowledged: Count, unconfirmed_24h: Count }).optional(),
  // Alerts and decisions delivered this day, by cause.
  pages: z.partialRecord(NoticeCause, Count).optional(),
  // Alerts, decisions and reports still undelivered after 24 hours; with the newest day only.
  queued_over_24h: Count.optional(),
});
/** The automatic retries told apart in `work.daily.stops.silent`. */
export const SILENT_TRIES = 5;
/** Stopped work that ended one way, and per WAIT_BUCKETS how long after its first failure. */
const StopsEnded = z.strictObject({ n: Count, s: CountBuckets(WAIT_BUCKETS) });
const WorkDaily = z.strictObject({
  ...base,
  kind: z.literal("work.daily"),
  day: Day,
  reopened: z.partialRecord(ByWhom, Count),
  writes: z.partialRecord(WriteEnd, Count),
  // Writes held for the owner's decision, and the first legs of a routed send that couldn't reach (the route went on to its next).
  held: Count,
  routed_unreached: Count,
  // The AI reviewer refused a write, or escalated it to the owner, who then approved (`overridden`) or rejected (`upheld`) it.
  review: z.strictObject({ blocked: Count, escalated: Count, overridden: Count, upheld: Count }),
  routines: z.strictObject({ filed: Count, late: Count, late_s: CountBuckets(WAIT_BUCKETS), skipped: z.partialRecord(RoutineSkip, Count) }),
  // Open tasks an enabled agent holds with nothing armed (no run, wake or reachable dependency), by age; blocker rings.
  stranded: z.strictObject({ open: Count, age: CountBuckets(AGE_BUCKETS), cycles: Count }).nullable(),
  // Model calls the spend ledger hasn't priced yet, by age, and the ones it zeroed in the last 7 days when no price could be had.
  estimates: z.strictObject({ open: Count, age: CountBuckets(AGE_BUCKETS), zeroed_7d: Count }).nullable(),
  // Work whose run failed and that ended this day: by itself, or by a person who pressed Retry (`retried`), wrote on the stopped task
  // (`continued`) or closed it. `open`: tasks stopped now until somebody acts, with the newest day only. `silent`: of `itself`, those an
  // automatic retry finished before anybody was told, by which try (the last: the fifth or later). `told`: those the owner was told of.
  stops: z.strictObject({ itself: StopsEnded, person: StopsEnded, retried: Count, continued: Count, open: Count.nullable(), silent: z.array(Count).length(SILENT_TRIES).optional(), told: Count.optional() }).optional(),
});
const AppsDaily = z.strictObject({
  ...base,
  kind: z.literal("apps.daily"),
  day: Day,
  deploys: Count,
  healthy: Count,
  // New apps serving healthy for the first time: the end of the build funnel.
  first_serves: Count,
  failures: z.partialRecord(AppFailure, Count),
  // Serving apps that went down, the outages that ended, and per WAIT_BUCKETS how long those were down.
  outages: Count,
  recoveries: Count,
  recovery_s: CountBuckets(WAIT_BUCKETS),
});

// Runs, model calls, tool calls and the setup funnel (the kernel's): hourly aggregates over closed UTC hours, never one event per
// call, and a once-only setup milestone. Every dimension is a literal the kernel records at the call site.
const Tokens = z.number().int().min(0).max(1e12);
/**
 * Fixed bucket bounds (upper, inclusive; one more bucket holds everything above the last): an hourly event carries counts per
 * bucket, never a percentile, so the receiver merges any set of hours and installs into one distribution.
 */
export const MS_BUCKETS = [100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 120_000] as const;
export const S_BUCKETS = [10, 30, 60, 120, 300, 600, 1_200, 1_800, 3_600] as const;
export const STEP_BUCKETS = [1, 2, 5, 10, 20, 50, 100] as const;
/** The model providers (core/src/models/types.ts `PROVIDER_IDS`; pinned equal in the kernel's tests). */
export const ModelProvider = z.enum(["openrouter", "chatgpt", "claude"]);
/** A model id as the gateway used it (one the vendor billed a generation for, or a catalog lists; an alias without its `~`); `other` otherwise. */
const ModelId = z.union([z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/), z.literal("other")]);
/** Whose work it was: an agent an official module ships (its key), `custom` (any other agent) or `kernel` (no agent's run). */
const AgentRole = z.union([OfficialName, z.literal("custom"), z.literal("kernel")]);
/** How a model call came to: `ok`, or its `ModelErrorKind` (core/src/models/types.ts; pinned equal in the kernel's tests). */
export const ModelOutcome = z.enum(["ok", "quota", "auth", "request", "model_unavailable", "transient", "ambiguous", "other"]);
/** How a run ended, as the kernel recorded it where the run ended (never read from its text); `failed`: a failure with no code. */
export const RunEndCode = z.enum([
  "done", "superseded", "refused", "spend_limit", "stale_authority", "agent_off", "untrusted_plan", "task_limit", "engine_retries", "error",
  "no_start", "provider", "text_as_call", "no_call", "tool_loop", "tools_failing", "no_progress", "fault", "timeout", "harness_failed",
  "no_computer", "signed_out", "untrusted", "lost", "stopped", "no_reply", "failed", "retry_later", "listener_unreachable",
]);
export type RunEndCode = z.infer<typeof RunEndCode>;
/**
 * Why a run that did not finish failed, derived in code from the attempt's end code and the model gateway's last call for it (never
 * from text): the provider refused the key, the account is out of credit, rate-limited, or errored; our spend cap; the box would
 * not start or its tools never answered; the progress judge stopped it; it timed out; the harness exited; the model answered with
 * nothing usable (no reply, no call, a call written as text); anything else.
 */
export const RunCause = z.enum(["model_auth", "model_credit", "model_rate", "model_error", "model_output", "spend_limit", "box_start", "tools_unreachable", "stalled", "timeout", "harness_exit", "other"]);
export type RunCause = z.infer<typeof RunCause>;
/** Why a tool call failed, set where it was answered: not offered, bad arguments, a repeat refused, the call threw, the tool said no. */
export const ToolFailure = z.enum(["unknown_tool", "schema", "repeated", "failed", "refused"]);
export type ToolFailure = z.infer<typeof ToolFailure>;
export const Milestone = z.enum(["onboarded", "first_model", "first_connection", "first_run"]);

const RunHourly = z.strictObject({
  ...base,
  kind: z.literal("run.hourly"),
  hour: Hour,
  agent: AgentRole,
  harness: z.enum(["codex", "claude", "none"]),
  provider: ModelProvider.nullable(),
  model: ModelId.nullable(),
  end: RunEndCode,
  // Why a run that failed failed; null for one that finished, absent from releases before it was sent.
  cause: RunCause.nullable().optional(),
  runs: Count,
  // Per S_BUCKETS: how long the runs took; per STEP_BUCKETS: how many model calls each made.
  dur_s: CountBuckets(S_BUCKETS),
  steps: CountBuckets(STEP_BUCKETS),
});
// The spend ledger's one rollup: calls, tokens, cost and latency per provider, public model, agent role and outcome.
const ModelHourly = z.strictObject({
  ...base,
  kind: z.literal("model.hourly"),
  hour: Hour,
  agent: AgentRole,
  provider: ModelProvider.nullable(),
  model: ModelId,
  outcome: ModelOutcome,
  http_status: z.number().int().min(100).max(599).nullable(),
  calls: Count,
  // Per MS_BUCKETS: the calls that recorded a time, and the ones that recorded a first output.
  latency_ms: CountBuckets(MS_BUCKETS),
  first_token_ms: CountBuckets(MS_BUCKETS),
  tokens_in: Tokens,
  tokens_cached: Tokens,
  tokens_out: Tokens,
  cost_usd: z.number().min(0).max(1_000_000),
});
const ToolHourly = z.strictObject({
  ...base,
  kind: z.literal("tool.hourly"),
  hour: Hour,
  // The official connection (`core`: the kernel's own tools), `custom` (any other) or `none` (a tool that wasn't offered).
  connection: z.union([OfficialName, z.literal("custom"), z.literal("none")]),
  access: z.enum(["read", "write", "destructive", "unknown"]),
  calls: Count,
  failed: Count,
  failures: z.partialRecord(ToolFailure, Count),
  // The shipped tools behind `failed`, most failures first (the producer names only a tool an official manifest or the core lists
  // on that connection); absent from releases before it was sent.
  failed_tools: z.array(z.strictObject({ tool: ToolName, n: Count })).max(10).optional(),
  // Per MS_BUCKETS: the dispatched calls' times.
  ms: CountBuckets(MS_BUCKETS),
});
const SetupMilestone = z.strictObject({
  ...base,
  kind: z.literal("setup.milestone"),
  milestone: Milestone,
  // Seconds from the install's first start (its workspace's creation) to the milestone.
  after_s: Seconds,
});

export const Event = z.discriminatedUnion("kind", [UpdateOutcome, HostDaily, ConnectionTransition, UpgradeProblem, UsageDaily, Gap, ErrorFingerprint, KernelLiveness, HostHealth, HostUsage, BoardHealth, OwnerDaily, WorkDaily, AppsDaily, RunHourly, ModelHourly, ToolHourly, SetupMilestone]);
export type TelemetryEvent = z.infer<typeof Event>;
type EventKind = TelemetryEvent["kind"];

/** Which producer may send each kind: an event is judged by where it came from before its shape. */
const PRODUCERS: Record<EventKind, readonly z.infer<typeof Producer>[]> = {
  "update.outcome": ["updater"],
  "host.daily": ["updater"],
  "connection.transition": ["kernel"],
  "upgrade.problem": ["kernel", "updater"],
  "usage.daily": ["kernel"],
  "telemetry.gap": ["kernel", "updater"],
  "error.fingerprint": ["kernel"],
  "kernel.liveness": ["kernel"],
  "host.health": ["updater"],
  "host.usage": ["updater"],
  "board.health": ["kernel"],
  "owner.daily": ["kernel"],
  "work.daily": ["kernel"],
  "apps.daily": ["kernel"],
  "run.hourly": ["kernel"],
  "model.hourly": ["kernel"],
  "tool.hourly": ["kernel"],
  "setup.milestone": ["kernel"],
};

const isKind = (k: string): k is EventKind => Object.hasOwn(PRODUCERS, k);

const envelope = {
  v: z.literal(1),
  install_id: z.uuid(),
  producer: Producer,
  release: Release.nullable(),
  sent_at: At,
  env: HostEnv,
  // Only an owner email at exactly polygon.technology (contactEmail), for contacting the user; never verified.
  contact_email: z.string().regex(/^[a-z0-9._%+-]{1,64}@polygon\.technology$/).optional(),
};
/** A whole batch as a producer builds it: every event valid and its producer's own. */
export const Batch = z.strictObject({ ...envelope, events: z.array(Event).min(1).max(MAX_EVENTS) }).superRefine((b, ctx) => {
  b.events.forEach((e, i) => {
    if (!PRODUCERS[e.kind].includes(b.producer)) ctx.addIssue({ code: "custom", path: ["events", i, "kind"], message: `${b.producer} may not send ${e.kind}` });
  });
});
export type Batch = z.infer<typeof Batch>;
/** The envelope alone: the receiver parses this, then each event on its own (parseEvent), so one bad event loses only itself. */
export const BatchEnvelope = z.strictObject({ ...envelope, events: z.array(z.unknown()).min(1).max(MAX_EVENTS) });

type EventVerdict = { ok: true; event: TelemetryEvent } | { ok: false; why: "kind" | "producer" | "shape" };
/** One event as the receiver judges it: a known kind first, then whether this producer may send it, then its shape. */
export function parseEvent(producer: z.infer<typeof Producer>, raw: unknown): EventVerdict {
  const kind = z.object({ kind: z.string() }).safeParse(raw);
  if (!kind.success || !isKind(kind.data.kind)) return { ok: false, why: "kind" };
  if (!PRODUCERS[kind.data.kind].includes(producer)) return { ok: false, why: "producer" };
  const e = Event.safeParse(raw);
  return e.success ? { ok: true, event: e.data } : { ok: false, why: "shape" };
}

/** What the updater tells the kernel about telemetry on `GET /status` (added by the updater producer). */
// `since`: the updater's last consent boundary (seen off, a consent change, a clone): nothing that happened before it is sent, so a
// kernel that missed an off period between its polls still skips it.
export const TelemetryHost = z.strictObject({ install_id: z.uuid(), off: z.boolean(), off_reason: z.enum(["env", "setting"]).nullable(), since: z.iso.datetime().nullable(), env: HostEnv });

/** The owner email sent with a batch: only an address at exactly polygon.technology, lowercased. */
export function contactEmail(ownerEmail: unknown): string | undefined {
  if (typeof ownerEmail !== "string") return undefined;
  const e = ownerEmail.trim().toLowerCase();
  return envelope.contact_email.safeParse(e).success ? e : undefined;
}

/** `DO_NOT_TRACK=1` or `AIDENHQ_TELEMETRY=off` turns telemetry off, whatever the setting says. */
export function envOff(env: Record<string, string | undefined>): boolean {
  return ["1", "true"].includes((env.DO_NOT_TRACK ?? "").trim().toLowerCase()) || ["off", "0", "false"].includes((env.AIDENHQ_TELEMETRY ?? "").trim().toLowerCase());
}

/** `AIDENHQ_TELEMETRY=on` given explicitly: the one thing that clears an opt-out an install recorded. */
export const envOn = (env: Record<string, string | undefined>): boolean => ["on", "1", "true"].includes((env.AIDENHQ_TELEMETRY ?? "").trim().toLowerCase());

/** A batch as sent: parsed first, so nothing outside the contract is serialized; throws past either limit. */
export function serialize(b: Batch): string {
  const body = JSON.stringify(Batch.parse(b));
  if (new TextEncoder().encode(body).length > MAX_BYTES) throw new Error(`a telemetry batch is over ${MAX_BYTES} bytes`);
  return body;
}

/** Events split greedily into batches that each fit both limits (sizes summed per event, as JSON joins them). */
export function chunk(events: TelemetryEvent[], head: Omit<Batch, "events" | "sent_at">, now: Date): Batch[] {
  const sent_at = now.toISOString();
  const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
  const empty = bytes({ ...head, sent_at, events: [] });
  const out: Batch[] = [];
  let cur: TelemetryEvent[] = [];
  let size = empty;
  for (const e of events) {
    const n = bytes(e);
    // Each event after the first adds a comma.
    if (cur.length && (cur.length === MAX_EVENTS || size + 1 + n > MAX_BYTES)) {
      out.push({ ...head, sent_at, events: cur });
      cur = [];
      size = empty;
    }
    size += n + (cur.length ? 1 : 0);
    cur.push(e);
  }
  if (cur.length) out.push({ ...head, sent_at, events: cur });
  return out;
}

/** Where every producer sends. */
const TELEMETRY_URL = "https://telemetry.aidenhq.ai/v1/batch";

/** An event's stable, opaque id: the same parts always give the same id, so a resend dedupes at the receiver. */
export function eventId(parts: string[]): string {
  return new Bun.CryptoHasher("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}

/** A shipped official name as the contract carries it (`slack_user` → `slack-user`); a name that still doesn't fit is `custom`. */
export function wireName(name: string): string {
  const n = name.replaceAll("_", "-");
  return OfficialName.safeParse(n).success ? n : "custom";
}

/** A release as the contract carries it, or null for one outside the release line (a test kernel's). */
export const wireRelease = (r: string | null | undefined): string | null => (r && Release.safeParse(r).success ? r : null);

/** Keeps only the events the contract accepts on their own: one bad projection loses itself, never its batch. */
export function validEvents(events: unknown[]): { events: TelemetryEvent[]; invalid: number } {
  const out: TelemetryEvent[] = [];
  for (const e of events) {
    const p = Event.safeParse(e);
    if (p.success) out.push(p.data);
  }
  return { events: out, invalid: events.length - out.length };
}

/** Taken, with how many of its events the receiver refused (counted lost by the producer, never retried); or not, and whether a
 *  later try may land (a rate limit, a server error, no answer). A 204 is the receiver dropping this install on purpose: taken. */
type SendResult = { ok: true; rejected: number } | { ok: false; retry: boolean; status: number | null };
const Receipt = z.object({ accepted: z.number().int().min(0), rejected: z.number().int().min(0) });

/** One batch POSTed: never throws, never follows a redirect, gives up after `timeoutMs`. Any other 4xx is permanent. */
export async function send(b: Batch, o: { fetch: typeof fetch; url?: string; timeoutMs?: number }): Promise<SendResult> {
  let body: string;
  try {
    body = serialize(b);
  } catch {
    return { ok: false, retry: false, status: null };
  }
  try {
    const r = await o.fetch(o.url ?? TELEMETRY_URL, { method: "POST", headers: { "content-type": "application/json" }, body, redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 15_000) });
    const text = await r.text().catch(() => "");
    if (r.status === 204) return { ok: true, rejected: 0 };
    if (r.status >= 200 && r.status < 300) {
      // An answer that can't be read as a receipt is not proof the events were stored: tried again, and ids dedupe.
      const receipt = (() => {
        try {
          return Receipt.safeParse(JSON.parse(text));
        } catch {
          return undefined;
        }
      })();
      return receipt?.success ? { ok: true, rejected: Math.min(receipt.data.rejected, b.events.length) } : { ok: false, retry: true, status: r.status };
    }
    return { ok: false, retry: r.status === 429 || r.status >= 500, status: r.status };
  } catch {
    return { ok: false, retry: true, status: null };
  }
}

/** The wait after `failures` failed sends in a row: 5, 10, 20, 40, then 60 minutes. */
export const backoffMs = (failures: number): number => Math.min(60, 5 * 2 ** Math.max(0, failures - 1)) * 60_000;

// --- Report a problem: one diagnostic bundle the owner sends by hand from Settings › Privacy, after reading it whole. Its own
// shape and endpoint (POST /v1/report), never a batch: it is kept apart and for a shorter time. Everything but `note` is an
// enum, a number or a shipped name; `note` is the owner's own words, typed for this report and shown in the preview.
export const NOTE_MAX = 2000;
const ReportConnection = z.strictObject({
  connection: z.union([OfficialName, z.literal("custom")]),
  module: z.union([OfficialName, z.literal("custom")]),
  status: Status,
  // Why it last moved, while it is not connected; null when connected or unknown.
  reason: Reason.nullable(),
});
export const Report = z.strictObject({
  v: z.literal(1),
  // One report's own id: a resend of the same report dedupes on it.
  id: EventId,
  install_id: z.uuid(),
  release: Release.nullable(),
  sent_at: At,
  env: HostEnv,
  contact_email: envelope.contact_email,
  // Whether product telemetry is on here: a report goes either way, sent by hand.
  telemetry: z.enum(["on", "off"]),
  connections: z.array(ReportConnection).max(200),
  update: z.strictObject({
    running: Release.nullable(),
    // The updater's phase now; `failed_step` the last in-flight phase the last run reached when it failed, else null.
    phase: Phase.nullable(),
    failed_step: InFlightPhase.nullable(),
    failed_release: Release.nullable(),
    auto_update: z.boolean(),
  }),
  liveness: z.strictObject({
    uptime_s: Seconds,
    runs_running: Count,
    // How long the oldest due timed wake has waited (null: none due).
    wake_wait_s: Seconds.nullable(),
  }),
  note: z.string().max(NOTE_MAX),
});
export type Report = z.infer<typeof Report>;

const REPORT_URL = "https://telemetry.aidenhq.ai/v1/report";

/** One report POSTed, parsed first so nothing outside the contract leaves; never throws. */
export async function sendReport(r: Report, o: { fetch: typeof fetch; url?: string; timeoutMs?: number }): Promise<{ ok: true } | { ok: false; retry: boolean; status: number | null }> {
  let body: string;
  try {
    body = JSON.stringify(Report.parse(r));
  } catch {
    return { ok: false, retry: false, status: null };
  }
  try {
    const res = await o.fetch(o.url ?? REPORT_URL, { method: "POST", headers: { "content-type": "application/json" }, body, redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 15_000) });
    await res.arrayBuffer().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return { ok: true };
    return { ok: false, retry: res.status === 429 || res.status >= 500, status: res.status };
  } catch {
    return { ok: false, retry: true, status: null };
  }
}
