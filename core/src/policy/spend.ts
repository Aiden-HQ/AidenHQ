import { z } from "zod";
import { refuse, WorkspaceId, type AttemptRef, type Refusal, type RequestPolicy, FAILED, OPEN_TASK, PARKED, STANDING } from "../kinds/index.ts";
import { afterCommit, type Store, type Tx, lockSpendKey } from "../store/index.ts";
import { outsideBudget, outsideShare } from "./limits.ts";
import { policyFor } from "./request.ts";
import { held, holds, runOf } from "./held.ts";
import { parseTotals, type MeterLimits, type SpendMeter, type Totals } from "./meter.ts";
import { staleWhy, type PolicyInput } from "./decide.ts";

// `taskUsd` is the per-task cap (settings.task_usd); absent, today's default. `timezone`: the owner's IANA zone, whose
// midnight starts a new day and month of spend; absent, UTC. `meter`: the kernel's running total (`meter.ts`); absent, each
// check reads the database's total.
export type Limits = { dayUsd: number; monthUsd: number; taskUsd?: number; timezone?: string; meter?: SpendMeter };
export const TASK_USD = 20;
// The start of the refusal a task's attempt fails with at its cap; `cappedTasks` finds those attempts by it.
export const CAP_REFUSAL = "Task spend cap reached";
export type TrueUp = (generationId: string) => Promise<number | undefined>;
/**
 * What one model call is recorded as beside its cost: its time, its time to first output, what it came to, the HTTP status and
 * the provider that served it (a box's review call may go to another provider than its session's).
 */
export type CallRecord = { latencyMs?: number | undefined; firstTokenMs?: number | undefined; outcome?: string | undefined; httpStatus?: number | undefined; provider?: string | undefined };
const recordSet = (n: number) => `latency_ms = coalesce($${n}, latency_ms), first_token_ms = coalesce($${n + 1}, first_token_ms), outcome = coalesce($${n + 2}, outcome), http_status = coalesce($${n + 3}, http_status), provider = coalesce($${n + 4}, provider)`;
const recordArgs = (c?: CallRecord) => [c?.latencyMs === undefined ? null : Math.round(c.latencyMs), c?.firstTokenMs === undefined ? null : Math.round(c.firstTokenMs), c?.outcome ?? null, c?.httpStatus ?? null, c?.provider ?? null];
export type Receipt = { generationId?: string; costUsd?: number; model: string; tokens: object; call?: CallRecord };
export type BilledOpts<T> = {
  schema: z.ZodType<T>;
  estimateUsd: number;
  // Counts the task's spend only from here: a standing task (chat, a subscription's task) is capped per owner-day.
  taskSince?: Date;
  // `reservationId` names this try's core.spend row, for `stampGeneration` and `releaseUnstarted`.
  call: (signal: AbortSignal, effectKey: string, reservationId: string) => Promise<{ value: T; receipt: Receipt }>;
  // Ends the call when its caller does (an attempt that stopped), so a retry owner never outlives its work.
  signal?: AbortSignal;
};
export type ModelStep = <T>(name: string, o: BilledOpts<T>) => Promise<T>;
// The engine's journaled step, passed in so policy stays below the engine.
type Step = <T>(name: string, fn: () => Promise<T>) => Promise<T>;
export type ModelAttempt = { ref: AttemptRef; item: string; step: Step; effectKey(name: string): string };
// Read inside the reservation's transaction, so a committed settings save binds the next call.
export type LimitsOf = (tx: Tx, ws: WorkspaceId) => Limits | Promise<Limits>;
type BillingDeps = { store: Store; limits: LimitsOf; trueUp?: TrueUp; effectKey(item: string, name: string): string };

// A model call policy refused: the attempt ends with this code, never retried.
export class PolicyRefused extends Error {
  readonly code: "spend_limit" | "task_limit" | "stale_authority" | "request_limit";
  constructor(code: "spend_limit" | "task_limit" | "stale_authority" | "request_limit", why: string) {
    super(why);
    this.code = code;
  }
}

const Reserved = z.object({ workspace_id: z.string(), id: z.string(), reserved_usd: z.coerce.number(), generation_id: z.string().nullable() });
// Longer than any model call: a keyed reservation untouched this long has no live caller.
const KEYED_ABANDONED = "15 minutes";
// What a row counts toward a limit: a reservation its held amount until it settles, then its cost. A reserved envelope
// holds only what its children have not used (settled or reserved), so an envelope and its children never double-count.
const heldOf = (s: string) => `case when ${s}.status <> 'reserved' then ${s}.cost_usd
  when ${s}.parent_id is not null then ${s}.reserved_usd
  else greatest(0, ${s}.reserved_usd - coalesce((select sum(coalesce(c.cost_usd, c.reserved_usd)) from core.spend c
    where c.workspace_id = ${s}.workspace_id and c.parent_id = ${s}.id), 0)) end`;
const HELD = heldOf("s");
// What a row (alias `s`, its attempt `a` left-joined) counts toward every limit, the task's cap, the install's day and month and
// the board's spend: what it settled at, or while a call is really running (its attempt, its sandbox, or for a keyed call
// without an attempt its first minutes) its reservation. A reservation whose attempt and sandbox are gone is stale, and a call
// closed at its estimate was never priced: neither is spend, so neither can hold a limit.
export const COUNTED = `case when s.status = 'estimated' then 0
  when s.status <> 'reserved' then s.cost_usd
  when a.state = 'running' or (s.attempt_id is null and s.at >= now() - interval '${KEYED_ABANDONED}')
    or exists (select 1 from core.sandboxes x where x.workspace_id = s.workspace_id and x.envelope = coalesce(s.parent_id, s.id) and x.state not in ('exited', 'collected')) then ${HELD}
  else 0 end`;
/** Whether a spend row (alias `s`) is a sandbox's envelope: a reservation for its harness calls, never a call itself. */
export const isEnvelope = (s: string) => `(${s}.parent_id is null and ${s}.component is not distinct from 'sandbox' and ${s}.effect_key not like '%:call')`;

// The day and month windows follow the owner's zone for the rest of the transaction; they are cut from each row's `at`,
// so a timezone change re-buckets past spend instead of leaving it in its old day.
async function inZone(tx: Tx, l: MeterLimits): Promise<void> {
  await tx.query("select set_config('timezone', $1, true)", [l.timezone ?? "UTC"]);
}

