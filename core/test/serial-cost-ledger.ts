// The board's cost ledger as it read before the one-pass reads the spend reads were folded (serial aggregates, `::date` casts): the
// reference the seam test compares the one-pass reads against. Test-only; delete with the test.
import { z } from "zod";
import type { Tx } from "../src/store/index.ts";
import type { WorkspaceId } from "../src/kinds/index.ts";
import { taskIdentifier as identifier } from "../src/kinds/index.ts";
import type { costLedger } from "../src/board/index.ts";
import { isEnvelope, type Limits } from "../src/policy/index.ts";
import { validZone } from "../src/settings/index.ts";

type CostLedger = Awaited<ReturnType<typeof costLedger>>;
const Num = z.coerce.number();
const Day = 86_400_000;
const iso = (d: Date) => d.toISOString();
// Only settled rows reach these sums (every query filters out a reservation); a call closed at its estimate was never priced, as the policy's `COUNTED` has it.
const USD = "case when s.status = 'estimated' then 0 else s.cost_usd end";
const TOK = (k: string) => `coalesce((s.tokens->>'${k}')::numeric, 0)`;
const METRICS = `coalesce(sum(${USD}), 0) as usd, count(*) as calls, coalesce(sum(${TOK("input")}), 0) as input, coalesce(sum(${TOK("cached")}), 0) as cached, coalesce(sum(${TOK("output")}), 0) as output`;
const M = z.object({ usd: Num, calls: Num, input: Num, cached: Num, output: Num });

/** The window a read covers, `from` to `to` (instants, `to` at most now); `bucket` cuts its series by hour or day. */
export type Window = { from: Date; to: Date; bucket: "hour" | "day" };
const windowOf = (o: Window) => ({ from: o.from, end: o.to, bucket: o.bucket });

/** Billed spend by day, model, agent and feature (the spend row's component; agent calls are the `agents` feature). */
export async function serialCostLedger(tx: Tx, ws: WorkspaceId, o: Window & { now: Date; limits: Limits | undefined; tz: string }): Promise<CostLedger> {
  const { from, end, bucket } = windowOf(o);
  // The cap meters first, in policy's own zone, before the ledger's zone is set.
  const limits = null;
  // Days are cut from each row's time in the zone the daily cap resets in (the database's when the limits name none), as
  // policy cuts them, so the total and its cap agree and a zone change re-buckets past spend.
  const zone = o.limits ? o.limits.timezone : validZone(o.tz) ? o.tz : "UTC";
  if (zone) await tx.query("select set_config('timezone', $1, true)", [zone]);
  // The same clock as the read's other windows, in that zone.
  const today = z.string().parse((await tx.query("select ($1::timestamptz)::date::text as d", [o.now])).rows[0]?.d);
  const base = `from core.spend s left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id left join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id where s.workspace_id = $1 and s.at >= $2 and s.at < $3 and s.status <> 'reserved' and not ${isEnvelope("s")}`;
  const one = async (sql: string, p: unknown[]) => (await tx.query(sql, p)).rows;
  const totals = M.parse((await one(`select ${METRICS} ${base}`, [ws, from, end]))[0]);
  const models = await one(`select coalesce(s.model, 'unknown') as model, ${METRICS} ${base} group by 1 order by usd desc`, [ws, from, end]);
  const agents = await one(
    `select g.id as agent_id, g.name, g.model, ${METRICS} ${base} and g.id is not null group by g.id, g.name, g.model order by usd desc`,
    [ws, from, end],
  );
  // Today's spend per agent is today's whatever the window: a past range must not zero it.
  const todayBy = await one(
    `select g.id as agent_id, g.name, coalesce(sum(${USD}), 0) as today from core.spend s join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id
     where s.workspace_id = $1 and s.at::date = $2::date and s.status <> 'reserved' and not ${isEnvelope("s")} group by g.id, g.name`,
    [ws, today],
  );
  const todayOf = new Map(todayBy.map((r) => [z.string().parse(r.agent_id), Num.parse(r.today)]));
  const features = await one(`select coalesce(s.component, 'agents') as feature, ${METRICS} ${base} group by 1 order by usd desc`, [ws, from, end]);
  // The costliest tasks: agent calls billed to an attempt on the task.
  const tasks = await one(
    `select t.id, t.number, t.title, coalesce(sum(${USD}), 0) as usd, count(*) as calls ${base.replace("where s.workspace_id", "join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id where s.workspace_id")} group by t.id, t.number, t.title order by usd desc limit 10`,
    [ws, from, end],
  );
  // A day is its date in the owner's zone; an hour is the UTC hour it falls in, named by the instant it starts (so the two hours a clock change repeats stay two, and every slot is on one grid).
  const cut = bucket === "hour" ? `to_char(date_trunc('hour', s.at at time zone 'UTC'), 'YYYY-MM-DD"T"HH24":00:00Z"')` : `to_char(s.at::date, 'YYYY-MM-DD')`;
  // The first and last slot the window touches, cut the same way: the chart draws every slot between, idle ones at zero.
  const slotOf = async (at: Date) => z.string().parse((await tx.query(`select ${cut.replaceAll("s.at", "$1::timestamptz")} as t`, [at])).rows[0]?.t);
  const first = await slotOf(from);
  const last = await slotOf(new Date(end.getTime() - 1));
  const series = await one(`select ${cut} as t, coalesce(s.model, 'unknown') as model, coalesce(sum(${USD}), 0) as usd, count(*) as calls ${base} group by 1, 2 order by 1, 2`, [ws, from, end]);
  const period = async (days: number) => {
    const cur = await one(`select coalesce(sum(${USD}), 0) as usd, count(*) as calls from core.spend s where s.workspace_id = $1 and s.at >= $2 and s.status <> 'reserved' and not ${isEnvelope("s")}`, [ws, new Date(o.now.getTime() - days * Day)]);
    const prev = await one(`select coalesce(sum(${USD}), 0) as usd from core.spend s where s.workspace_id = $1 and s.at >= $2 and s.at < $3 and s.status <> 'reserved' and not ${isEnvelope("s")}`, [ws, new Date(o.now.getTime() - 2 * days * Day), new Date(o.now.getTime() - days * Day)]);
    const c = z.object({ usd: Num, calls: Num }).parse(cur[0]);
    return { ...c, prev: Num.parse(prev[0]?.usd) };
  };
  const day = async () => {
    const r = await one(
      `select coalesce(sum(${USD}) filter (where s.at::date = $2::date), 0) as usd, count(*) filter (where s.at::date = $2::date) as calls, coalesce(sum(${USD}) filter (where s.at::date = $2::date - 1), 0) as prev
       from core.spend s where s.workspace_id = $1 and s.at::date >= $2::date - 1 and s.status <> 'reserved' and not ${isEnvelope("s")}`,
      [ws, today],
    );
    return z.object({ usd: Num, calls: Num, prev: Num }).parse(r[0]);
  };
  const metrics = (r: unknown) => M.parse(r);
  return {
    from: iso(from),
    to: iso(end),
    bucket,
    zone: zone ?? "UTC",
    span: { from: first, to: last },
    overview: {
      today: await day(),
      week: await period(7),
      month: await period(30),
      limits,
      todayByAgent: todayBy.map((r) => z.object({ agent_id: z.string(), name: z.string(), today: Num }).parse(r)).filter((r) => r.today > 0).sort((a, b) => b.today - a.today).map((r) => ({ agentId: r.agent_id, name: r.name, usd: r.today })),
    },
    totals,
    models: models.map((r) => ({ ...metrics(r), model: z.string().parse(r.model) })),
    agents: agents.map((r) => ({ ...metrics(r), agentId: z.string().parse(r.agent_id), name: z.string().parse(r.name), model: z.string().parse(r.model), today: todayOf.get(z.string().parse(r.agent_id)) ?? 0 })),
    features: features.map((r) => ({ ...metrics(r), feature: z.string().parse(r.feature) })),
    tasks: tasks.map((r) => z.object({ id: z.string(), number: Num, title: z.string(), usd: Num, calls: Num }).parse(r)).map((r) => ({ task: { id: r.id, identifier: identifier(r.number), title: r.title }, usd: r.usd, calls: r.calls })),
    series: series.map((r) => z.object({ t: z.string(), model: z.string(), usd: Num, calls: Num }).parse(r)),
  };
}



