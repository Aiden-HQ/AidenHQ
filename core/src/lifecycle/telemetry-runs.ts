// Product telemetry's runs, model calls, tool calls and setup funnel (docs/operations/telemetry.md), for the kernel exporter
// (telemetry.ts): hourly aggregates over closed UTC hours, read from the ledgers the kernel already keeps (`core.attempts`,
// `core.spend`, `core.tool_calls`), with latencies as fixed bucket counts so the receiver merges any hours and installs. Every
// dimension is a literal recorded where it happened (a run's end code, a tool call's failure class, a call's outcome) or a name
// with provenance: a model as the gateway used it (an id the vendor billed a generation for, or a catalog lists), an agent or connection only as an official module
// ships it. Anything else is `other` or `custom`.
import { z } from "zod";
import { type WorkspaceId } from "../kinds/index.ts";
import { PROVIDER_CONNECTIONS } from "../models/index.ts";
import { MS_BUCKETS, ModelOutcome, ModelProvider, RunCause, RunEndCode, STEP_BUCKETS, S_BUCKETS, ToolFailure, eventId, wireName } from "../kinds/telemetry.ts";
import type { Tx } from "../store/index.ts";

type Db = Pick<Tx, "query">;
const HOUR_MS = 3_600_000;
/** How far back one pass reaches (an install that was down or off longer sends the last two days). */
const HOURS_BACK = 48;
/**
 * An hour is sent only this long after it closed: a model call settles (its outcome, tokens and cost) after it starts, and an
 * estimate is priced from the vendor's record an hour on (`settleEstimates`). One the vendor has not priced by then counts at nothing.
 */
const SETTLE_MS = 2 * HOUR_MS;
const MAX_SECONDS = 86_400 * 366;

const floorHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
/** The end of the hours that may be sent now (exclusive). */
const closedThrough = (now: number): Date => new Date(floorHour(now - SETTLE_MS));
/** The first hour a consent boundary at `at` leaves sendable: the hour it fell in overlaps the off period, so it is skipped. */
export const hourAfter = (at: Date): Date => new Date(floorHour(at.getTime()) + HOUR_MS);

/** Upper-inclusive bucket counts (one more bucket for everything above the last bound). */
function buckets(bounds: readonly number[], values: readonly number[]): number[] {
  const out = Array.from({ length: bounds.length + 1 }, () => 0);
  for (const v of values) {
    const i = bounds.findIndex((b) => v <= b);
    out[i === -1 ? bounds.length : i]! += 1;
  }
  return out;
}

/** The official names an install may send: the exporter's rule (an official module's, not one the owner added). */
export type Names = { module(module: string): string; connection(module: string, name: string): string };

const rowsOf = async (db: Db, sql: string, params: unknown[]) => (await db.query(sql, params)).rows;
const num = (v: unknown) => z.coerce.number().parse(v ?? 0);
const ints = (v: unknown) => z.array(z.coerce.number()).nullable().parse(v ?? null) ?? [];

/**
 * A model id as the gateway used it, public by provenance: one a vendor generation was billed for (the spend ledger; a plan's own record names its configured model and has none) or a provider's catalog lists,
 * so an owner-entered id nothing served never goes. An alias goes without its `~`; an id of anything but plain id characters is `other`.
 */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const wireModel = (known: ReadonlySet<string>, model: string | null): string => {
  const id = model?.replace(/^~/, "") ?? "";
  return model !== null && known.has(model) && MODEL_ID.test(id) ? id : "other";
};

/**
 * Which provider served a model, and the model as sent. `served`: the provider the call recorded (a box's review call may go to
 * another provider than its session's; an older call falls back to its box's); with none, the one provider whose catalog lists the id.
 */
async function catalogs(db: Db, ws: WorkspaceId, from: Date): Promise<(served: string | null, model: string | null) => { provider: z.infer<typeof ModelProvider> | null; model: string }> {
  const lists = new Map<string, Set<string>>();
  const known = new Set<string>();
  for (const r of await rowsOf(db, "select provider, jsonb_path_query_array(models, '$[*].id') as ids from core.model_catalogs where workspace_id = $1", [ws])) {
    const set = lists.get(String(r.provider)) ?? new Set<string>();
    for (const id of z.array(z.string()).catch([]).parse(r.ids)) (set.add(id), known.add(id));
    lists.set(String(r.provider), set);
  }
  for (const r of await rowsOf(db, "select distinct model from core.spend where workspace_id = $1 and at >= $2 and generation_id is not null and model is not null", [ws, from])) known.add(String(r.model));
  return (served, model) => {
    const p = ModelProvider.safeParse(served);
    const listing = model === null ? [] : ModelProvider.options.filter((x) => lists.get(x)?.has(model));
    return { provider: p.success ? p.data : listing.length === 1 ? (listing[0] ?? null) : null, model: wireModel(known, model) };
  };
}