/**
 * The install's spend this day and month as `COUNTED` counts it, with what is spent alone (settled, and the day totals of
 * `core.spend_days`). Settled rows come from `spend_at` alone; only open reservations join their attempt. The meter's reconcile.
 */
export async function readTotals(tx: Tx, l: MeterLimits): Promise<Totals> {
  await inZone(tx, l);
  const { rows } = await tx.query(
    `select coalesce(sum(x.held) filter (where x.at::date = current_date), 0) as day, coalesce(sum(x.held), 0) as month,
            coalesce(sum(x.held) filter (where x.spent and x.at::date = current_date), 0) as spent_day, coalesce(sum(x.held) filter (where x.spent), 0) as spent_month
     from (select s.at, case when s.status = 'estimated' then 0 else s.cost_usd end as held, true as spent from core.spend s
             where s.status <> 'reserved' and s.at >= date_trunc('month', now())
           union all select s.at, ${COUNTED}, false from core.spend s left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
             where s.status = 'reserved' and s.at >= date_trunc('month', now())
           union all select i.day::timestamptz, i.usd, true from core.spend_days i where i.day >= date_trunc('month', now())) x`,
  );
  return parseTotals(rows[0]);
}

// The limits' total: the kernel's meter (base + what it admitted since), or with no meter (a caller outside the kernel) the
// database's now. An amount the meter's total would refuse gets one fresh read first (`refresh`), so only the database's
// own total refuses.
// The zone is set only where SQL cuts a window (`readTotals`, the envelope's day): a warm meter's check runs no query.
function totalsOf(tx: Tx, l: Limits): Promise<Totals> {
  return l.meter ? l.meter.totals(tx, l) : readTotals(tx, l);
}
async function totalsFor(tx: Tx, l: Limits, usd: number): Promise<Totals> {
  const t = await totalsOf(tx, l);
  return fits(t, usd, l) || !l.meter ? t : l.meter.refresh(tx, l);
}

// Spend for today and this month across the install, as the limits see it: the one reading the caps, the gate and the board share.
export async function spent(tx: Tx, l: Limits): Promise<PolicyInput["spend"]> {
  // The gate refuses a call once this total (`spentDay` below counts running reservations too) reaches a limit: as any refusal, only on a total read again first.
  const first = await totalsOf(tx, l);
  const t = l.meter && (first.day >= l.dayUsd || first.month >= l.monthUsd) ? await l.meter.refresh(tx, l) : first;
  return { spentDay: t.day, spentMonth: t.month, limitDay: l.dayUsd, limitMonth: l.monthUsd };
}

const checkUsd = (usd: number) => {
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`a model call's estimate must be a cost in dollars, got ${usd}`);
};
// One reservation per idempotency key (a keyed call's, an envelope's): only callers of the same key ever wait here; the
// limits themselves take no lock.
// Whether `usd` more fits under the day and month limits, counting running reservations or (`spentOnly`) only what is spent.
const fits = (t: Totals, usd: number, l: Limits, spentOnly = false) =>
  (spentOnly ? t.spentDay : t.day) + usd <= l.dayUsd + 1e-9 && (spentOnly ? t.spentMonth : t.month) + usd <= l.monthUsd + 1e-9;
// The same, with what the charge adds to each window apart.
const fitsEach = (t: Totals, add: { day: number; month: number }, l: Limits) => t.day + add.day <= l.dayUsd + 1e-9 && t.month + add.month <= l.monthUsd + 1e-9;

// A reservation whose call never returned a receipt settles visibly: at the provider's cost when it can tell
// (interrupted), else at the estimate. A lookup that throws stops the caller unless its `trueUp` catches.
type Closed = { id: string; status: string; cost: string };
async function priced(r: z.infer<typeof Reserved>, trueUp: TrueUp | undefined): Promise<Closed> {
  const cost = r.generation_id && trueUp ? await trueUp(r.generation_id) : undefined;
  return { id: r.id, status: cost === undefined ? "estimated" : "interrupted", cost: String(cost ?? r.reserved_usd) };
}
async function closeRows(tx: Tx, ws: string, closed: Closed[]): Promise<void> {
  if (!closed.length) return;
  await tx.query(
    `update core.spend s set status = v.status, cost_usd = v.cost from unnest($2::uuid[], $3::text[], $4::numeric[]) v(id, status, cost)
     where s.workspace_id = $1 and s.id = v.id and s.status = 'reserved'`,
    [ws, closed.map((c) => c.id), closed.map((c) => c.status), closed.map((c) => c.cost)],
  );
}
// One transaction per row, so rows of many workspaces (the reconciler's) never wait on each other's lookups.
async function close(store: Store, rows: z.infer<typeof Reserved>[], trueUp: TrueUp | undefined) {
  for (const r of rows) {
    const c = await priced(r, trueUp);
    await store.tx((tx) => closeRows(tx, r.workspace_id, [c]));
  }
}

// The request policy spend is attributed to: an attempt's own (null for every attempt the owner's work makes), checked against
// the shared outsider share with what it adds to the day and month totals before it is reserved. `delta` null: the caller
// checks once it knows what it adds (an envelope's child adds only the raise it needs).
async function attributed(tx: Tx, ws: WorkspaceId, o: { attempt: string | null } | { policy: string | null }, delta: Delta | null): Promise<{ policy: RequestPolicy | null } | Refusal> {
  const id = "policy" in o ? o.policy : o.attempt === null ? null : z.uuid().nullable().parse((await tx.query("select policy_id from core.attempts where workspace_id = $1 and id = $2", [ws, o.attempt])).rows[0]?.policy_id ?? null);
  const policy = await policyFor(tx, { ws, policy: id });
  if (policy === null || delta === null) return { policy };
  const v = await outsideBudget(tx, ws, policy, delta);
  return v.ok ? { policy } : refuse("request_limit", v.why);
}
type Delta = { day: number; month: number };
const both = (usd: number): Delta => ({ day: usd, month: usd });

