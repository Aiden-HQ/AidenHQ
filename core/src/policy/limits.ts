import { z } from "zod";
import { isBound, type RequestPolicy, type WorkspaceId } from "../kinds/index.ts";
import { lockBoundStart, lockOutsideAdmit, lockOutsideSpend, type Tx } from "../store/index.ts";

// Automatic outsider limits, counted durably (`core.request_usage`, `core.spend.policy_id`) before any model runs. Every
// number is a default; each bound is pinned by `test/flows/request-limits.test.ts`.

type LimitVerdict = { ok: true } | { ok: false; why: string };
const OK: LimitVerdict = { ok: true };
const over = (why: string): LimitVerdict => ({ ok: false, why });

/** Asks one sender may have admitted per rolling hour and per rolling day. */
export const SENDER_ASKS = { hour: 10, day: 30 } as const;
/** Outsider turns one conversation takes per rolling 24 hours, whoever sends them. */
export const CONVERSATION_TURNS_DAY = 20;
/** The share of the install's day and month spend limits that work attributed to outsiders may use together. */
export const OUTSIDE_SHARE = 0.2;
/** Bound attempts running at once, install-wide and per principal. */
export const BOUND_ATTEMPTS = { install: 3, principal: 1 } as const;
/** Tool effects one bound attempt may reserve: the bound rule's cap, defined beside it in the pure core. */
export { BOUND_CALLS } from "./decide-bound.ts";
/** The day and month spend limits' defaults when no workspace sets them: pinned equal to the settings catalog's by a test (policy cannot import settings). */
export const SPEND_DEFAULTS = { dayUsd: 50, monthUsd: 1000 } as const;
/** How long a usage row is kept: past every rolling window it is counted in. */
export const USAGE_DAYS = 2;
// A keyed reservation untouched this long has no live caller (the ledger's rule, `spend.ts`).
const KEYED_ABANDONED = "15 minutes";

/** Drops usage past every window it is counted in (the retention pass's). */
export async function pruneUsage(q: { query(sql: string, params?: unknown[]): Promise<unknown> }, ws: WorkspaceId, now: Date): Promise<void> {
  // A policy's effect rows stay while one of its attempts still runs: it can resume (a provider pause) and recheck or replay them.
  await q.query(
    `delete from core.request_usage u where u.workspace_id = $1 and u.at < $2
       and (u.kind <> 'call' or not exists (select 1 from core.attempts a where a.workspace_id = u.workspace_id and a.policy_id = u.policy_id and a.state = 'running'))`,
    [ws, new Date(now.getTime() - USAGE_DAYS * 86_400_000)],
  );
}

const count = async (tx: Tx, sql: string, params: unknown[]): Promise<number> => z.coerce.number().parse((await tx.query(sql, params)).rows[0]?.n);

/**
 * Admission: the sender's asks and the conversation's turns within their rolling windows. Within the limits it records the
 * turn, so the next admission counts it; `who.key` (the ask) makes a replay of the same admission count once.
 */
export async function admitLimits(tx: Tx, ws: WorkspaceId, who: { sender: string; conversation: string | null; key?: string }): Promise<LimitVerdict> {
  await lockOutsideAdmit(tx, ws);
  if (who.key !== undefined && (await count(tx, "select count(*) as n from core.request_usage where workspace_id = $1 and kind = 'turn' and effect_key = $2", [ws, who.key])) > 0) return OK;
  const sender = (since: string) => count(tx, `select count(*) as n from core.request_usage where workspace_id = $1 and kind = 'turn' and sender = $2 and at >= now() - interval '${since}'`, [ws, who.sender]);
  if ((await sender("1 hour")) >= SENDER_ASKS.hour) return over(`this sender has used its ${SENDER_ASKS.hour} requests this hour`);
  if ((await sender("1 day")) >= SENDER_ASKS.day) return over(`this sender has used its ${SENDER_ASKS.day} requests today`);
  if (who.conversation !== null) {
    const turns = await count(tx, "select count(*) as n from core.request_usage where workspace_id = $1 and kind = 'turn' and conversation = $2 and at >= now() - interval '1 day'", [ws, who.conversation]);
    if (turns >= CONVERSATION_TURNS_DAY) return over(`this conversation has used its ${CONVERSATION_TURNS_DAY} outsider turns today`);
  }
  await tx.query("insert into core.request_usage (workspace_id, sender, conversation, kind, effect_key) values ($1, $2, $3, 'turn', $4)", [ws, who.sender, who.conversation, who.key ?? null]);
  return OK;
}

/**
 * Reserves one `call` usage row for a bound call's effect (once per effect key: a recheck or replay finds its row) and answers
 * how many effects its attempt holds, this one included. An attempt's rows are keyed by it; a call outside an attempt counts per policy.
 */
export async function reserveCall(tx: Tx, ws: WorkspaceId, policy: RequestPolicy, call: { effect: string; attempt: string | null }): Promise<number> {
  const key = call.attempt === null ? call.effect : `${call.attempt}:${call.effect}`;
  await tx.query(
    `insert into core.request_usage (workspace_id, sender, conversation, policy_id, kind, effect_key) values ($1, $2, $3, $4, 'call', $5)
     on conflict (workspace_id, policy_id, effect_key) where kind = 'call' do nothing`,
    [ws, policy.budget.sender, policy.budget.conversation, policy.id, key],
  );
  if (call.attempt === null) return count(tx, "select count(*) as n from core.request_usage where workspace_id = $1 and policy_id = $2 and kind = 'call'", [ws, policy.id]);
  return count(tx, "select count(*) as n from core.request_usage where workspace_id = $1 and policy_id = $2 and kind = 'call' and starts_with(effect_key, $3)", [ws, policy.id, `${call.attempt}:`]);
}

