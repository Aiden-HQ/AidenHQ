import { z } from "zod";
import type { WorkspaceId } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import type { CostLedger, CostTop } from "../contract.ts";
import { isEnvelope, type Limits } from "../../policy/index.ts";
import { validZone } from "../../settings/index.ts";
import { Day, identifier, iso, Num } from "./common.ts";
import { spendNow } from "./tasks.ts";

// Only settled rows reach these sums (every query filters out a reservation); a call closed at its estimate was never priced, as the policy's `COUNTED` has it.
const USD = "case when s.status = 'estimated' then 0 else s.cost_usd end";
const TOK = (k: string) => `coalesce((s.tokens->>'${k}')::numeric, 0)`;
const METRICS = `coalesce(sum(${USD}), 0) as usd, count(*) as calls, coalesce(sum(${TOK("input")}), 0) as input, coalesce(sum(${TOK("cached")}), 0) as cached, coalesce(sum(${TOK("output")}), 0) as output`;
const M = z.object({ usd: Num, calls: Num, input: Num, cached: Num, output: Num });

/** The window a read covers, `from` to `to` (instants, `to` at most now); `bucket` cuts its series by hour or day. */
export type Window = { from: Date; to: Date; bucket: "hour" | "day" };
const windowOf = (o: Window) => ({ from: o.from, end: o.to, bucket: o.bucket });

const Slice = z.object({ gs: Num, m: z.string().nullable(), ag: z.string().nullable(), an: z.string().nullable(), am: z.string().nullable(), f: z.string().nullable(), t: z.string().nullable() }).and(M);
// `grouping(m, ag, an, am, f, t)` of each set the window query groups by: a bit is 1 where the column is not grouped.
const SET = { totals: 63, models: 31, agents: 35, features: 61, series: 30 } as const;