async function reserve(store: Store, ref: AttemptRef, name: string, key: string, o: { estimateUsd: number; taskSince?: Date }, limitsOf: LimitsOf): Promise<{ id: string; meter?: SpendMeter }> {
  const usd = o.estimateUsd;
  checkUsd(usd);
  const out = await store.tx(async (tx) => {
    // Only an attempt that still holds its task may spend: a superseded worker gets no new paid call.
    if (!(await holds(tx, ref))) throw new PolicyRefused("stale_authority", "this attempt no longer holds the task");
    const limits = await limitsOf(tx, ref.ws);
    if (!fits(await totalsFor(tx, limits, usd), usd, limits)) throw new PolicyRefused("spend_limit", "the install's spend limit would be exceeded by this model call");
    const over = await taskOver(tx, ref.ws, ref.task, usd, limits, o.taskSince);
    if (over) throw new PolicyRefused("task_limit", over.why);
    const by = await attributed(tx, ref.ws, { attempt: ref.attempt }, both(usd));
    if ("kind" in by) throw new PolicyRefused("request_limit", by.why);
    const { rows } = await tx.query(
      `insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, policy_id)
       values ($1, $2, $3, $4, (select count(*) + 1 from core.spend where workspace_id = $1 and effect_key = $3), 'reserved', $5, $6) returning id`,
      [ref.ws, ref.attempt, key, name, usd, by.policy?.id ?? null],
    );
    return { id: z.string().parse(rows[0]?.id), ...(limits.meter ? { meter: limits.meter } : {}) };
  });
  out.meter?.add(usd);
  return out;
}

// SQL: a standing task (alias `t`): an agent's chat, one its agent marked standing, or one a subscription feeds. Its cap counts per owner-day, not over its life.
// What a task has spent toward its cap: its settled spend and running calls since `since` (a standing task's day; null for its
// whole life), and for a whole-life cap what retention pruned. `$1` is the workspace.
const taskSpent = (task: string, since: string) => `((select coalesce(sum(${COUNTED}), 0) from core.spend s join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
     where s.workspace_id = $1 and a.task_id = ${task} and (${since} is null or s.at >= ${since}))
  + case when ${since} is null then coalesce((select usd from core.task_spend_pruned where workspace_id = $1 and task_id = ${task}), 0) else 0 end)`;

// Phase 2's per-task cap: the refusal when `usd` more would pass it, else undefined.
async function taskOver(tx: Tx, ws: WorkspaceId, task: string, usd: number, limits: Limits, since?: Date): Promise<Refusal | undefined> {
  const cap = limits.taskUsd ?? TASK_USD;
  const { rows } = await tx.query(
    `with x as (select ${taskSpent("$2::uuid", "$3::timestamptz")} as usd) select usd::float8 as spent, usd + $4::numeric <= $5::numeric as fits from x`,
    [ws, task, since ?? null, usd, cap],
  );
  if (rows[0]?.fits === true) return undefined;
  const was = z.number().parse(rows[0]?.spent).toFixed(2);
  return refuse(
    "task_limit",
    `${CAP_REFUSAL}: this task's settled spend and running calls come to $${was} of $${cap.toFixed(2)} (settings.task_usd) and its next call needs $${usd.toFixed(2)}, so its agent stops here. It runs again by itself once there is room for that; otherwise split what is left into new tasks, or the owner can raise task_usd in Settings.`,
  );
}

/** What one task has spent toward its whole-life cap, counted as the cap counts it (settled spend and running calls only). */
export async function taskSpentUsd(tx: Tx, ws: WorkspaceId, task: string): Promise<number> {
  const { rows } = await tx.query(`select ${taskSpent("$2::uuid", "null::timestamptz")}::float8 as usd`, [ws, task]);
  return z.number().parse(rows[0]?.usd);
}

/**
 * The open tasks that have spent the most toward their cap, counted as `taskSpent` counts it (a standing task, an agent's
 * chat or a task a subscription feeds, from the start of the owner's day at `now`; any other for its whole life with its
 * pruned spend), aggregated over the ledger in one pass before ranking.
 */
export async function openTaskSpend(tx: Tx, ws: WorkspaceId, o: { now: Date; timezone: string; limit: number }): Promise<{ task: string; spent: number }[]> {
  // Three narrow aggregates instead of one `COUNTED` over every row: settled spend reads two columns, and only the few
  // reservations (`spend_reserved`) evaluate the running-call expression. A task's `since` is one instant (the owner's day
  // start, cut once in `d`), so every row test is a range on `at`.
  const { rows } = await tx.query(
    `with d as (select date_trunc('day', $3::timestamptz at time zone $4) at time zone $4 as start),
     o as (
       select t.id, case when ${STANDING("t")}
         then d.start end as since
       from core.tasks t cross join d
       where t.workspace_id = $1 and ${OPEN_TASK("t")}),
     settled as (
       select a.task_id, sum(case when s.status = 'estimated' then 0 else s.cost_usd end) as usd
       from core.spend s join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id join o on o.id = a.task_id
       where s.workspace_id = $1 and s.status <> 'reserved' and s.at >= coalesce(o.since, '-infinity'::timestamptz) group by a.task_id),
     running as (
       select a.task_id, sum(${COUNTED}) as usd
       from core.spend s join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id join o on o.id = a.task_id
       where s.workspace_id = $1 and s.status = 'reserved' and s.at >= coalesce(o.since, '-infinity'::timestamptz) group by a.task_id),
     before as (
       select o.id, coalesce(p.usd, 0) as usd
       from o left join core.task_spend_pruned p on p.workspace_id = $1 and p.task_id = o.id where o.since is null)
     select o.id as task, (coalesce(st.usd, 0) + coalesce(r.usd, 0) + coalesce(before.usd, 0))::float8 as spent
     from o left join settled st on st.task_id = o.id left join running r on r.task_id = o.id left join before on before.id = o.id
     where coalesce(st.usd, 0) + coalesce(r.usd, 0) + coalesce(before.usd, 0) > 0 order by spent desc, o.id limit $2`,
    [ws, o.limit, o.now, o.timezone],
  );
  return rows.map((r) => z.object({ task: z.string(), spent: z.number() }).parse(r));
}

