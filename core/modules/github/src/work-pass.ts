import { EVENT_BUDGET_MS, isPassCut, PASS_RESERVE_MS, passRead, passRoom, RetryAt, z, type Effect, type HostApi } from "@aidenhq/core-sdk";
import { passTx } from "@aidenhq/core-sdk/official";
import { churnWork } from "./churn-pass.ts";
import { stashPrefix, workKey } from "./pass.ts";
import { rerunWork } from "./upkeep.ts";
import { DUE, problemCalls, problemsOwed } from "./upgrade.ts";

// The github module's work pass (`github.tick`, `github.due`): the upgrade problems to file, the re-run queue and the churn
// queue, each in its share of the call's room. Work commits as it completes; each unit's call effect stays in `deliveries`
// with the unit's own transaction, and the pass's answer includes the one `github.due` that continues what remains.

const StoredEffect = z.discriminatedUnion("kind", [
  z.object({ position: z.string(), kind: z.literal("call"), connection: z.string(), tool: z.string(), args: z.unknown(), ref: z.string().optional(), key: z.string().min(3).max(200).optional(), of: z.array(z.string()).optional() }),
  z.object({ position: z.string(), kind: z.literal("emit"), event: z.string(), body: z.unknown() }),
]);
const storedEffects = (v: unknown): Effect[] => z.array(StoredEffect).parse(v);

// The pass keeps this long besides the call's own reserve for its stash readback and answer store.
const ANSWER_RESERVE_MS = 2_000;

/** The half-open range of a position's stash rows: `stashPrefix` ends in `|`, so the next byte bounds every prefixed
 *  `position` for a primary-key range scan. */
function stashRange(position: string): { prefix: string; upper: string } {
  const prefix = stashPrefix(position);
  const last = prefix.charCodeAt(prefix.length - 1);
  return { prefix, upper: prefix.slice(0, -1) + String.fromCharCode(last + 1) };
}

async function runWorkPass(ctx: HostApi, e: { position: string; kind: string }): Promise<{ effects: Effect[]; more: boolean }> {
  const effects: Effect[] = [];
  let more = false;
  if (!passRoom(ctx)) return { effects, more: true };
  const deadline = ctx.call.deadline() - PASS_RESERVE_MS - ANSWER_RESERVE_MS;
  // Every phase below is bounded by `deadline`: passRead and passTx keep PASS_RESERVE_MS of the deadline they see, so
  // the derived call puts their cut at `deadline` and leaves the answer its own room before the real reserve.
  const work: HostApi = { ...ctx, call: { ...ctx.call, deadline: () => deadline + PASS_RESERVE_MS } };
  if (!passRoom(work)) return { effects, more: true };
  // Upgrade problems: a `github.due` pass files them; the minute tick only asks for a due pass when one is owed.
  try {
    if (e.kind === DUE) effects.push(...(await passTx(work, "claiming upgrade problems", (q) => problemCalls(q, e.position))));
    else if (await passRead(work, "checking owed upgrade problems", () => problemsOwed(work.db.query))) more = true;
  } catch (err) {
    if (isPassCut(err)) more = true;
    else throw err;
  }
  // The re-run queue gets half the room left; churn gets the rest, so a backlog in one leaves the other its turn.
  if (!passRoom(work) || Date.now() >= deadline) {
    more = true;
  } else {
    const rerunBy = Date.now() + (deadline - Date.now()) / 2;
    try {
      const rerun = await rerunWork(work, e.position, { by: rerunBy });
      if (rerun.more) more = true;
    } catch (err) {
      if (isPassCut(err)) more = true;
      else throw err;
    }
    if (!passRoom(work) || Date.now() >= deadline) {
      more = true;
    } else {
      try {
        const churn = await churnWork(work, { by: deadline });
        if (churn.more) more = true;
      } catch (err) {
        if (isPassCut(err)) more = true;
        else throw err;
      }
    }
  }
  return { effects, more };
}

async function readStash(ctx: HostApi, position: string): Promise<Effect[]> {
  const { prefix, upper } = stashRange(position);
  try {
    const rows = (
      await passRead(ctx, "reading github's pass effects", () =>
        ctx.db.query(
          "select effects from deliveries where position collate \"C\" >= $1 and position collate \"C\" < $2 order by position collate \"C\"",
          [prefix, upper],
        ),
      )
    ).rows;
    return rows.flatMap((r) => storedEffects(r.effects));
  } catch (err) {
    if (isPassCut(err)) throw new RetryAt("github: the pass ran out of room reading its effects: it runs again shortly", Date.now() + 1_000);
    throw err;
  }
}

/** One work delivery's events: each is handled once by its position, its return value kept for a replay. */
export async function handleWork(ctx: HostApi, events: { position: string; kind: string }[]): Promise<Effect[]> {
  const out: Effect[] = [];
  const started = Date.now();
  let fresh = 0;
  for (const e of events) {
    const key = workKey(e.position);
    const readPrior = () => ctx.db.query("select effects from deliveries where position = $1", [key]);
    let prior: { rows: Record<string, unknown>[] };
    try {
      prior = await passRead(ctx, "reading github's pass receipt", readPrior);
    } catch (err) {
      if (isPassCut(err)) throw new RetryAt("github: the pass ran out of room reading its receipt: it runs again shortly", Date.now() + 1_000);
      throw err;
    }
    const row = prior.rows[0];
    if (row) {
      out.push(...storedEffects(row.effects));
      continue;
    }
    if (fresh > 0 && (Date.now() - started >= EVENT_BUDGET_MS || !passRoom(ctx))) {
      throw new RetryAt(`github: the work pass's batch budget is used up at ${e.position}: the rest runs in the next call`, Date.now());
    }
    fresh++;
    const pass = await runWorkPass(ctx, e);
    const stashed = await readStash(ctx, e.position);
    const effects: Effect[] = [...pass.effects, ...stashed, ...(pass.more ? [{ position: e.position, kind: "emit" as const, event: DUE, body: {} }] : [])];
    const { prefix, upper } = stashRange(e.position);
    try {
      await passTx(
        ctx,
        "storing github's pass answer",
        async (q) => {
          await q("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do nothing", [key, JSON.stringify(effects)]);
          await q("delete from deliveries where position collate \"C\" >= $1 and position collate \"C\" < $2", [prefix, upper]);
        },
      );
    } catch (err) {
      if (isPassCut(err)) throw new RetryAt("github: the pass ran out of room storing its answer: it runs again shortly", Date.now() + 1_000);
      throw err;
    }
    out.push(...effects);
  }
  return out;
}