/**
 * Each agent's role as sent: the key an official module ships (a team member's, its template's: the member's own key is the
 * owner's), else `custom`; no agent is the kernel's own work.
 */
async function roles(db: Db, ws: WorkspaceId, n: Names): Promise<(agent: unknown) => string> {
  const shipped = (module: unknown, key: string) => (typeof module === "string" && n.module(module) !== "custom" ? wireName(key) : "custom");
  const by = new Map(
    (await rowsOf(db, "select id, key, module, template from core.agents where workspace_id = $1", [ws])).map((r) => {
      return [String(r.id), shipped(r.module, String(r.template ?? r.key))];
    }),
  );
  return (agent) => (agent === null || agent === undefined ? "kernel" : (by.get(String(agent)) ?? "custom"));
}

/** The end codes that name their own cause; a model call's failure is the better cause only for the vague ones below. */
const OWN_CAUSE: Record<string, RunCause> = {
  spend_limit: "spend_limit",
  no_start: "box_start",
  no_computer: "box_start",
  listener_unreachable: "tools_unreachable",
  timeout: "timeout",
  signed_out: "model_auth",
};
/** End codes that say only that the run stopped: the model gateway's last answer for the attempt tells why. */
const VAGUE = new Set(["failed", "provider", "no_progress", "harness_failed", "fault", "error", "engine_retries", "no_reply", "no_call", "text_as_call"]);
const NOT_A_FAILURE = new Set(["done", "superseded"]);

/** A model call's cause: its recorded outcome and HTTP status (the gateway's literals, never the response text); null for a call that succeeded. */
function modelCause(call: { outcome: unknown; status: unknown; provider?: unknown } | null): RunCause | null {
  if (!call || call.outcome === null || call.outcome === undefined || call.outcome === "ok") return null;
  const status = Number(call.status);
  // The gateway's own reading of the call: a bare 403 it did not call `auth` is not proof of a refused key (a firewall, a plan without the model).
  if (call.outcome === "auth") return "model_auth";
  // A quota on a paid key (OpenRouter) is out of credit unless the provider said 429; on a plan (ChatGPT, Claude) it is a usage limit being hit.
  if (call.outcome === "quota") return status !== 429 && (status === 402 || call.provider === "openrouter") ? "model_credit" : "model_rate";
  // `ambiguous` (a call that may or may not have run, or a synthetic row for a stopped session) establishes no model failure: the end code decides.
  if (call.outcome === "ambiguous") return null;
  // Any other recorded classification is honoured (a 402 the gateway read as a too-large `request` is not an empty balance).
  if (call.outcome === "request" || call.outcome === "model_unavailable") return "model_error";
  return status === 429 ? "model_rate" : "model_error";
}

/**
 * Why a run that did not finish failed, from facts the kernel recorded: the attempt's own end code and the last model call the
 * gateway settled for it. A code that names its cause keeps it; a vague stop takes the model call's failure when the last call failed
 * (a key refused, credit out, rate limited, a provider error), else its own class. Null for a run that finished.
 */
export function runCause(code: string | null, state: string, lastCall: { outcome: unknown; status: unknown; provider?: unknown } | null): RunCause | null {
  if (state === "done" || state === "superseded") return null;
  const end = code ?? (state === "refused" ? "refused" : "failed");
  if (NOT_A_FAILURE.has(end)) return null;
  const own = OWN_CAUSE[end];
  if (own) return own;
  if (VAGUE.has(end)) {
    const m = modelCause(lastCall);
    if (m) return m;
    if (end === "provider") return "model_error";
    if (end === "no_progress") return "stalled";
    if (end === "harness_failed" || end === "fault") return "harness_exit";
  }
  return "other";
}

type Stamp = (at: Date) => { release?: string };
type Window = { ws: WorkspaceId; installId: string; from: Date; to: Date; cut: Date | null; names: Names; stamp: Stamp };
/** An hourly event's id: its kind, hour and dimensions (a retry resends the page as first built, so the same ids). */
const hourlyId = (w: Window, kind: string, hour: Date, dims: Record<string, unknown>) => eventId([kind, w.installId, hour.toISOString(), JSON.stringify(dims)]);

