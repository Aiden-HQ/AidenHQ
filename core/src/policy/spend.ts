import { z } from "zod";
import type { AttemptRef, WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { holds } from "./held.ts";
import type { PolicyInput } from "./decide.ts";

export type Limits = { dayUsd: number; monthUsd: number };
export type TrueUp = (generationId: string) => Promise<number | undefined>;
export type Receipt = { generationId?: string; costUsd?: number; model: string; tokens: object };
export type ModelStep = <T>(
  name: string,
  o: {
    schema: z.ZodType<T>;
    estimateUsd: number;
    // `generation` records the provider's id as soon as it is known, so an interrupted call can still be priced.
    call: (signal: AbortSignal, effectKey: string, generation: (id: string) => Promise<void>) => Promise<{ value: T; receipt: Receipt }>;
  },
) => Promise<T>;
// The engine's journaled step, passed in so policy stays below the engine.
type Step = <T>(name: string, fn: () => Promise<T>) => Promise<T>;
export type ModelAttempt = { ref: AttemptRef; item: string; step: Step; effectKey(name: string): string };

// A model call policy refused: the attempt ends refused with this code, never retried.
export class PolicyRefused extends Error {
  readonly code: "spend_limit" | "stale_authority";
  constructor(code: "spend_limit" | "stale_authority", why: string) {
    super(why);
    this.code = code;
  }
}

const Sums = z.object({ day: z.coerce.number(), month: z.coerce.number() });
const Reserved = z.object({ workspace_id: z.string(), id: z.string(), reserved_usd: z.coerce.number(), generation_id: z.string().nullable() });

// Settled and held spend for today and this month: a reservation counts until it settles, so the limit holds mid-call.
export async function spent(tx: Tx, ws: WorkspaceId, l: Limits): Promise<PolicyInput["spend"]> {
  const { rows } = await tx.query(
    `select coalesce(sum(case when status = 'reserved' then reserved_usd else cost_usd end) filter (where day = current_date), 0) as day,
            coalesce(sum(case when status = 'reserved' then reserved_usd else cost_usd end), 0) as month
     from core.spend where workspace_id = $1 and day >= date_trunc('month', current_date)`,
    [ws],
  );
  const s = Sums.parse(rows[0]);
  return { spentDay: s.day, spentMonth: s.month, limitDay: l.dayUsd, limitMonth: l.monthUsd };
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

async function reserve(store: Store, a: ModelAttempt, name: string, key: string, usd: number, limits: Limits): Promise<string> {
  if (!Number.isFinite(usd) || usd < 0) throw new Error(`a model call's estimate must be a cost in dollars, got ${usd}`);
  const ws = a.ref.ws;
  return store.tx(async (tx) => {
    // Only an attempt that still holds its task may spend: a superseded worker gets no new paid call.
    if (!(await holds(tx, a.ref))) throw new PolicyRefused("stale_authority", "this attempt no longer holds the task");
    // The workspace row is the budget lock: NO KEY UPDATE serialises reservations without blocking tenant inserts' key-share locks.
    await tx.query("select 1 from core.workspaces where id = $1 for no key update", [ws]);
    // Compared in numeric, never in floating point, so a limit is exact to the cent.
    const { rows: fit } = await tx.query(
      `select coalesce(sum(case when status = 'reserved' then reserved_usd else cost_usd end) filter (where day = current_date), 0) + $2::numeric <= $3::numeric
          and coalesce(sum(case when status = 'reserved' then reserved_usd else cost_usd end), 0) + $2::numeric <= $4::numeric as fits
       from core.spend where workspace_id = $1 and day >= date_trunc('month', current_date)`,
      [ws, usd, limits.dayUsd, limits.monthUsd],
    );
    if (fit[0]?.fits !== true) throw new PolicyRefused("spend_limit", "the install's spend limit would be exceeded by this model call");
    const { rows } = await tx.query(
      `insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd)
       values ($1, $2, $3, $4, (select count(*) + 1 from core.spend where workspace_id = $1 and effect_key = $3), 'reserved', $5) returning id`,
      [ws, a.ref.attempt, key, name, usd],
    );
    return z.string().parse(rows[0]?.id);
  });
}

export function modelStep(store: Store, a: ModelAttempt, d: { limits(): Limits; trueUp?: TrueUp }): ModelStep {
  const ws = a.ref.ws;
  return (name, o) =>
    a.step(name, async () => {
      const stored = await store.tx((tx) =>
        tx.query("select output from core.model_outputs where workspace_id = $1 and work_item = $2 and step = $3", [ws, a.item, name]),
      );
      if (stored.rows[0]) return o.schema.parse(stored.rows[0].output);
      const key = a.effectKey(name);
      const earlier = await store.tx((tx) =>
        tx.query("select workspace_id, id, reserved_usd, generation_id from core.spend where workspace_id = $1 and effect_key = $2 and status = 'reserved'", [ws, key]),
      );
      await close(store, earlier.rows.map((r) => Reserved.parse(r)), d.trueUp);
      const id = await reserve(store, a, name, key, o.estimateUsd, d.limits());
      const generation = async (gen: string) => {
        await store.tx((tx) => tx.query("update core.spend set generation_id = $3 where workspace_id = $1 and id = $2 and status = 'reserved'", [ws, id, gen]));
      };
      const out = await o.call(new AbortController().signal, key, generation);
      const r = out.receipt;
      // An output that fails its schema still costs money: the receipt settles first, and only a valid output is kept.
      const valid = o.schema.safeParse(out.value);
      return store.tx(async (tx) => {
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
          [ws, a.item, name, JSON.stringify(out.value), r.generationId ?? null],
        );
        const { rows } = await tx.query("select output from core.model_outputs where workspace_id = $1 and work_item = $2 and step = $3", [ws, a.item, name]);
        return { output: o.schema.parse(rows[0]?.output) };
      }).then((settled) => {
        if ("invalid" in settled) throw settled.invalid;
        return settled.output;
      });
    });
}

// Reservations left by attempts that are no longer running (crashed, refused, superseded) settle as interrupted or estimated.
export async function reconcileSpend(store: Store, trueUp?: TrueUp): Promise<void> {
  const { rows } = await store.tx((tx) =>
    tx.query(
      `select s.workspace_id, s.id, s.reserved_usd, s.generation_id from core.spend s
       left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
       where s.status = 'reserved' and a.state is distinct from 'running'`,
    ),
  );
  await close(store, rows.map((r) => Reserved.parse(r)), trueUp);
}