/** Billed spend by day, model, agent and feature (the spend row's component; agent calls are the `agents` feature). */
export async function costLedger(tx: Tx, ws: WorkspaceId, o: Window & { now: Date; limits: Limits | undefined; tz: string }): Promise<CostLedger> {
  const { from, end, bucket } = windowOf(o);
  // The cap meters first, in policy's own zone, before the ledger's zone is set.
  const limits = o.limits ? await spendNow(tx, ws, o.limits, o.now) : null;
  // Days are cut from each row's time in the zone the daily cap resets in (UTC when none is named), as policy cuts them, so
  // the total and its cap agree and a zone change re-buckets past spend.
  const zone = o.limits ? o.limits.timezone : validZone(o.tz) ? o.tz : "UTC";
  await tx.query("select set_config('timezone', $1, true)", [zone ?? "UTC"]);
  // A day is its date in the owner's zone; an hour is the UTC hour it falls in, named by the instant it starts (so the two hours a clock change repeats stay two, and every slot is on one grid).
  const slot = bucket === "hour" ? (at: string) => `date_trunc('hour', ${at} at time zone 'UTC')` : (at: string) => `${at}::date`;
  const label = bucket === "hour" ? (v: string) => `to_char(${v}, 'YYYY-MM-DD"T"HH24":00:00Z"')` : (v: string) => `to_char(${v}, 'YYYY-MM-DD')`;
  const cut = (at: string) => label(slot(at));
  // Today's date in that zone (a day is its local date, so a zone that skips or repeats midnight still holds one date), and
  // a range a day or two wider than today and yesterday: the rows are found by range on `at`, then told apart by date. And
  // the first and last slot the window touches, cut the same way: the chart draws every slot between, idle ones at zero.
  const edge = z
    .object({ today: z.string(), lo: z.date(), hi: z.date(), first: z.string(), last: z.string() })
    .parse(
      (
        await tx.query(
          `select ($1::timestamptz)::date::text as today, date_trunc('day', $1::timestamptz) - interval '2 days' as lo, date_trunc('day', $1::timestamptz) + interval '3 days' as hi,
                  ${cut("$2::timestamptz")} as first, ${cut("$3::timestamptz")} as last`,
          [o.now, from, new Date(end.getTime() - 1)],
        )
      ).rows[0],
    );
  const billed = `s.workspace_id = $1 and s.status <> 'reserved' and not ${isEnvelope("s")}`;
  const one = async (sql: string, p: unknown[]) => (await tx.query(sql, p)).rows;
  // The window's totals and its splits by model, agent, feature and slot: one pass over its rows to their distinct groups, then each split from those.
  const split = (
    await one(
      `with r as (select coalesce(s.model, 'unknown') as m, g.id::text as ag, g.name as an, g.model as am, coalesce(s.component, 'agents') as f, ${slot("s.at")} as t, ${USD} as usd,
                    ${TOK("input")} as input, ${TOK("cached")} as cached, ${TOK("output")} as output
                  from core.spend s left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id left join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id
                  where ${billed} and s.at >= $2 and s.at < $3),
            c as (select m, ag, an, am, f, t, sum(usd) as usd, count(*) as calls, sum(input) as input, sum(cached) as cached, sum(output) as output from r group by m, ag, an, am, f, t)
       select grouping(m, ag, an, am, f, t) as gs, m, ag, an, am, f, ${label("t")} as t, coalesce(sum(usd), 0) as usd, coalesce(sum(calls), 0) as calls, coalesce(sum(input), 0) as input, coalesce(sum(cached), 0) as cached, coalesce(sum(output), 0) as output
       from c group by grouping sets ((), (m), (ag, an, am), (f), (t, m))
       order by gs, case when grouping(m, ag, an, am, f, t) = ${SET.series} then null else coalesce(sum(usd), 0) end desc nulls last, t, m, ag`,
      [ws, from, end],
    )
  ).map((r) => Slice.parse(r));
  const sets = (gs: number) => split.filter((r) => r.gs === gs);
  const totals = M.parse(sets(SET.totals)[0] ?? { usd: 0, calls: 0, input: 0, cached: 0, output: 0 });
  const models = sets(SET.models);
  const agents = sets(SET.agents).filter((r) => r.ag !== null);
  const features = sets(SET.features);
  const series = sets(SET.series);
  // Today's spend per agent is today's whatever the window: a past range must not zero it.
  const todayBy = await one(
    `select g.id as agent_id, g.name, coalesce(sum(${USD}), 0) as today from core.spend s join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id
     where ${billed} and s.at >= $2 and s.at < $3 and s.at::date = $4::date group by g.id, g.name`,
    [ws, edge.lo, edge.hi, edge.today],
  );
  const todayOf = new Map(todayBy.map((r) => [z.string().parse(r.agent_id), Num.parse(r.today)]));
  // The costliest tasks: agent calls billed to an attempt on the task.
  const tasks = await one(
    `select t.id, t.number, t.title, coalesce(sum(${USD}), 0) as usd, count(*) as calls from core.spend s join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id
     where ${billed} and s.at >= $2 and s.at < $3 group by t.id, t.number, t.title order by usd desc limit 10`,
    [ws, from, end],
  );
  // Today, the last week and the last 30 days, each against the span before it, in one pass over the longest.
  const week = new Date(o.now.getTime() - 7 * Day);
  const month = new Date(o.now.getTime() - 30 * Day);
  const prevMonth = new Date(o.now.getTime() - 60 * Day);
  const ov = z
    .object({ day_usd: Num, day_calls: Num, day_prev: Num, w_usd: Num, w_calls: Num, w_prev: Num, m_usd: Num, m_calls: Num, m_prev: Num })
    .parse(
      (
        await one(
          `select coalesce(sum(usd) filter (where day = $2::date), 0) as day_usd, count(*) filter (where day = $2::date) as day_calls, coalesce(sum(usd) filter (where day = $2::date - 1), 0) as day_prev,
                  coalesce(sum(usd) filter (where at >= $3), 0) as w_usd, count(*) filter (where at >= $3) as w_calls, coalesce(sum(usd) filter (where at >= $4 and at < $3), 0) as w_prev,
                  coalesce(sum(usd) filter (where at >= $5), 0) as m_usd, count(*) filter (where at >= $5) as m_calls, coalesce(sum(usd) filter (where at >= $6 and at < $5), 0) as m_prev
           from (select s.at, s.at::date as day, ${USD} as usd from core.spend s where ${billed} and s.at >= $7) x`,
          [ws, edge.today, week, new Date(o.now.getTime() - 14 * Day), month, prevMonth, new Date(Math.min(prevMonth.getTime(), edge.lo.getTime()))],
        )
      )[0],
    );
  const metrics = (r: unknown) => M.parse(r);
  return {
    from: iso(from),
    to: iso(end),
    bucket,
    zone: zone ?? "UTC",
    span: { from: edge.first, to: edge.last },
    overview: {
      today: { usd: ov.day_usd, calls: ov.day_calls, prev: ov.day_prev },
      week: { usd: ov.w_usd, calls: ov.w_calls, prev: ov.w_prev },
      month: { usd: ov.m_usd, calls: ov.m_calls, prev: ov.m_prev },
      limits,
      todayByAgent: todayBy.map((r) => z.object({ agent_id: z.string(), name: z.string(), today: Num }).parse(r)).filter((r) => r.today > 0).sort((a, b) => b.today - a.today).map((r) => ({ agentId: r.agent_id, name: r.name, usd: r.today })),
    },
    totals,
    models: models.map((r) => ({ ...metrics(r), model: z.string().parse(r.m) })),
    agents: agents.map((r) => ({ ...metrics(r), agentId: z.string().parse(r.ag), name: z.string().parse(r.an), model: z.string().parse(r.am), today: todayOf.get(z.string().parse(r.ag)) ?? 0 })),
    features: features.map((r) => ({ ...metrics(r), feature: z.string().parse(r.f) })),
    tasks: tasks.map((r) => z.object({ id: z.string(), number: Num, title: z.string(), usd: Num, calls: Num }).parse(r)).map((r) => ({ task: { id: r.id, identifier: identifier(r.number), title: r.title }, usd: r.usd, calls: r.calls })),
    series: series.map((r) => ({ t: z.string().parse(r.t), model: z.string().parse(r.m), usd: r.usd, calls: r.calls })),
  };
}

