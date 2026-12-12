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
const EventId = z.string().regex(/^[0-9a-f]{32}$/);
/** A UTC day. */
export const Day = z.iso.date();
const At = z.iso.datetime();
const Count = z.number().int().min(0).max(10_000_000);
const Seconds = z.number().int().min(0).max(86_400 * 366);

const Producer = z.enum(["kernel", "updater"]);
export const Status = z.enum(["connected", "needs_connect", "problem", "disabled"]);
/** Why a connection's status moved: a literal the producer picks at the call site, never parsed from text. */
export type Reason = z.infer<typeof Reason>;
export const Reason = z.enum(["unauthorized", "unavailable", "timeout", "http_5xx", "http_429", "refresh_refused", "no_refresh_token", "parse_error", "owner", "app_changed", "module_refused", "unknown"]);
// The updater's in-flight phases (core/src/updater/decide.ts `InFlight`); the updater producer pins them equal in its tests.
export const InFlightPhase = z.enum(["verified", "preflight", "pulled", "draining", "stopped", "dumped", "migrated", "started", "prepared", "reopening", "rollback", "restored", "reverting"]);
export const Phase = z.union([InFlightPhase, z.enum(["good", "failed", "failed_forward", "failed_hard", "none"])]);
const ErrorClass = z.enum(["timeout", "disk", "network", "docker", "migrate", "health", "other"]);
/** Which of the kernel's after-update checks found an upgrade problem (core/src/lifecycle/problems.ts). */
const ProblemCheck = z.enum(["module", "settings", "connection", "schedule", "runs"]);
/** How a run that counts as a problem ended: refusal codes are folded into `refused`, so no code text leaves. */
const RunEnd = z.enum(["failed", "harness_failed", "refused"]);
const SpendBand = z.enum(["0", "lt1", "1-10", "10-50", "50-200", "gt200"]);

const HostEnv = z.strictObject({
  os: z.enum(["ubuntu", "debian", "other"]),
  os_major: z.number().int().min(0).max(99).nullable(),
  arch: z.enum(["amd64", "arm64", "other"]),
  docker_major: z.number().int().min(0).max(999).nullable(),
  host_kind: z.enum(["server", "mac-vm"]),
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
const ConnectionTransition = z.strictObject({
  ...base,
  kind: z.literal("connection.transition"),
  connection: z.union([OfficialName, z.literal("custom")]),
  module: z.union([OfficialName, z.literal("custom")]),
  // `account`: one account of a multi-account connection moved (a secondary account's refresh refused), never which one.
  scope: z.enum(["connection", "account"]),
  from: Status.nullable(),
  to: Status,
  reason: Reason.nullable(),
  down_s: Seconds.nullable(),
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
  spend_band: SpendBand,
});
const Gap = z.strictObject({
  ...base,
  kind: z.literal("telemetry.gap"),
  // Events the producer knows it dropped, and whether the kernel's event log was pruned past its cursor.
  lost: Count,
  pruned: z.boolean(),
});

// Runs, model calls, tool calls and the setup funnel (the kernel's): hourly aggregates over closed UTC hours, never one event per
// call, and a once-only setup milestone. Every dimension is a literal the kernel records at the call site.
/** The start of a closed UTC hour. */
const Hour = z.iso.datetime().regex(/T\d{2}:00:00(\.000)?Z$/);
const Tokens = z.number().int().min(0).max(1e12);
/**
 * Fixed bucket bounds (upper, inclusive; one more bucket holds everything above the last): an hourly event carries counts per
 * bucket, never a percentile, so the receiver merges any set of hours and installs into one distribution.
 */
export const MS_BUCKETS = [100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 120_000] as const;
export const S_BUCKETS = [10, 30, 60, 120, 300, 600, 1_200, 1_800, 3_600] as const;
export const STEP_BUCKETS = [1, 2, 5, 10, 20, 50, 100] as const;
const BucketCounts = (bounds: readonly number[]) => z.array(Count).length(bounds.length + 1);
/** The model providers (core/src/models/types.ts `PROVIDER_IDS`; pinned equal in the kernel's tests). */
export const ModelProvider = z.enum(["openrouter", "chatgpt", "claude"]);
/** A model id as its provider's own catalog lists it (the producer checks the catalog before it names one); `other` otherwise. */
const ModelId = z.union([z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/), z.literal("other")]);
/** Whose work it was: an agent an official module ships (its key), `custom` (any other agent) or `kernel` (no agent's run). */
const AgentRole = z.union([OfficialName, z.literal("custom"), z.literal("kernel")]);
/** How a model call came to: `ok`, or its `ModelErrorKind` (core/src/models/types.ts; pinned equal in the kernel's tests). */
export const ModelOutcome = z.enum(["ok", "quota", "auth", "request", "model_unavailable", "transient", "ambiguous", "other"]);
/** How a run ended, as the kernel recorded it where the run ended (never read from its text); `failed`: a failure with no code. */
export const RunEndCode = z.enum([
  "done", "superseded", "refused", "spend_limit", "stale_authority", "agent_off", "untrusted_plan", "task_limit", "engine_retries", "error",
  "no_start", "provider", "text_as_call", "no_call", "tool_loop", "tools_failing", "no_progress", "fault", "timeout", "harness_failed",
  "no_computer", "signed_out", "untrusted", "lost", "stopped", "no_reply", "failed",
]);
export type RunEndCode = z.infer<typeof RunEndCode>;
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
  runs: Count,
  // Per S_BUCKETS: how long the runs took; per STEP_BUCKETS: how many model calls each made.
  dur_s: BucketCounts(S_BUCKETS),
  steps: BucketCounts(STEP_BUCKETS),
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
  latency_ms: BucketCounts(MS_BUCKETS),
  first_token_ms: BucketCounts(MS_BUCKETS),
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
  // Per MS_BUCKETS: the dispatched calls' times.
  ms: BucketCounts(MS_BUCKETS),
});
const SetupMilestone = z.strictObject({
  ...base,
  kind: z.literal("setup.milestone"),
  milestone: Milestone,
  // Seconds from the install's first start (its workspace's creation) to the milestone.
  after_s: Seconds,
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

export const Event = z.discriminatedUnion("kind", [UpdateOutcome, HostDaily, ConnectionTransition, UpgradeProblem, UsageDaily, Gap, BoardHealth, RunHourly, ModelHourly, ToolHourly, SetupMilestone]);
export type TelemetryEvent = z.infer<typeof Event>;
type EventKind = TelemetryEvent["kind"];

/** Which producer may send each kind: an event is judged by where it came from before its shape. */
const PRODUCERS: Record<EventKind, readonly z.infer<typeof Producer>[]> = {
  "update.outcome": ["updater"],
  "host.daily": ["updater"],
  "connection.transition": ["kernel"],
  "upgrade.problem": ["kernel"],
  "usage.daily": ["kernel"],
  "telemetry.gap": ["kernel", "updater"],
  "board.health": ["kernel"],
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