async function runs(db: Db, w: Window, role: (a: unknown) => string, model: Awaited<ReturnType<typeof catalogs>>): Promise<unknown[]> {
  // One row per ended run: its latest session box and how many model calls it made (both by indexed lookups). A run that began
  // before the last consent boundary is not counted: part of it fell in the off period.
  const rows = await rowsOf(
    db,
    `select date_trunc('hour', a.ended_at, 'UTC') as hour, a.agent_id, a.state, a.outcome->>'kind' as kind, a.outcome->>'code' as code,
            extract(epoch from a.ended_at - a.started_at)::float8 as dur,
            (select count(*) from core.spend s where s.workspace_id = a.workspace_id and s.attempt_id = a.id and s.outcome is not null) as steps,
            b.harness, b.provider, b.model, lc.outcome as last_outcome, lc.http_status as last_status, coalesce(lc.provider, b.provider) as last_provider
       from core.attempts a
       left join lateral (select s.outcome, s.http_status, s.provider from core.spend s where s.workspace_id = a.workspace_id and s.attempt_id = a.id and s.outcome is not null
                           order by s.at desc limit 1) lc on true
       left join lateral (select x.spec->>'harness' as harness, x.provider, x.spec->>'model' as model from core.sandboxes x
                           where x.workspace_id = a.workspace_id and x.launched_by = a.id and x.kind = 'session' order by x.created_at desc limit 1) b on true
      where a.workspace_id = $1 and a.ended_at >= $2 and a.ended_at < $3 and ($4::timestamptz is null or a.started_at >= $4)`,
    [w.ws, w.from, w.to, w.cut],
  );
  type G = { hour: Date; dims: Record<string, unknown>; durs: number[]; steps: number[] };
  const groups = new Map<string, G>();
  for (const r of rows) {
    const hour = z.date().parse(r.hour);
    const end = r.state === "done" ? "done" : r.state === "superseded" ? "superseded" : RunEndCode.catch(r.state === "refused" ? "refused" : "failed").parse(r.state === "refused" ? r.code ?? r.kind : r.code);
    const harness = r.harness === "codex" || r.harness === "claude" ? r.harness : "none";
    const m = harness === "none" ? { provider: null, model: null } : model(r.provider === null ? null : String(r.provider), r.model === null ? null : String(r.model));
    const cause = runCause(r.code === null ? null : String(r.code), String(r.state), { outcome: r.last_outcome, status: r.last_status, provider: r.last_provider });
    const dims = { agent: role(r.agent_id), harness, provider: m.provider, model: m.model, end, cause };
    const k = JSON.stringify([hour.toISOString(), dims]);
    const fresh: G = { hour, dims, durs: [], steps: [] };
    const g = groups.get(k) ?? fresh;
    g.durs.push(Math.min(MAX_SECONDS, Math.max(0, num(r.dur))));
    g.steps.push(num(r.steps));
    groups.set(k, g);
  }
  return [...groups.values()].map((g) => ({
    id: hourlyId(w, "run.hourly", g.hour, g.dims),
    at: new Date(g.hour.getTime() + HOUR_MS).toISOString(),
    ...w.stamp(g.hour),
    kind: "run.hourly",
    hour: g.hour.toISOString(),
    ...g.dims,
    runs: g.durs.length,
    dur_s: buckets(S_BUCKETS, g.durs),
    steps: buckets(STEP_BUCKETS, g.steps),
  }));
}