// Steps 0-4 of a paid call: the stored output, closing an earlier try's reservation, the reservation, the call, then
// settlement and the stored output in one transaction.
async function bill<T>(d: BillingDeps, ref: AttemptRef, item: string, name: string, o: BilledOpts<T>): Promise<T> {
  const { store } = d;
  const ws = ref.ws;
  const stored = await store.tx((tx) => tx.query("select output from core.model_outputs where workspace_id = $1 and work_item = $2 and step = $3", [ws, item, name]));
  if (stored.rows[0]) return o.schema.parse(stored.rows[0].output);
  const key = d.effectKey(item, name);
  const earlier = await store.tx((tx) =>
    tx.query("select workspace_id, id, reserved_usd, generation_id from core.spend where workspace_id = $1 and effect_key = $2 and status = 'reserved'", [ws, key]),
  );
  await close(store, earlier.rows.map((r) => Reserved.parse(r)), d.trueUp);
  const { id, meter } = await reserve(store, ref, name, key, o, d.limits);
  let out: Awaited<ReturnType<typeof o.call>>;
  try {
    out = await o.call(o.signal ?? new AbortController().signal, key, id);
  } catch (err) {
    // A failure the vendor billed settled its row at what it reported (`noteCall`): the running total follows it.
    if (meter) {
      const { rows } = await store.tx((tx) => tx.query("select cost_usd from core.spend where workspace_id = $1 and id = $2 and status = 'settled'", [ws, id]));
      if (rows[0]) meter.add(z.coerce.number().parse(rows[0].cost_usd) - o.estimateUsd);
    }
    throw err;
  }
  const r = out.receipt;
  // An output that fails its schema still costs money: the receipt settles first, and only a valid output is kept.
  const valid = o.schema.safeParse(out.value);
  const settled = await store.tx(async (tx) => {
    await settle(tx, { ws, id }, r);
    if (!valid.success) return { invalid: valid.error };
    // The first output wins, so a zombie's late call can never replace what the journal already acted on.
    await tx.query(
      "insert into core.model_outputs (workspace_id, work_item, step, output, generation_id) values ($1, $2, $3, $4, $5) on conflict do nothing",
      [ws, item, name, JSON.stringify(out.value), r.generationId ?? null],
    );
    const { rows } = await tx.query("select output from core.model_outputs where workspace_id = $1 and work_item = $2 and step = $3", [ws, item, name]);
    return { output: o.schema.parse(rows[0]?.output) };
  });
  // The call's estimate becomes its cost in the running total.
  if (r.costUsd !== undefined) meter?.add(r.costUsd - o.estimateUsd);
  if ("invalid" in settled) throw settled.invalid;
  return settled.output;
}

// A paid call outside an engine step (the reviewer, inside `<name>:review`): the same reservation path and the same
// replay from core.model_outputs, so a rerun after settlement buys nothing twice.
export async function billedCall<T>(ref: AttemptRef, step: string, o: BilledOpts<T>, d: BillingDeps): Promise<T> {
  const { rows } = await d.store.tx((tx) => tx.query("select work_item from core.attempts where workspace_id = $1 and id = $2", [ref.ws, ref.attempt]));
  const item = z.string().optional().parse(rows[0]?.work_item);
  if (!item) throw new PolicyRefused("stale_authority", "this attempt no longer holds the task");
  return bill(d, ref, item, step, o);
}

// The attempt's journaled model call: one engine step around `billedCall`'s path.
export function modelStep(store: Store, a: ModelAttempt, d: { limits: LimitsOf; trueUp?: TrueUp }): ModelStep {
  const deps: BillingDeps = { store, limits: d.limits, ...(d.trueUp ? { trueUp: d.trueUp } : {}), effectKey: (_item, name) => a.effectKey(name) };
  return (name, o) => a.step(name, () => bill(deps, a.ref, a.item, name, o));
}

// A spend row a by-id write names: a model call's own row (an attempt's or a keyed one), or with `child` a harness call
// under a sandbox's envelope. The kind is part of the WHERE clause, so these writes never land on an envelope.
export type SpendRow = SpendRef & { child?: true };
const rowIs = (r: SpendRow) => (r.child ? "s.parent_id is not null" : `s.parent_id is null and not ${isEnvelope("s")}`);

// Names the provider's generation on this one reservation, never on another try's row of the same effect key; a child's
// as soon as the stream shows it, so a cut-off call is trued up.
export async function stampGeneration(tx: Tx, r: SpendRow, generationId: string): Promise<void> {
  await tx.query(`update core.spend s set generation_id = $3 where s.workspace_id = $1 and s.id = $2 and ${rowIs(r)} and s.status = 'reserved'`, [r.ws, r.id, generationId]);
}

// A call that produced nothing billable cost nothing: refused (a 4xx other than a timeout, in its answer or in its stream
// before any output, even after it named a generation), or failed before any generation started (a connect error, a 5xx
// with no generation id), even when a retry or the reconciler already closed its reservation at the estimate.
export async function releaseUnstarted(tx: Tx, r: SpendRow, call?: CallRecord): Promise<void> {
  await tx.query(
    `update core.spend s set status = 'settled', cost_usd = 0, tokens = '{}', ${recordSet(3)} where s.workspace_id = $1 and s.id = $2 and ${rowIs(r)} and s.status in ('reserved', 'estimated')`,
    [r.ws, r.id, ...recordArgs(call)],
  );
}

/** What a finished call settles at: its cost (absent, its reservation), and the generation and model when it names them. */
type Settlement = { costUsd?: number | undefined; generationId?: string | undefined; model?: string; tokens: object; call?: CallRecord | undefined };
// A receipt that lands after a retry or the reconciler closed the row at its estimate still settles it, at the real cost.
export async function settle(tx: Tx, r: SpendRow, s: Settlement): Promise<void> {
  await tx.query(
    `update core.spend s set status = 'settled', cost_usd = coalesce($3, reserved_usd), generation_id = coalesce($4, generation_id), model = coalesce($5, model), tokens = $6, ${recordSet(7)}
     where s.workspace_id = $1 and s.id = $2 and ${rowIs(r)} and s.status in ('reserved', 'estimated')`,
    [r.ws, r.id, s.costUsd ?? null, s.generationId ?? null, s.model ?? null, JSON.stringify(s.tokens), ...recordArgs(s.call)],
  );
}

// Records how a try came to when nothing settles its row now (an ambiguous end): the row stays held for the true-up. A
// failure that reported what it used (`spent`) settles at that instead.
export async function noteCall(tx: Tx, ws: WorkspaceId, reservationId: string, call: CallRecord, spent?: { tokens: object; costUsd?: number | undefined }): Promise<void> {
  if (spent) return settle(tx, { ws, id: reservationId }, { ...spent, call });
  await tx.query(`update core.spend set ${recordSet(3)} where workspace_id = $1 and id = $2 and status in ('reserved', 'estimated')`, [ws, reservationId, ...recordArgs(call)]);
}

