import { z } from "zod";
import { refuse, type AttemptRef, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { holds } from "./held.ts";
import type { PolicyInput } from "./decide.ts";

// `taskUsd` is the per-task cap (settings.task_usd); absent, today's default. `timezone`: the owner's IANA zone, whose
// midnight starts a new day and month of spend; absent, the database's.
export type Limits = { dayUsd: number; monthUsd: number; taskUsd?: number; timezone?: string };
export const TASK_USD = 20;
export type TrueUp = (generationId: string) => Promise<number | undefined>;
export type Receipt = { generationId?: string; costUsd?: number; model: string; tokens: object };
export type BilledOpts<T> = {
  schema: z.ZodType<T>;
  estimateUsd: number;
  // Counts the task's spend only from here: a standing task (chat, a subscription's task) is capped per owner-day.
  taskSince?: Date;
  // `reservationId` names this try's core.spend row, for `stampGeneration` and `releaseUnstarted`.
  call: (signal: AbortSignal, effectKey: string, reservationId: string) => Promise<{ value: T; receipt: Receipt }>;
};
export type ModelStep = <T>(name: string, o: BilledOpts<T>) => Promise<T>;
// The engine's journaled step, passed in so policy stays below the engine.
type Step = <T>(name: string, fn: () => Promise<T>) => Promise<T>;
export type ModelAttempt = { ref: AttemptRef; item: string; step: Step; effectKey(name: string): string };
// Read inside the reservation's transaction, after the spend lock, so a committed settings save binds the next call.
export type LimitsOf = (tx: Tx, ws: WorkspaceId) => Limits | Promise<Limits>;
export type BillingDeps = { store: Store; limits: LimitsOf; trueUp?: TrueUp; effectKey(item: string, name: string): string };

// A model call policy refused: the attempt ends with this code, never retried.
export class PolicyRefused extends Error {
  readonly code: "spend_limit" | "task_limit" | "stale_authority";
  constructor(code: "spend_limit" | "task_limit" | "stale_authority", why: string) {
    super(why);
    this.code = code;
  }
}

const Sums = z.object({ day: z.coerce.number(), month: z.coerce.number() });
const Reserved = z.object({ workspace_id: z.string(), id: z.string(), reserved_usd: z.coerce.number(), generation_id: z.string().nullable() });
// Longer than any model call: a keyed reservation untouched this long has no live caller.
const KEYED_ABANDONED = "15 minutes";
// The spend limits are install-wide, so every reservation in every workspace takes this one lock.
const SPEND_LOCK = "select pg_advisory_xact_lock(hashtext('core.spend.limits'))";
const HELD = "case when status = 'reserved' then reserved_usd else cost_usd end";

// The day and month windows follow the owner's zone for the rest of the transaction; they are cut from each row's `at`,
// so a timezone change re-buckets past spend instead of leaving it in its old day.
async function inZone(tx: Tx, l: Limits): Promise<void> {
  if (l.timezone) await tx.query("select set_config('timezone', $1, true)", [l.timezone]);
}

// Settled and held spend for today and this month across the install: a reservation counts until it settles.
export async function spent(tx: Tx, _ws: WorkspaceId, l: Limits): Promise<PolicyInput["spend"]> {
  await inZone(tx, l);
  const { rows } = await tx.query(
    `select coalesce(sum(${HELD}) filter (where at::date = current_date), 0) as day, coalesce(sum(${HELD}), 0) as month
     from core.spend where at >= date_trunc('month', now())`,
  );
  const s = Sums.parse(rows[0]);
  return { spentDay: s.day, spentMonth: s.month, limitDay: l.dayUsd, limitMonth: l.monthUsd };
}

// Takes the install's spend lock and refuses when `usd` would pass the day or month limit. Compared in numeric, never
// in floating point, so a limit is exact to the cent.
async function fitsInstall(tx: Tx, usd: number, l: Limits): Promise<boolean> {
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`a model call's estimate must be a cost in dollars, got ${usd}`);
  await tx.query(SPEND_LOCK);
  await inZone(tx, l);
  const { rows } = await tx.query(
    `select coalesce(sum(${HELD}) filter (where at::date = current_date), 0) + $1::numeric <= $2::numeric
        and coalesce(sum(${HELD}), 0) + $1::numeric <= $3::numeric as fits
     from core.spend where at >= date_trunc('month', now())`,
    [usd, l.dayUsd, l.monthUsd],
  );
  return rows[0]?.fits === true;
}

