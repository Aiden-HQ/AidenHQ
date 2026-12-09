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

/** Billed spend by day, model, agent and feature (the spend row's component; agent calls are the `agents` feature). */
export async function costLedger(tx: Tx, ws: WorkspaceId, o: Window & { now: Date; limits: Limits | undefined; tz: string }): Promise<CostLedger> {
  const { from, end, bucket } = windowOf(o);
  // The cap meters first, in policy's own zone, before the ledger's zone is set.
  const limits = o.limits ? await spendNow(tx, ws, o.limits, o.now) : null;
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