export type KeyedStatus = "reserved" | "settled" | "interrupted" | "estimated";
// A workspace reservation with no attempt (search embeddings): the install's day and month limits, no task cap. Only a
// `fresh` reservation may call the provider; a key already held returns its recorded row and status, so a retry or a
// racing caller never pays twice.
export async function reserveKeyed(
  tx: Tx,
  ws: WorkspaceId,
  // `policy`: the request policy the call is for (an outsider's item's triage), counted toward the outsider share. `outside`: a
  // call for someone else made before their policy exists (admission's routing step): refused once the outsider share is used.
  o: { key: string; component: string; estimateUsd: number; model?: string; provider?: string; policy?: string | null; outside?: true },
  limits: Limits | LimitsOf,
): Promise<{ id: string; fresh: boolean; status: KeyedStatus } | Refusal> {
  checkUsd(o.estimateUsd);
  const l = typeof limits === "function" ? await limits(tx, ws) : limits;
  await lockSpendKey(tx, ws, o.key);
  const { rows: had } = await tx.query("select id, status from core.spend where workspace_id = $1 and effect_key = $2 and attempt_id is null", [ws, o.key]);
  if (had[0]) return { id: z.string().parse(had[0].id), fresh: false, status: z.enum(["reserved", "settled", "interrupted", "estimated"]).parse(had[0].status) };
  if (!fits(await totalsFor(tx, l, o.estimateUsd), o.estimateUsd, l)) return refuse("spend_limit", "the install's spend limit would be exceeded by this call");
  const by = await attributed(tx, ws, { policy: o.policy ?? null }, both(o.estimateUsd));
  if ("kind" in by) return by;
  if (o.outside && by.policy === null) {
    const v = await outsideShare(tx, both(o.estimateUsd));
    if (!v.ok) return refuse("request_limit", v.why);
  }
  const { rows } = await tx.query(
    "insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, component, policy_id, model, provider) values ($1, $2, $3, 1, 'reserved', $4, $3, $5, $6, $7) returning id",
    [ws, o.key, o.component, o.estimateUsd, by.policy?.id ?? null, o.model ?? null, o.provider ?? null],
  );
  const meter = l.meter;
  if (meter) afterCommit(tx, () => meter.add(o.estimateUsd));
  return { id: z.string().parse(rows[0]?.id), fresh: true, status: "reserved" };
}

/** A keyed reservation's billing, bound to the install's limits: a model call outside an attempt reserves and settles here. */
export type KeyedBilling = {
  reserveKeyed(tx: Tx, ws: WorkspaceId, o: { key: string; component: string; estimateUsd: number; model?: string; provider?: string }): Promise<{ id: string; fresh: boolean; status: KeyedStatus } | Refusal>;
  settle(tx: Tx, r: SpendRow, s: Settlement): Promise<void>;
};

// Reservations left by attempts that are no longer running (crashed, refused, superseded), and keyed reservations past
// any call's length, settle as interrupted or estimated.
export async function reconcileSpend(store: Store, trueUp?: TrueUp): Promise<void> {
  const { rows } = await store.tx((tx) =>
    tx.query(
      `select s.workspace_id, s.id, s.reserved_usd, s.generation_id, ${isEnvelope("s")} as envelope from core.spend s
       left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
       where s.status = 'reserved'
         and ((s.attempt_id is not null and a.state is distinct from 'running') or (s.attempt_id is null and s.at < now() - interval '${KEYED_ABANDONED}'))
         -- Sandbox spend outlives the attempt that launched it: only the sandbox reconciler settles it while the box lives.
         and not exists (select 1 from core.sandboxes x where x.workspace_id = s.workspace_id and x.envelope = coalesce(s.parent_id, s.id)
                         and x.state not in ('exited', 'collected'))`,
    ),
  );
  // An envelope only reserved room for its children, so it settles at nothing once they are settled.
  const envelopes = rows.filter((r) => r.envelope === true);
  await close(store, rows.filter((r) => r.envelope !== true).map((r) => Reserved.parse(r)), trueUp);
  for (const e of envelopes) await store.tx((tx) => closeEnvelope(tx, { ws: WorkspaceId.parse(e.workspace_id), id: z.string().parse(e.id) }, trueUp ? { trueUp } : {}));
}

// Spend envelopes: a sandbox's harness calls bill as child rows of one reservation that belongs to the session's work
// item (or to a check), not to an attempt. Envelope sizes are reservation steps, never caps: an envelope extends until
// the install's day or month limit, or the task's cap, refuses.
export const envelopeUsd = 5;
const CENT = 0.01;
/** Whether the live settled day and month totals leave room for one minimum call; running reservations are temporary. */
export async function hasSpendRoom(tx: Tx, l: Limits): Promise<boolean> {
  return fits(await readTotals(tx, l), CENT, l, true);
}
const envelopeStepUsd = 5;
// `since`: a standing run's window, the owner-day start; its envelope and children count toward the task's cap from then
// (a whole-life cap when absent), the same window the loop's own calls use.
type EnvelopeOwner = { workItem: string; attempt: AttemptRef; since?: Date } | { ws: WorkspaceId; check: string };
// A spend row, always named with its workspace.
export type SpendRef = { ws: WorkspaceId; id: string };
const Envelope = z.object({
  attempt_id: z.string().nullable(),
  effect_key: z.string(),
  step: z.string(),
  status: z.string(),
  reserved_usd: z.coerce.number(),
  used: z.coerce.number(),
  task_id: z.string().nullable(),
  since: z.date().nullable(),
  today: z.boolean(),
  this_month: z.boolean(),
});

// Rolls a charge back when its result breaks a limit: the check runs on the state after the change, so a call only
// passes when the ledger it leaves fits, whatever day the envelope was reserved on.
class OverLimit extends Error {
  readonly refusal: Refusal;
  constructor(refusal: Refusal) {
    super(refusal.why);
    this.refusal = refusal;
  }
}