async function models(db: Db, w: Window, role: (a: unknown) => string, model: Awaited<ReturnType<typeof catalogs>>): Promise<unknown[]> {
  // The spend ledger's call records (a row with an outcome is one model call), grouped in the database; an estimate is no price.
  const rows = await rowsOf(
    db,
    `select date_trunc('hour', s.at, 'UTC') as hour, a.agent_id, coalesce(s.provider, b.provider) as provider, s.model, s.outcome, s.http_status, count(*) as calls,
            array_agg(s.latency_ms) filter (where s.latency_ms is not null) as lat, array_agg(s.first_token_ms) filter (where s.first_token_ms is not null) as ft,
            coalesce(sum((s.tokens->>'input')::bigint), 0) as tin, coalesce(sum((s.tokens->>'cached')::bigint), 0) as tcached, coalesce(sum((s.tokens->>'output')::bigint), 0) as tout,
            coalesce(sum(s.cost_usd) filter (where s.status <> 'estimated'), 0)::float8 as usd
       from core.spend s
       left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
       left join core.sandboxes b on b.workspace_id = s.workspace_id and b.envelope = s.parent_id
      where s.workspace_id = $1 and s.at >= $2 and s.at < $3 and s.outcome is not null and s.status <> 'reserved'
        and ($4::timestamptz is null or a.started_at is null or a.started_at >= $4)
      group by 1, 2, 3, 4, 5, 6`,
    [w.ws, w.from, w.to, w.cut],
  );
  type G = { hour: Date; dims: Record<string, unknown>; calls: number; lat: number[]; ft: number[]; tin: number; tcached: number; tout: number; usd: number };
  const groups = new Map<string, G>();
  for (const r of rows) {
    const hour = z.date().parse(r.hour);
    const m = model(r.provider === null ? null : String(r.provider), r.model === null ? null : String(r.model));
    const status = z.number().int().min(100).max(599).nullable().catch(null).parse(r.http_status);
    const dims = { agent: role(r.agent_id), provider: m.provider, model: m.model, outcome: ModelOutcome.catch("other").parse(r.outcome), http_status: status };
    const k = JSON.stringify([hour.toISOString(), dims]);
    const fresh: G = { hour, dims, calls: 0, lat: [], ft: [], tin: 0, tcached: 0, tout: 0, usd: 0 };
    const g = groups.get(k) ?? fresh;
    g.calls += num(r.calls);
    g.lat.push(...ints(r.lat));
    g.ft.push(...ints(r.ft));
    g.tin += num(r.tin);
    g.tcached += num(r.tcached);
    g.tout += num(r.tout);
    g.usd += num(r.usd);
    groups.set(k, g);
  }
  return [...groups.values()].map((g) => ({
    id: hourlyId(w, "model.hourly", g.hour, g.dims),
    at: new Date(g.hour.getTime() + HOUR_MS).toISOString(),
    ...w.stamp(g.hour),
    kind: "model.hourly",
    hour: g.hour.toISOString(),
    ...g.dims,
    calls: g.calls,
    latency_ms: buckets(MS_BUCKETS, g.lat),
    first_token_ms: buckets(MS_BUCKETS, g.ft),
    tokens_in: g.tin,
    tokens_cached: g.tcached,
    tokens_out: g.tout,
    cost_usd: Math.round(g.usd * 1e6) / 1e6,
  }));
}

/** The kernel's own tool connection: its tools are the core's, and no module row stands behind it. */
const CORE = "core";

async function tools(db: Db, w: Window): Promise<unknown[]> {
  const rows = await rowsOf(
    db,
    `select date_trunc('hour', c.at, 'UTC') as hour, c.connection, n.module, c.access, c.failure, count(*) as calls, count(*) filter (where c.is_error) as failed,
            array_agg(c.ms) filter (where c.ms is not null) as ms
       from core.tool_calls c
       left join core.connections n on n.workspace_id = c.workspace_id and n.name = c.connection
       left join core.sandboxes b on b.workspace_id = c.workspace_id and b.id = c.sandbox
       left join core.attempts a on a.workspace_id = b.workspace_id and a.id = b.launched_by
      where c.workspace_id = $1 and c.at >= $2 and c.at < $3 and ($4::timestamptz is null or a.started_at is null or a.started_at >= $4)
      group by 1, 2, 3, 4, 5`,
    [w.ws, w.from, w.to, w.cut],
  );
  type G = { hour: Date; dims: { connection: string; access: string }; calls: number; failed: number; failures: Record<string, number>; ms: number[] };
  const groups = new Map<string, G>();
  for (const r of rows) {
    const hour = z.date().parse(r.hour);
    const connection = r.connection === null ? "none" : r.connection === CORE && r.module === null ? CORE : r.module === null ? "custom" : w.names.connection(String(r.module), String(r.connection));
    const dims = { connection, access: r.access === "read" || r.access === "write" || r.access === "destructive" ? String(r.access) : "unknown" };
    const k = JSON.stringify([hour.toISOString(), dims]);
    const fresh: G = { hour, dims, calls: 0, failed: 0, failures: {}, ms: [] };
    const g = groups.get(k) ?? fresh;
    g.calls += num(r.calls);
    // Every error counts as failed; its class only where the call recorded one (a call from before they were recorded has none).
    g.failed += num(r.failed);
    if (r.failure !== null) {
      const f = ToolFailure.catch("refused").parse(r.failure);
      g.failures[f] = (g.failures[f] ?? 0) + num(r.calls);
    }
    g.ms.push(...ints(r.ms));
    groups.set(k, g);
  }
  return [...groups.values()].map((g) => ({
    id: hourlyId(w, "tool.hourly", g.hour, g.dims),
    at: new Date(g.hour.getTime() + HOUR_MS).toISOString(),
    ...w.stamp(g.hour),
    kind: "tool.hourly",
    hour: g.hour.toISOString(),
    ...g.dims,
    calls: g.calls,
    failed: g.failed,
    failures: g.failures,
    ms: buckets(MS_BUCKETS, g.ms),
  }));
}