// `openTaskSpend` as it read before the one-pass reads: one `COUNTED` over every row of every open task's attempts.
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
const COUNTED = `case when s.status = 'estimated' then 0
  when s.status <> 'reserved' then s.cost_usd
  when a.state = 'running' or (s.attempt_id is null and s.at >= now() - interval '${KEYED_ABANDONED}')
    or exists (select 1 from core.sandboxes x where x.workspace_id = s.workspace_id and x.envelope = coalesce(s.parent_id, s.id) and x.state not in ('exited', 'collected')) then ${HELD}
  else 0 end`;
export async function rowScanOpenTaskSpend(tx: Tx, ws: WorkspaceId, o: { now: Date; timezone: string; limit: number }): Promise<{ task: string; spent: number }[]> {
  const { rows } = await tx.query(
    `with o as (
       select t.id, case when t.chat_agent is not null or exists (select 1 from core.subscriptions b where b.workspace_id = t.workspace_id and b.task_id = t.id)
         then date_trunc('day', $3::timestamptz at time zone $4) at time zone $4 end as since
       from core.tasks t
       where t.workspace_id = $1 and t.status not in ('done', 'cancelled')),
     live as (
       select o.id, coalesce(sum(${COUNTED}) filter (where o.since is null or s.at >= o.since), 0) as usd
       from o join core.attempts a on a.workspace_id = $1 and a.task_id = o.id join core.spend s on s.workspace_id = a.workspace_id and s.attempt_id = a.id
       group by o.id),
     before as (
       select o.id, coalesce(max(p.usd), 0) + coalesce((select sum(i.usd) from core.spend_imported i where i.workspace_id = $1 and i.task_id = o.id), 0) as usd
       from o left join core.task_spend_pruned p on p.workspace_id = $1 and p.task_id = o.id where o.since is null group by o.id)
     select o.id as task, (coalesce(live.usd, 0) + coalesce(before.usd, 0))::float8 as spent
     from o left join live on live.id = o.id left join before on before.id = o.id
     where coalesce(live.usd, 0) + coalesce(before.usd, 0) > 0 order by spent desc, o.id limit $2`,
    [ws, o.limit, o.now, o.timezone],
  );
  return rows.map((r) => z.object({ task: z.string(), spent: z.number() }).parse(r));
}