// Inside the caller's transaction, so a refusal later in it rolls the hold back too. Idempotent per (owner, step): keyed
// by the work item, so a retry or contract successor finds the same envelope. A session's caller must still hold its
// task at its fence, on this work item.
export async function reserveEnvelope(tx: Tx, owner: EnvelopeOwner, step: string, usd: number, limits: Limits): Promise<{ id: string } | Refusal> {
  const ws = "check" in owner ? owner.ws : owner.attempt.ws;
  if (!("check" in owner)) {
    const h = await held(tx, owner.attempt);
    if (!h || staleWhy(runOf(h, owner.attempt)) || h.work_item !== owner.workItem) return refuse("stale_authority", "this attempt no longer holds the task");
  }
  const key = "check" in owner ? `envelope:check:${owner.check}:${step}` : `envelope:${owner.workItem}:${step}`;
  await lockSpendKey(tx, ws, key);
  const { rows: had } = await tx.query("select id from core.spend where workspace_id = $1 and effect_key = $2 and parent_id is null", [ws, key]);
  if (had[0]) return { id: z.string().parse(had[0].id) };
  // A run starts while at least a cent is left: its envelope is then sized to what is left. Room taken only by reservations
  // still open (a burst of launches) frees as they settle: `spend_held`, worth trying again later;
  // spend that has happened is the limit itself.
  const t = await totalsFor(tx, limits, CENT);
  if (!fits(t, CENT, limits)) return fits(t, CENT, limits, true) ? refuse("spend_held", "open reservations hold what is left under the spend limits for now") : refuse("spend_limit", "the install's spend limit would be exceeded by this session's spend envelope");
  if (!("check" in owner)) {
    const over = await taskOver(tx, ws, owner.attempt.task, CENT, limits, owner.since);
    if (over) return over;
  }
  // The envelope holds what is left under the day, month and task limits when that is less than its size, as the
  // per-call check let a run start with any spend left; each call is still checked as it is charged.
  const left = await headroom(tx, t, limits, "check" in owner ? undefined : { ws, task: owner.attempt.task, since: owner.since });
  const by = await attributed(tx, ws, { attempt: "check" in owner ? null : owner.attempt.attempt }, both(usd));
  if ("kind" in by) return by;
  const { rows } = await tx.query(
    "insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, component, since, policy_id) values ($1, $2, $3, $4, 1, 'reserved', least($5::numeric, $7::numeric), 'sandbox', $6, $8) returning id, reserved_usd",
    [ws, "check" in owner ? null : owner.attempt.attempt, key, step, usd, "check" in owner ? null : (owner.since ?? null), left, by.policy?.id ?? null],
  );
  const meter = limits.meter;
  const hold = z.coerce.number().parse(rows[0]?.reserved_usd);
  if (meter) afterCommit(tx, () => meter.add(hold));
  return { id: z.string().parse(rows[0]?.id) };
}

// What is left under the day and month limits (from the total `t`) and, for a task, its cap: the least of them, never below zero.
async function headroom(tx: Tx, t: Totals, l: Limits, task?: { ws: WorkspaceId; task: string; since?: Date | undefined }): Promise<string> {
  const install = (Math.round(Math.max(0, Math.min(l.dayUsd - t.day, l.monthUsd - t.month)) * 1e6) / 1e6).toString();
  if (!task) return install;
  const { rows } = await tx.query(`select greatest(0, least($4::numeric, $5::numeric - ${taskSpent("$2::uuid", "$3::timestamptz")}))::text as left`, [task.ws, task.task, task.since ?? null, install, l.taskUsd ?? TASK_USD]);
  return z.string().parse(rows[0]?.left);
}

// A harness call's reservation under its envelope. Past the envelope it raises the envelope by at least a step. The
// day and month limits are checked on the total with the raise added (a call within its envelope adds nothing, so it is
// refused only once the total is over), the task's cap on the ledger the charge leaves. The envelope's row lock orders
// its own calls.
export async function chargeChild(store: Store, env: SpendRef, estimateUsd: number, model: string, limitsOf: Limits | LimitsOf, output?: { max: number; fixedUsd: number; perTokenUsd: number }): Promise<{ id: string; output?: number } | Refusal> {
  checkUsd(estimateUsd);
  if (output) {
    checkUsd(output.fixedUsd);
    checkUsd(output.perTokenUsd);
    if (!Number.isSafeInteger(output.max) || output.max < 1) throw new Error("the output ceiling must be a positive whole number");
  }
  try {
    const out = await store.tx(async (tx) => {
      const limits = typeof limitsOf === "function" ? await limitsOf(tx, env.ws) : limitsOf;
      const { rows } = await tx.query(
        `select e.attempt_id, e.effect_key, e.step, e.status, e.reserved_usd, e.since, a.task_id,
                coalesce((select sum(coalesce(c.cost_usd, c.reserved_usd)) from core.spend c where c.workspace_id = e.workspace_id and c.parent_id = e.id), 0) as used,
                (e.at at time zone $3)::date = (now() at time zone $3)::date as today,
                date_trunc('month', e.at at time zone $3) = date_trunc('month', now() at time zone $3) as this_month
         from core.spend e left join core.attempts a on a.workspace_id = e.workspace_id and a.id = e.attempt_id
         where e.workspace_id = $1 and e.id = $2 and e.parent_id is null for update of e`,
        [env.ws, env.id, limits.timezone ?? "UTC"],
      );
      if (!rows[0]) return refuse("envelope_closed", "this session's spend envelope does not exist");
      const e = Envelope.parse(rows[0]);
      if (e.status !== "reserved") return refuse("envelope_closed", "this session's spend envelope is closed");
      // A standing run's window is the owner's day of each charge: one that runs past midnight starts the new day afresh.
      let since: Date | undefined;
      if (e.since) {
        await inZone(tx, limits);
        since = z.date().parse((await tx.query("select greatest($1::timestamptz, date_trunc('day', now())) as since", [e.since])).rows[0]?.since);
      }
      // What the charge adds to a window: a child counts in today's, its envelope in the window it was reserved in. So in the
      // envelope's own window the charge adds only the raise; in a later one (an envelope from before midnight) the whole call.
      let tokens = output?.max;
      let usd = estimateUsd;
      const by = await attributed(tx, env.ws, { attempt: e.attempt_id }, null);
      if ("kind" in by) return by;
      while (true) {
        await tx.query("savepoint output_fit");
        const adds = (raised: number) => ({ day: e.today ? raised : usd, month: e.this_month ? raised : usd });
        // Read before the child lands, so a meterless total never counts the raise that covers it twice; a total the least
        // raise this charge needs would pass is read again first.
        const least = adds(Math.max(0, e.used + usd - e.reserved_usd));
        const t = await totalsFor(tx, limits, Math.max(least.day, least.month));
        const { rows: child } = await tx.query(
          `insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, model, parent_id, component, policy_id)
         values ($1, $2, $3, $4, (select count(*) + 1 from core.spend where workspace_id = $1 and parent_id = $5), 'reserved', $6, $7, $5, 'sandbox', $8) returning id`,
          [env.ws, e.attempt_id, `${e.effect_key}:call`, e.step, env.id, usd, model, by.policy?.id ?? null],
        );
        // A full step first, so a long session raises rarely; just the shortfall when a step would pass a limit, so the
        // step size never acts as a second cap. Amounts stay in numeric: the shortfall is exact to the cent.
        const CHILDREN = "(select coalesce(sum(coalesce(c.cost_usd, c.reserved_usd)), 0) from core.spend c where c.workspace_id = $1 and c.parent_id = $2)";
        const short = await tx.query(`select ${CHILDREN} > reserved_usd as short from core.spend where workspace_id = $1 and id = $2`, [env.ws, env.id]);
        const raises = short.rows[0]?.short === true ? [`greatest(reserved_usd + $3::numeric, ${CHILDREN})`, `greatest(reserved_usd, ${CHILDREN})`] : [null];
        let refusal: Refusal | undefined;
        let raised = 0;
        for (const to of raises) {
          await tx.query("savepoint envelope_raise");
          raised = to
            ? z.coerce.number().parse((await tx.query(`update core.spend set reserved_usd = ${to} where workspace_id = $1 and id = $2 returning reserved_usd`, to.includes("$3") ? [env.ws, env.id, envelopeStepUsd] : [env.ws, env.id])).rows[0]?.reserved_usd) - e.reserved_usd
            : 0;
          refusal = fitsEach(t, adds(raised), limits)
            ? e.task_id
              ? await taskOver(tx, env.ws, e.task_id, 0, limits, since)
              : undefined
            : refuse("spend_limit", "the install's spend limit would be exceeded by this model call");
          // The outsider share is a limit like the others: a full step that passes it falls back to the exact shortfall.
          if (!refusal && by.policy) {
            // The child and the raise are already in the ledger the share sums, so nothing more is added to it.
            const v = await outsideBudget(tx, env.ws, by.policy, { day: 0, month: 0 });
            if (!v.ok) refusal = refuse("request_limit", v.why);
          }
          if (!refusal) break;
          await tx.query("rollback to savepoint envelope_raise");
        }
        if (refusal) {
          if (!output || tokens === undefined || tokens <= 1 || output.perTokenUsd === 0) throw new OverLimit(refusal);
          await tx.query("rollback to savepoint output_fit");
          tokens = Math.max(1, Math.floor(tokens / 2));
          usd = output.fixedUsd + tokens * output.perTokenUsd;
          continue;
        }
        const added = adds(raised);
        // The meter counts one amount toward both windows: the larger keeps neither short (an over-count only reads again first).
        return { id: z.string().parse(child[0]?.id), added: Math.max(added.day, added.month), meter: limits.meter, ...(tokens === undefined ? {} : { output: tokens }) };
      }
    });
    if ("kind" in out) return out;
    out.meter?.add(out.added);
    return { id: out.id, ...(out.output === undefined ? {} : { output: out.output }) };
  } catch (err) {
    if (err instanceof OverLimit) return err.refusal;
    throw err;
  }
}