// The install's day and month limits as the settings state them: the lowest any workspace sets, a workspace with no row at the default
// (`limitsIn`'s rule), and the owner's day: midnight in the first workspace's timezone.
const Limits = z.object({ day: z.coerce.number(), month: z.coerce.number(), tz: z.string() });
async function installLimits(tx: Tx): Promise<z.infer<typeof Limits>> {
  const { rows } = await tx.query(
    `select (select min(coalesce((s.value #>> '{}')::numeric, $1)) from core.workspaces w left join core.settings s on s.workspace_id = w.id and s.key = 'spend_day_usd') as day,
            (select min(coalesce((s.value #>> '{}')::numeric, $2)) from core.workspaces w left join core.settings s on s.workspace_id = w.id and s.key = 'spend_month_usd') as month,
            coalesce((select z.name from (select w.id from core.workspaces w order by w.created_at, w.id limit 1) f
                      join core.settings s on s.workspace_id = f.id and s.key = 'timezone'
                      join pg_timezone_names z on lower(z.name) = lower(s.value #>> '{}')), 'UTC') as tz`,
    [SPEND_DEFAULTS.dayUsd, SPEND_DEFAULTS.monthUsd],
  );
  return Limits.parse(rows[0]);
}

// What attributed spend counts as since `$2`: what settled, and a reservation only while its call is really running (`COUNTED` in
// `spend.ts`, which this cannot import: an envelope holds only what its children have not used).
/** The spend component of a call made for someone else before their policy exists (admission's routing step): counted in the outsider share. */
export const OUTSIDE_ROUTE = "admission.route";
const OUTSIDE_SPEND = `select coalesce(sum(case when s.status = 'estimated' then 0 when s.status <> 'reserved' then s.cost_usd
    when a.state = 'running' or (s.attempt_id is null and s.at >= now() - interval '${KEYED_ABANDONED}')
      or exists (select 1 from core.sandboxes x where x.workspace_id = s.workspace_id and x.envelope = coalesce(s.parent_id, s.id) and x.state not in ('exited', 'collected'))
      then (case when s.parent_id is not null then s.reserved_usd
                 else greatest(0, s.reserved_usd - coalesce((select sum(coalesce(c.cost_usd, c.reserved_usd)) from core.spend c where c.workspace_id = s.workspace_id and c.parent_id = s.id), 0)) end)
    else 0 end), 0)::float8 as n
  from core.spend s left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
  where (s.policy_id is not null or s.component = '${OUTSIDE_ROUTE}') and s.at >= $2::timestamptz`;

/** Triage of an outsider's own item (a background policy that is not a task's: no filing, no derived child) is counted, never refused. */
export const outsideBudgetExempt = (p: Pick<RequestPolicy, "kind" | "provenance">) => p.kind === "background" && p.provenance !== "filing" && p.provenance !== "derived";

/**
 * The shared outsider spend share, under `lockOutsideSpend`, for what a reservation attributed to `policy` adds to each window: work attributed to
 * outsiders together stays within `OUTSIDE_SHARE` of the day and month limits. Summed from `core.spend.policy_id`, never the meter.
 */
export async function outsideBudget(tx: Tx, _ws: WorkspaceId, policy: RequestPolicy, delta: { day: number; month: number }): Promise<LimitVerdict> {
  // Taken first by triage too, so a refused reservation never misses the triage spend still being recorded.
  await lockOutsideSpend(tx);
  if (outsideBudgetExempt(policy)) return OK;
  return outsideShare(tx, delta);
}

/** Whether work for other people still fits its share of the day and month spend limits with `delta` more, under `lockOutsideSpend`. */
export async function outsideShare(tx: Tx, delta: { day: number; month: number }): Promise<LimitVerdict> {
  await lockOutsideSpend(tx);
  const l = await installLimits(tx);
  const { rows } = await tx.query(
    `with w as (select date_trunc('day', now() at time zone $1) at time zone $1 as day, date_trunc('month', now() at time zone $1) at time zone $1 as month)
     select (${OUTSIDE_SPEND.replace("$2::timestamptz", "(select day from w)")}) as day, (${OUTSIDE_SPEND.replace("$2::timestamptz", "(select month from w)")}) as month`,
    [l.tz],
  );
  const used = z.object({ day: z.coerce.number(), month: z.coerce.number() }).parse(rows[0]);
  const eps = 1e-9;
  if (used.day + delta.day > l.day * OUTSIDE_SHARE + eps) return over(`work for other people has used its share of today's spend limit`);
  if (used.month + delta.month > l.month * OUTSIDE_SHARE + eps) return over(`work for other people has used its share of this month's spend limit`);
  return OK;
}

/** A bound attempt's start (its row is already recorded): install-wide, across every workspace, and per-principal concurrency, counting itself. */
export async function boundStart(tx: Tx, _ws: WorkspaceId, policy: RequestPolicy): Promise<LimitVerdict> {
  if (!isBound(policy)) return OK;
  await lockBoundStart(tx);
  const running = `from core.attempts a join core.request_policies p on p.workspace_id = a.workspace_id and p.id = a.policy_id
                   where a.state = 'running' and p.kind <> 'background'`;
  if ((await count(tx, `select count(*) as n ${running}`, [])) > BOUND_ATTEMPTS.install) return over(`${BOUND_ATTEMPTS.install} requests from other people are already being answered`);
  if ((await count(tx, `select count(*) as n ${running} and p.principal->'subject' = $1::jsonb`, [JSON.stringify(policy.principal.subject)])) > BOUND_ATTEMPTS.principal) return over("this person's earlier request is still being answered");
  return OK;
}