/**
 * Records each setup milestone the first time its ledger shows it (once: the row is the record). Cheap and local: one statement,
 * each part an indexed minimum or a single row, and nothing once all four are recorded.
 */
export async function recordMilestones(db: Db, ws: WorkspaceId, now: Date): Promise<void> {
  await db.query(
    `insert into core.milestones (workspace_id, name, at, recorded_at)
     select $1, m.name, m.at, $2 from (values
       ('onboarded', (select onboarded_at from core.workspaces where id = $1)),
       ('first_model', (select min(s.at) from core.spend s where s.workspace_id = $1 and s.outcome = 'ok')),
       -- A connection's own row keeps only its latest connect; the log keeps one that went again since the last pass.
       ('first_connection', least(
         (select min(c.connected_at) from core.connections c where c.workspace_id = $1 and c.transport->>'kind' <> 'kernel'),
         (select min(l.at) from events.log l
           where l.workspace_id = $1 and l.at >= $2::timestamptz - interval '1 day' and l.kind = 'connection.status' and l.source = 'connections'
             and l.body->>'status' = 'connected'
             and l.body->>'connection' <> all($3::text[])))),
       ('first_run', (select min(a.ended_at) from core.attempts a where a.workspace_id = $1 and a.state = 'done'))
     ) as m(name, at)
     where m.at is not null and (select count(*) from core.milestones where workspace_id = $1) < 4
     on conflict do nothing`,
    [ws, now, PROVIDER_CONNECTIONS],
  );
}

async function milestones(db: Db, w: Window, from: Date): Promise<unknown[]> {
  // Sent by when they were recorded (a call's first success is known only once it settles), stamped with when they happened;
  // one reached before the last consent boundary (while off) never.
  const rows = await rowsOf(
    db,
    `select m.name, m.at, extract(epoch from m.at - ws.created_at)::float8 as after from core.milestones m join core.workspaces ws on ws.id = m.workspace_id
      where m.workspace_id = $1 and not m.before_telemetry and m.recorded_at >= $2 and m.recorded_at < $3 and ($4::timestamptz is null or m.at >= $4)`,
    [w.ws, from, w.to, w.cut],
  );
  return rows.map((r) => {
    const at = z.date().parse(r.at);
    return { id: eventId(["setup.milestone", w.installId, String(r.name)]), at: at.toISOString(), ...w.stamp(at), kind: "setup.milestone", milestone: String(r.name), after_s: Math.min(MAX_SECONDS, Math.max(0, Math.round(num(r.after)))) };
  });
}

/**
 * Every hourly event for the closed hours after `through` (null: none sent yet, so the last HOURS_BACK) up to the settled end,
 * and where the cursor goes once they are acknowledged. A handful of grouped, indexed queries per pass, whatever the traffic.
 */
export async function hourly(db: Db, o: { ws: WorkspaceId; installId: string; through: Date | null; cut: Date | null; now: number; names: Names; stamp: Stamp }): Promise<{ events: unknown[]; through: Date | null }> {
  const to = closedThrough(o.now);
  const earliest = new Date(to.getTime() - HOURS_BACK * HOUR_MS);
  // Never an hour that overlaps the last consent boundary (a cursor from before the hourly kinds has none of its own).
  const from = [o.through, o.cut && hourAfter(o.cut)].reduce<Date>((a, b) => (b && b > a ? b : a), earliest);
  if (from >= to) return { events: [], through: o.through };
  // A milestone is a moment, not an hour's total: one recorded after the boundary in the hour the boundary skipped still goes.
  const milestonesFrom = o.cut && (o.through === null || o.through.getTime() === hourAfter(o.cut).getTime()) ? (o.cut > earliest ? o.cut : earliest) : from;
  const w: Window = { ws: o.ws, installId: o.installId, from, to, cut: o.cut, names: o.names, stamp: o.stamp };
  const role = await roles(db, o.ws, o.names);
  const model = await catalogs(db, o.ws, earliest);
  return { events: [...(await runs(db, w, role, model)), ...(await models(db, w, role, model)), ...(await tools(db, w)), ...(await milestones(db, w, milestonesFrom))], through: to };
}