// A plan session's cost, as Claude Code reported it when the box ended: a settled child of its envelope (an API-equivalent
// estimate the plan pays). Never refused: it is already spent.
export async function recordPlanCost(tx: Tx, env: SpendRef, costUsd: number, model: string, call?: CallRecord): Promise<void> {
  // A zero or unreported cost still leaves its outcome row (one per CLI invocation); a call with neither says nothing.
  if (!Number.isFinite(costUsd) || costUsd < 0 || (costUsd === 0 && !call)) return;
  await tx.query(
    `insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, model, parent_id, component, tokens, latency_ms, first_token_ms, outcome, http_status, provider, policy_id)
     select e.workspace_id, e.attempt_id, e.effect_key || ':plan', e.step, (select count(*) + 1 from core.spend where workspace_id = $1 and parent_id = $2),
            'settled', $3, $3, $4, e.id, 'sandbox', '{}', $5, $6, $7, $8, $9, e.policy_id
     from core.spend e where e.workspace_id = $1 and e.id = $2 and e.parent_id is null and e.status = 'reserved'`,
    [env.ws, env.id, costUsd, model, ...recordArgs(call)],
  );
}

// A child whose call is over but that nothing priced (a stream cut before its usage, a 5xx that named a generation, with the
// vendor's record not yet there): closed at its estimate now, as `closeEnvelope` would hours later, so its worst-case hold no
// longer counts against the task's cap or the install's limits while the session runs. `settleEstimates` prices it from the
// vendor's record, or at nothing when the vendor never billed one.
export async function leaveUnpriced(store: Store, c: SpendRef, call?: CallRecord): Promise<void> {
  await store.tx((tx) =>
    tx.query(`update core.spend set status = 'estimated', cost_usd = reserved_usd, ${recordSet(3)} where workspace_id = $1 and id = $2 and parent_id is not null and status = 'reserved'`, [c.ws, c.id, ...recordArgs(call)]),
  );
}

// Settles a finished sandbox's spend: open children at the provider's cost when it can tell (interrupted), else at their
// estimate; the envelope itself at nothing, since only its children were spent. The envelope is locked first, so a
// charge either lands before the scan or finds the envelope closed.
export async function closeEnvelope(tx: Tx, env: SpendRef, o: { trueUp?: TrueUp } = {}): Promise<void> {
  await tx.query("select 1 from core.spend where workspace_id = $1 and id = $2 for update", [env.ws, env.id]);
  await interruptChildren(tx, env, o);
  await tx.query("update core.spend set status = 'settled', cost_usd = 0 where workspace_id = $1 and id = $2 and parent_id is null and status = 'reserved'", [env.ws, env.id]);
}

// An envelope's open children settle as interrupted (trued up by their generation) or estimated; `before`: only those
// reserved before then (a kernel that started since cannot be streaming them), and the envelope stays open.
export async function interruptChildren(tx: Tx, env: SpendRef, o: { trueUp?: TrueUp; before?: Date } = {}): Promise<void> {
  const { rows } = await tx.query(
    "select workspace_id, id, reserved_usd, generation_id from core.spend where workspace_id = $1 and parent_id = $2 and status = 'reserved' and ($3::timestamptz is null or at < $3) for update",
    [env.ws, env.id, o.before ?? null],
  );
  // Every provider lookup first, then one update: spend's trigger then takes its bins once, in order, with no lookup waiting
  // inside. A lookup that fails settles at the estimate, as one that returns no cost does.
  const trueUp = o.trueUp;
  const lenient = trueUp ? (g: string) => trueUp(g).catch(() => undefined) : undefined;
  const closed: Closed[] = [];
  for (const r of rows.map((x) => Reserved.parse(x))) closed.push(await priced(r, lenient));
  await closeRows(tx, env.ws, closed);
}