// A reservation whose call never returned a receipt settles visibly: at the provider's cost when it can tell, else at the estimate.
async function close(store: Store, rows: z.infer<typeof Reserved>[], trueUp: TrueUp | undefined) {
  for (const r of rows) {
    const cost = r.generation_id && trueUp ? await trueUp(r.generation_id) : undefined;
    await store.tx((tx) =>
      tx.query(
        "update core.spend set status = $3, cost_usd = $4 where workspace_id = $1 and id = $2 and status = 'reserved'",
        [r.workspace_id, r.id, cost === undefined ? "estimated" : "interrupted", cost ?? r.reserved_usd],
      ),
    );
  }
}

async function reserve(store: Store, ref: AttemptRef, name: string, key: string, o: { estimateUsd: number; taskSince?: Date }, limitsOf: LimitsOf): Promise<string> {
  const usd = o.estimateUsd;
  return store.tx(async (tx) => {
    // Only an attempt that still holds its task may spend: a superseded worker gets no new paid call.
    if (!(await holds(tx, ref))) throw new PolicyRefused("stale_authority", "this attempt no longer holds the task");
    await tx.query(SPEND_LOCK);
    const limits = await limitsOf(tx, ref.ws);
    if (!(await fitsInstall(tx, usd, limits))) throw new PolicyRefused("spend_limit", "the install's spend limit would be exceeded by this model call");
    const cap = limits.taskUsd ?? TASK_USD;
    const { rows: task } = await tx.query(
      `with live as (
         select coalesce(sum(case when s.status = 'reserved' then s.reserved_usd else s.cost_usd end), 0) as usd
         from core.spend s join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
         where s.workspace_id = $1 and a.task_id = $2 and ($3::timestamptz is null or s.at >= $3)
       ), pruned as (
         -- What retention pruned counts for a whole-life cap; a standing task's window is newer than any of it.
         select case when $3::timestamptz is null then usd else 0 end as usd from core.task_spend_pruned where workspace_id = $1 and task_id = $2
       )
       select (live.usd + coalesce(pruned.usd, 0))::float8 as spent, live.usd + coalesce(pruned.usd, 0) + $4::numeric <= $5::numeric as fits
       from live left join pruned on true`,
      [ref.ws, ref.task, o.taskSince ?? null, usd, cap],
    );
    if (task[0]?.fits !== true) {
      const was = z.number().parse(task[0]?.spent).toFixed(2);
      throw new PolicyRefused(
        "task_limit",
        `Task spend cap reached: this task's calls have spent $${was} of $${cap.toFixed(2)} (settings.task_usd), so its agent stops here. Split what is left into new tasks, or the owner can raise task_usd in Settings.`,
      );
    }
    const { rows } = await tx.query(
      `insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd)
       values ($1, $2, $3, $4, (select count(*) + 1 from core.spend where workspace_id = $1 and effect_key = $3), 'reserved', $5) returning id`,
      [ref.ws, ref.attempt, key, name, usd],
    );
    return z.string().parse(rows[0]?.id);
  });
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
  const id = await reserve(store, ref, name, key, o, d.limits);
  const out = await o.call(new AbortController().signal, key, id);
  const r = out.receipt;
  // An output that fails its schema still costs money: the receipt settles first, and only a valid output is kept.
  const valid = o.schema.safeParse(out.value);
  const settled = await store.tx(async (tx) => {
    // A receipt that lands after a retry closed this reservation at its estimate still settles it, at the real cost.
    await tx.query(
      `update core.spend set status = 'settled', cost_usd = coalesce($3, reserved_usd), generation_id = $4, model = $5, tokens = $6
       where workspace_id = $1 and id = $2 and status in ('reserved', 'estimated')`,
      [ws, id, r.costUsd ?? null, r.generationId ?? null, r.model, JSON.stringify(r.tokens)],
    );
    if (!valid.success) return { invalid: valid.error };
    // The first output wins, so a zombie's late call can never replace what the journal already acted on.
    await tx.query(
      "insert into core.model_outputs (workspace_id, work_item, step, output, generation_id) values ($1, $2, $3, $4, $5) on conflict do nothing",
      [ws, item, name, JSON.stringify(out.value), r.generationId ?? null],
    );
    const { rows } = await tx.query("select output from core.model_outputs where workspace_id = $1 and work_item = $2 and step = $3", [ws, item, name]);
    return { output: o.schema.parse(rows[0]?.output) };
  });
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

// Names the provider's generation on this one reservation, never on another try's row of the same effect key.
export async function stampGeneration(tx: Tx, ws: WorkspaceId, reservationId: string, generationId: string): Promise<void> {
  await tx.query("update core.spend set generation_id = $3 where workspace_id = $1 and id = $2 and status = 'reserved'", [ws, reservationId, generationId]);
}

// A call refused before any generation started (402, 401, 4xx, connect error, 5xx with no generation id) cost nothing,
// even when a retry or the reconciler already closed its reservation at the estimate.
export async function releaseUnstarted(tx: Tx, ws: WorkspaceId, reservationId: string): Promise<void> {
  await tx.query(
    "update core.spend set status = 'settled', cost_usd = 0, tokens = '{}' where workspace_id = $1 and id = $2 and status in ('reserved', 'estimated') and generation_id is null",
    [ws, reservationId],
  );
}

export type KeyedStatus = "reserved" | "settled" | "interrupted" | "estimated";
// A workspace reservation with no attempt (search embeddings): the install's day and month limits, no task cap. Only a
// `fresh` reservation may call the provider; a key already held returns its recorded row and status, so a retry or a
// racing caller never pays twice.
export async function reserveKeyed(
  tx: Tx,
  ws: WorkspaceId,
  o: { key: string; component: string; estimateUsd: number },
  limits: Limits | LimitsOf,
): Promise<{ id: string; fresh: boolean; status: KeyedStatus } | Refusal> {
  // A limit reader is read after the spend lock, like an attempt's reservation.
  await tx.query(SPEND_LOCK);
  const fits = await fitsInstall(tx, o.estimateUsd, typeof limits === "function" ? await limits(tx, ws) : limits);
  // Read after the lock, so a racing reservation of the same key is seen.
  const { rows: had } = await tx.query("select id, status from core.spend where workspace_id = $1 and effect_key = $2 and attempt_id is null", [ws, o.key]);
  if (had[0]) return { id: z.string().parse(had[0].id), fresh: false, status: z.enum(["reserved", "settled", "interrupted", "estimated"]).parse(had[0].status) };
  if (!fits) return refuse("spend_limit", "the install's spend limit would be exceeded by this call");
  const { rows } = await tx.query(
    "insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, component) values ($1, $2, $3, 1, 'reserved', $4, $3) returning id",
    [ws, o.key, o.component, o.estimateUsd],
  );
  return { id: z.string().parse(rows[0]?.id), fresh: true, status: "reserved" };
}

export async function settleKeyed(tx: Tx, ws: WorkspaceId, key: string, r: Receipt): Promise<void> {
  await tx.query(
    `update core.spend set status = 'settled', cost_usd = coalesce($3, reserved_usd), generation_id = $4, model = $5, tokens = $6
     where workspace_id = $1 and effect_key = $2 and attempt_id is null and status in ('reserved', 'estimated')`,
    [ws, key, r.costUsd ?? null, r.generationId ?? null, r.model, JSON.stringify(r.tokens)],
  );
}

// Reservations left by attempts that are no longer running (crashed, refused, superseded), and keyed reservations past
// any call's length, settle as interrupted or estimated.
export async function reconcileSpend(store: Store, trueUp?: TrueUp): Promise<void> {
  const { rows } = await store.tx((tx) =>
    tx.query(
      `select s.workspace_id, s.id, s.reserved_usd, s.generation_id from core.spend s
       left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
       where s.status = 'reserved'
         and ((s.attempt_id is not null and a.state is distinct from 'running') or (s.attempt_id is null and s.at < now() - interval '${KEYED_ABANDONED}'))`,
    ),
  );
  await close(store, rows.map((r) => Reserved.parse(r)), trueUp);
}