const TOP = 10;
/** Where one agent's or one model's spend in the window went: split by model (an agent) or by agent (a model), its costliest tasks and runs, and what no task claims. */
export async function costTop(tx: Tx, ws: WorkspaceId, o: Window & { now: Date; limits: Limits | undefined; tz: string; agent?: string; model?: string }): Promise<CostTop> {
  const { from, end } = windowOf(o);
  const zone = o.limits ? o.limits.timezone : validZone(o.tz) ? o.tz : "UTC";
  if (zone) await tx.query("select set_config('timezone', $1, true)", [zone]);
  const focus = o.agent ? { sql: "a.agent_id = $4::uuid", arg: o.agent } : { sql: "coalesce(s.model, 'unknown') = $4", arg: o.model ?? "" };
  const base = `from core.spend s left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id left join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id left join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id where s.workspace_id = $1 and s.at >= $2 and s.at < $3 and s.status <> 'reserved' and not ${isEnvelope("s")} and ${focus.sql}`;
  const p = [ws, from, end, focus.arg];
  const one = async (sql: string) => (await tx.query(sql, p)).rows;
  const total = M.parse((await one(`select ${METRICS} ${base}`))[0]);
  const split = await one(o.agent ? `select coalesce(s.model, 'unknown') as key, coalesce(s.model, 'unknown') as name, ${METRICS} ${base} group by 1 order by usd desc` : `select coalesce(g.id::text, '') as key, coalesce(g.name, 'No agent') as name, ${METRICS} ${base} group by g.id, g.name order by usd desc`);
  const tasks = await one(`select t.id, t.number, t.title, case when count(distinct g.id) = 1 then max(g.name) end as agent, coalesce(sum(${USD}), 0) as usd, count(*) as calls ${base} and t.id is not null group by t.id, t.number, t.title order by usd desc limit ${TOP}`);
  const runs = await one(`select a.id, g.name as agent, min(s.at) as first, coalesce(sum(${USD}), 0) as usd, count(*) as calls ${base} and a.id is not null group by a.id, g.name order by usd desc limit ${TOP}`);
  // The split sums to the total: what falls below the top groups is one Other row.
  const groups = split.map((r) => ({ ...M.parse(r), key: z.string().parse(r.key ?? r.name), name: z.string().parse(r.name) }));
  const tail = groups.slice(TOP - 1);
  const shown = groups.length > TOP ? [...groups.slice(0, TOP - 1), { key: "other", name: "Other", usd: tail.reduce((n, g) => n + g.usd, 0), calls: tail.reduce((n, g) => n + g.calls, 0), input: tail.reduce((n, g) => n + g.input, 0), cached: tail.reduce((n, g) => n + g.cached, 0), output: tail.reduce((n, g) => n + g.output, 0) }] : groups;
  const noTask = Num.parse((await one(`select coalesce(sum(${USD}), 0) as usd ${base} and t.id is null`))[0]?.usd);
  return {
    total,
    split: shown,
    tasks: tasks.map((r) => z.object({ id: z.string(), number: Num, title: z.string(), agent: z.string().nullable(), usd: Num, calls: Num }).parse(r)).map((r) => ({ task: { id: r.id, identifier: identifier(r.number), title: r.title }, agent: r.agent, usd: r.usd, calls: r.calls })),
    runs: runs.map((r) => z.object({ id: z.string(), agent: z.string().nullable(), first: z.date(), usd: Num, calls: Num }).parse(r)).map((r) => ({ run: r.id, agent: r.agent, first: iso(r.first), usd: r.usd, calls: r.calls })),
    noTask,
  };
}