/** What a vendor says of a generation id: its cost, or `absent` when it has no such generation (it never billed one). */
export type GenerationRecord = { cost: number } | "absent";
export type GenerationLookup = (generationId: string) => Promise<GenerationRecord | undefined>;
// A record can lag its call, so a lookup waits this long; a row that names no generation and reported no usage never
// started one, and a vendor that cannot answer for a named one is left this long before the row stops counting.
const LOOKUP_AFTER = "1 hour";
const UNNAMED_ZERO_AFTER = "24 hours";
const UNVERIFIED_ZERO_AFTER = "7 days";
const LOOKUPS_AT_ONCE = 8;
const Estimated = z.object({ workspace_id: z.string(), id: z.string(), generation_id: z.string().nullable(), unnamed_old: z.boolean(), unverified_old: z.boolean() });

/**
 * Settles the calls closed at their reservation because nothing priced them (`estimated`): at the vendor's own cost when its
 * record of the generation has one, at nothing when it has no such generation, and, when it cannot say, at nothing once
 * the row is old enough that no call can still be running (recorded on the row). A row that reported usage is left. Never
 * invents a cost; returns how many rows it settled, at most `limit` oldest first.
 */
export async function settleEstimates(store: Store, lookup: GenerationLookup | undefined, limit = 200): Promise<number> {
  const { rows } = await store.tx((tx) =>
    tx.query(
      `select workspace_id, id, generation_id, (at < now() - interval '${UNNAMED_ZERO_AFTER}') as unnamed_old, (at < now() - interval '${UNVERIFIED_ZERO_AFTER}') as unverified_old
       from core.spend where status = 'estimated' and at < now() - interval '${LOOKUP_AFTER}'
         and coalesce((tokens->>'input')::numeric, 0) + coalesce((tokens->>'output')::numeric, 0) = 0
       order by at limit $1`,
      [limit],
    ),
  );
  const todo = rows.map((r) => Estimated.parse(r));
  let settled = 0;
  const zero = async (r: z.infer<typeof Estimated>, why: string) => {
    await store.tx((tx) =>
      tx.query(
        "update core.spend set status = 'settled', cost_usd = 0, tokens = coalesce(tokens, '{}'::jsonb) || jsonb_build_object('reconciled', $3::text, 'reconciled_at', now()) where workspace_id = $1 and id = $2 and status = 'estimated'",
        [r.workspace_id, r.id, why],
      ),
    );
    settled++;
  };
  const one = async (r: z.infer<typeof Estimated>) => {
    const rec = r.generation_id && lookup ? await lookup(r.generation_id).catch(() => undefined) : undefined;
    if (rec && rec !== "absent") {
      await store.tx((tx) => tx.query("update core.spend set status = 'interrupted', cost_usd = $3 where workspace_id = $1 and id = $2 and status = 'estimated'", [r.workspace_id, r.id, rec.cost]));
      settled++;
    } else if (rec === "absent") await zero(r, "the provider has no record of this generation: it never billed one");
    else if (!r.generation_id && r.unnamed_old) await zero(r, "no generation was started and no usage was reported");
    else if (r.generation_id && r.unverified_old) await zero(r, "the provider could not price this generation for 7 days and no usage was reported");
  };
  for (let i = 0; i < todo.length; i += LOOKUPS_AT_ONCE) await Promise.all(todo.slice(i, i + LOOKUPS_AT_ONCE).map(one));
  return settled;
}

/**
 * The open tasks whose last attempt failed at the per-task cap, that are waiting for a retry, and whose counted spend has
 * since fallen back far enough (settled spend and running calls, as the cap counts them) to take another step.
 */
export async function cappedTasks(tx: Tx, ws: WorkspaceId, o: { now: Date; timezone: string; cap: number }): Promise<{ agent: string; task: string }[]> {
  const { rows } = await tx.query(
    // Room for what the refused call said it needs (its refusal names it) and for at least a step: a launch asks a cent and is sized to what is left.
    `with o as (
       select t.id, p.agent_id, l.why, case when ${STANDING("t")}
         then date_trunc('day', $2::timestamptz at time zone $3) at time zone $3 end as since
       from core.tasks t join core.pending p on p.workspace_id = t.workspace_id and p.task_id = t.id
       join lateral (select a.state, a.why from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id order by a.started_at desc limit 1) l
         on l.state = 'failed' and l.why like $4 || '%'
       where t.workspace_id = $1 and ${OPEN_TASK("t")} and t.merged_into is null
         and ${FAILED("p")} and p.item is not null)
     select o.id as task, o.agent_id as agent from o
     where ${taskSpent("o.id", "o.since")} + greatest(coalesce(substring(o.why from 'needs [$]([0-9.]+)')::numeric, 0), least($5::numeric, $6::numeric / 2)) <= $6::numeric`,
    [ws, o.now, o.timezone, CAP_REFUSAL, envelopeStepUsd, o.cap],
  );
  return rows.map((r) => z.object({ task: z.string(), agent: z.string() }).parse(r));
}

/**
 * The open tasks whose pending item parked after the latest attempt ended at the install's own spend limit, when the
 * install's day and month limits have room for a next step. One row per task; a running or owed item is left
 * alone (`PARKED` requires no newer revision and no live run).
 */
export async function installLimitTasks(tx: Tx, ws: WorkspaceId, limits: Limits): Promise<{ agent: string; task: string; item: string; fails: number; endedAt: Date }[]> {
  const { rows } = await tx.query(
    `select distinct on (t.id) t.id as task, p.agent_id as agent, p.item, p.fails, l.ended_at as "endedAt"
     from core.tasks t
     join core.pending p on p.workspace_id = t.workspace_id and p.task_id = t.id
     join lateral (
       select a.outcome, a.ended_at from core.attempts a
       where a.workspace_id = t.workspace_id and a.task_id = t.id
       order by a.started_at desc, a.id desc limit 1
     ) l on l.outcome->>'code' = 'spend_limit'
     where t.workspace_id = $1 and ${OPEN_TASK("t")} and t.merged_into is null
       and ${PARKED("p")} and p.item is not null
     order by t.id, l.ended_at desc, p.item`,
    [ws],
  );
  if (!rows.length || !fits(await totalsFor(tx, limits, CENT), CENT, limits)) return [];
  return rows.map((r) => z.object({ task: z.string(), agent: z.string(), item: z.string(), fails: z.number(), endedAt: z.date() }).parse(r));
}
