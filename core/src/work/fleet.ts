import { clip, parseJson } from "@aidenhq/core-sdk";
import { z } from "zod";
import { sourceFleetLists } from "../sources/index.ts";
import { list, moduleOnSetBySql, setBySql, type List, type Tx } from "../store/index.ts";
import { isEnvelope, SPENT } from "../policy/index.ts";
import { dayIn, NEVER_RUNS } from "../schedule/index.ts";
import { detectorLists, HOUR, TITLE, type DetectorLists } from "./fleet-detector.ts";
import { OwnerAction } from "./owner-call.ts";
import type { ModuleGate } from "./subscribe/deliver.ts";
import { unarmedSql } from "./unarmed-sql.ts";
import { AGENT_ENDED, CODE_AGENT_DEFAULT, OPEN_TASK, OWED, PARKED, TaskId, TOOL_LIST_UNREAD } from "../kinds/index.ts";

// The fleet read the settler (the agent of the module providing `fleet_ops`) works from: what the core's leases, journal and
// wait expiry leave for a judgement. Each list names the task or routine and the fact that put it there; nothing here acts.
// Every list holds at most LIMIT rows and says when it was cut (`more`), so a missing row means recovered only on a list that
// was not cut. Lists are oldest first, except `dead_events`, which is newest first by each group's newest occurrence.

/** Work owed to an agent that the scheduler could start but has not, this long after it came due. */
const QUEUED_MS = HOUR;
/** A child waiting on its requesting agent's answer this long. */
const ASKED_MS = HOUR;
/** A routine whose next fire is this far overdue: its schedule stopped. */
const MISSED_MS = 15 * 60_000;
/** The owner's open tasks untouched this long (and not snoozed on Home) are rechecked against their sources. */
const OWNER_STALE_MS = 48 * HOUR;
/** The last this many ended runs all failed: an agent or a routine that keeps failing. */
const FAILS = 3;

const Task = z.object({ number: z.coerce.number(), title: z.string(), agent: z.string(), since: z.date() });
const Unarmed = Task.extend({ to: z.string().nullable(), since: z.date().nullable() });
const Queued = Task.extend({ agent_enabled: z.boolean() });
const Asked = Task.extend({ requester_task: z.coerce.number().nullable() });
const Owner = z.object({ number: z.coerce.number(), title: z.string(), since: z.date() });
const Failing = z.object({ name: z.string(), last_why: z.string().nullable() });
// A routine with what a pause or resume through `change_settings` / `change_authority` names: its schedule's id and the
// revision of its `paused` field.
// `paused_by`: who made its current `paused` value and when, so an owner's own resume reads as theirs.
const Routine = z.object({ routine: z.string(), agent: z.string(), schedule: z.string(), paused_rev: z.coerce.number(), paused_by: z.string() });
const Missed = Routine.extend({ next_at: z.date() });
// A routine that is not paused yet files nothing: its agent is disabled, or a connection it needs is not connected (`why`).
const Held = Routine.extend({ why: z.string() });
const FailingRoutine = Routine.extend({ last_why: z.string().nullable() });
// A module that reports its own work failing while it stays up (`module.health`): its words, fenced by the tool, and any
// owner-only action its open health incident carries.
const Degraded = z.object({
  module: z.string(),
  detail: z.string(),
  since: z.date(),
  connection: z.string().nullable(),
  owner_action: OwnerAction.nullable().catch(null),
});

// A kernel event loop stall recorded on the heartbeat, or a watchdog kill of a silent kernel (`work/heartbeat.ts`), kept
// for the two hours the hourly Steward needs to read it.
const KernelStall = z.object({ at: z.date(), ms: z.coerce.number(), by: z.string().nullable(), killed: z.boolean() });
const STALL_KEEP_MS = 2 * HOUR;

// A connection whose worker never supplied a complete tool list, so its declared tools are held off as unread drift.
const UnreadToolDrift = z.object({
  module: z.string(),
  connection: z.string(),
  tool_count: z.coerce.number(),
  why: z.string(),
  agents: z.array(z.string()),
});

// An enabled module's connection to a vendor's own MCP server that no agent holds a tool of: connected (or not) but nobody can use it.
const Ungranted = z.object({ connection: z.string(), module: z.string(), status: z.string() });

// An optional extra (the module works without it, so the owner was never asked to connect it) that worked and stopped while an
// agent holds a tool of it: the fleet's to repair, unless its owner-supplied secret-map entry must be re-saved. `since`: when
// it last worked. `problem` is the connection's own words (fenced by the tool).
const Lost = z.object({ connection: z.string(), module: z.string(), status: z.string(), since: z.date(), problem: z.string().nullable(), agents: z.array(z.string()) });

type FleetStatus = {
  // Open agent tasks left with nothing to move them (nothing armed, or a failed item parked), each already told once to whoever asked (`to`: agent, owner, module or parked). When `more` is true, `after` is the task number to pass as `unarmed_after` to read on.
  unarmed: List<z.infer<typeof Unarmed>> & { after?: number };
  queued: List<z.infer<typeof Queued>>;
  asked: List<z.infer<typeof Asked>>;
  owner_stale: List<z.infer<typeof Owner>>;
  failing_agents: List<z.infer<typeof Failing>>;
  failing_routines: List<z.infer<typeof FailingRoutine>>;
  missed_routines: List<z.infer<typeof Missed>>;
  paused_routines: List<z.infer<typeof Routine>>;
  held_routines: List<z.infer<typeof Held>>;
  degraded_modules: List<z.infer<typeof Degraded>>;
  kernel_stalls: List<z.infer<typeof KernelStall>>;
  unread_tool_drift: List<z.infer<typeof UnreadToolDrift>>;
  ungranted_connections: List<z.infer<typeof Ungranted>>;
  lost_connections: List<z.infer<typeof Lost>>;
} & Awaited<ReturnType<typeof sourceFleetLists>> & DetectorLists;

/** An agent's task (alias `t`) waiting on the answer of the agent that asked for it. */
const ASKED = "t.status = 'waiting_owner' and t.waiting_on->>'kind' = 'reply' and t.waiting_on->'requester'->>'kind' = 'agent'";

/** Whether a row joined the `asked` list after `since` (the list is oldest first and cut, so its items can't say). */
export const askedSince = async (tx: Tx, ws: string, now: Date, since: Date): Promise<boolean> =>
  ((await tx.query(`select 1 from core.tasks t where t.workspace_id = $1 and ${ASKED} and t.updated_at < $2 and t.updated_at >= $3 limit 1`, [ws, new Date(now.getTime() - ASKED_MS), new Date(since.getTime() - ASKED_MS)])).rowCount ?? 0) > 0;

/** Lists the Steward does not settle: the unarmed list is told to whoever asked already, and the owner's stale tasks have their own recheck. */
export const STEWARD_SKIPS = new Set<string>(["unarmed", "owner_stale"]);

// A schedule's revision subject: `field` is a SQL expression for the field's name.
const scheduleSubject = (id: string, field: string) => `'schedule:' || lower(${id}::text) || ':' || ${field}`;

const ROUTINE_COLS = `s.key as routine, a.key as agent, s.id::text as schedule,
  coalesce((select r.rev from core.subject_revs r where r.workspace_id = s.workspace_id and r.subject_key = ${scheduleSubject("s.id", "'paused'")}), 0) as paused_rev,
  ${setBySql("s.workspace_id", scheduleSubject("s.id", "'paused'"))} as paused_by`;

const TITLE_SQL = `left(t.title, ${TITLE}) as title`;
const unarmedRows = (): string => `select t.id as task, t.number, ${TITLE_SQL}, a.key as agent, e.at as since, e.result->>'to' as "to"
  from (${unarmedSql("$1", null, true)}) u join core.tasks t on t.workspace_id = $1 and t.id = u.task
  join core.agents a on a.workspace_id = t.workspace_id and a.id = u.agent
  join core.effects e on e.workspace_id = t.workspace_id and e.effect_key = 'failed:' || u.item and e.result->>'to' is distinct from 'seeded'
  union all
  -- A failed item parked until input or a Retry: reported once under the same key, and left standing.
  select t.id as task, t.number, ${TITLE_SQL}, a.key, e.at, 'parked'
  from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id
  join core.agents a on a.workspace_id = p.workspace_id and a.id = p.agent_id and a.enabled
  left join core.effects e on e.workspace_id = p.workspace_id and e.effect_key = 'failed:' || p.item
  where p.workspace_id = $1 and ${PARKED("p")} and t.status = 'open' and t.chat_agent is null`;

/** The distinct task ids and numbers the unarmed list would consider before module waits, in number order after a cursor, read in the caller's transaction. */
export async function unarmedTaskIds(tx: Tx, ws: string, after?: number): Promise<{ task: TaskId; number: number }[]> {
  const { rows } = await tx.query(`select distinct task, number from (${unarmedRows()}) x where $2::bigint is null or number > $2::bigint order by number`, [ws, after ?? null]);
  return z.array(z.object({ task: TaskId, number: z.coerce.number() })).parse(rows);
}

export async function fleetStatus(
  tx: Tx,
  ws: string,
  now: Date,
  ownerAfter = 0,
  o: { gate?: ModuleGate; unarmed?: { checked?: readonly TaskId[]; armed?: readonly TaskId[]; after?: number } } = {},
): Promise<FleetStatus> {
  const before = (ms: number) => new Date(now.getTime() - ms);
  const unarmed = o.unarmed;
  const clauses: string[] = [];
  const unarmedParams: unknown[] = [ws];
  if (unarmed?.checked) {
    unarmedParams.push(unarmed.checked);
    clauses.push(`task = any($${unarmedParams.length}::uuid[])`);
  }
  if (unarmed?.armed?.length) {
    unarmedParams.push(unarmed.armed);
    clauses.push(`not (task = any($${unarmedParams.length}::uuid[]))`);
  }
  if (unarmed?.after !== undefined) {
    unarmedParams.push(unarmed.after);
    clauses.push(`number > $${unarmedParams.length}::bigint`);
  }
  const unarmedWhere = clauses.length ? `where ${clauses.join(" and ")}` : "";
  return {
    unarmed: await list(
      tx,
      Unarmed,
      `select number, title, agent, since, "to" from (${unarmedRows()}) x ${unarmedWhere} order by number`,
      unarmedParams,
    ),
    // What the scheduler could start (not a failed item waiting for a retry or new input): its contiguous due prefix has been
    // runnable this long and not started. Held input (NEVER_RUNS) does not block a later due input.
    queued: await list(
      tx,
      Queued,
      `select t.number, ${TITLE_SQL}, a.key as agent, a.enabled as agent_enabled, s.since from core.pending p
       join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id join core.agents a on a.workspace_id = p.workspace_id and a.id = p.agent_id
       left join core.work_items wi on wi.workspace_id = p.workspace_id and wi.id = p.item
       cross join lateral (
         select greatest(
           coalesce((select min(i.revision) - 1 from core.inputs i
             where i.workspace_id = p.workspace_id and i.agent_id = p.agent_id and i.task_id = p.task_id
               and i.revision > p.acked and i.revision <= p.revision and i.due_at > $2 and i.due_at <> $4), p.revision),
           coalesce(wi.to_rev, p.acked)
         ) as due_rev
       ) d
       cross join lateral (
         select case
           when coalesce(wi.to_rev, p.acked) > greatest(p.acked, coalesce(p.failed_rev, p.acked)) then p.due_at
           else greatest(p.due_at, coalesce((
             select max(i.due_at) from core.inputs i
               where i.workspace_id = p.workspace_id and i.agent_id = p.agent_id and i.task_id = p.task_id
                 and i.revision > p.acked and i.revision <= greatest(p.acked, coalesce(p.failed_rev, p.acked)) + 1
                 and i.due_at <> $4
           ), p.due_at))
         end as since
       ) s
       where p.workspace_id = $1 and p.live_run is null and ${OWED("p")} and p.due_at < $3 and ${OPEN_TASK("t")}
         and d.due_rev > p.acked and (p.failed_rev is null or d.due_rev > p.failed_rev)
         and s.since < $3
       order by s.since`,
      [ws, now, before(QUEUED_MS), NEVER_RUNS],
    ),
    asked: await list(
      tx,
      Asked,
      `select t.number, ${TITLE_SQL}, a.key as agent, t.updated_at as since, r.number as requester_task from core.tasks t
       join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id
       left join core.tasks r on r.workspace_id = t.workspace_id and r.id::text = t.waiting_on->'requester'->>'task'
       where t.workspace_id = $1 and ${ASKED} and t.updated_at < $2
       order by t.updated_at`,
      [ws, before(ASKED_MS)],
    ),
    owner_stale: await list(
      tx,
      Owner,
      `select t.number, ${TITLE_SQL}, t.updated_at as since from core.tasks t join core.users u on u.workspace_id = t.workspace_id and u.id = t.assignee_user_id
       where t.workspace_id = $1 and u.role = 'owner' and ${OPEN_TASK("t")} and t.merged_into is null and t.updated_at < $2 and t.number > $3
         and not exists (select 1 from core.snoozes z where z.workspace_id = t.workspace_id and z.user_id = u.id and z.ref = 'task:' || t.id::text and z.until > $4)
       order by t.number`,
      [ws, before(OWNER_STALE_MS), ownerAfter, now],
    ),
    // An enabled agent whose last runs all failed (ended runs only: a superseded or refused run, or one the machinery ended, is the core's own doing), and an
    // agent that cannot run at all (off, with work waiting for it, or its module refused at load), with why.
    failing_agents: await list(
      tx,
      Failing,
      `select name, last_why from (
         select a.key as name, left((array_agg(x.why order by x.ended_at desc))[1], 300) as last_why from core.agents a
         join lateral (select state, why, ended_at from core.attempts x where x.workspace_id = a.workspace_id and x.agent_id = a.id and ${AGENT_ENDED("x")} order by x.ended_at desc limit ${FAILS}) x on true
         where a.workspace_id = $1 and a.enabled group by a.key having count(*) = ${FAILS} and bool_and(x.state = 'failed')
         union all
         select a.key, left('cannot run: ' || case when m.state = 'refused' then 'its module ' || m.name || ' was refused at load: ' || coalesce(m.why, 'no reason recorded')
                                                   when m.name is not null and not m.enabled then 'its module ' || m.name || ' is turned off' else 'the agent is disabled' end
                            || case when w.n > 0 then ' (' || w.n || ' task' || case when w.n = 1 then '' else 's' end || ' waiting)' else '' end, 300)
         from core.agents a left join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module
         cross join lateral (select count(*) as n from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id
                             where p.workspace_id = a.workspace_id and p.agent_id = a.id and p.revision > p.acked and p.live_run is null and ${OPEN_TASK("t")}) w
         where a.workspace_id = $1 and not a.enabled and (w.n > 0 or (m.state = 'refused' and m.enabled))
       ) f order by name`,
      [ws],
    ),
    failing_routines: await list(
      tx,
      FailingRoutine,
      `select ${ROUTINE_COLS}, left((array_agg(x.why order by x.ended_at desc))[1], 300) as last_why from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
       join lateral (select x.state, x.why, x.ended_at from core.attempts x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
                     where x.workspace_id = s.workspace_id and t.schedule_id = s.id and ${AGENT_ENDED("x")} order by x.ended_at desc limit ${FAILS}) x on true
       where s.workspace_id = $1 and s.key is not null and not s.paused group by s.workspace_id, s.id, s.key, a.key having count(*) = ${FAILS} and bool_and(x.state = 'failed') order by s.key`,
      [ws],
    ),
    missed_routines: await list(
      tx,
      Missed,
      `select ${ROUTINE_COLS}, s.next_at from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
       where s.workspace_id = $1 and s.key is not null and s.cron is not null and not s.paused and a.enabled and s.next_at < $2 order by s.next_at`,
      [ws, before(MISSED_MS)],
    ),
    paused_routines: await list(
      tx,
      Routine,
      `select ${ROUTINE_COLS} from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
       where s.workspace_id = $1 and s.key is not null and s.paused order by s.key`,
      [ws],
    ),
    held_routines: await list(
      tx,
      Held,
      `select ${ROUTINE_COLS}, case when not a.enabled then 'its agent ' || a.key || ' is disabled' else 'needs ' || u.names || ' connected' end as why
       from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
       cross join lateral (select string_agg(n, ', ' order by n) as names from unnest(s.needs) n
                           where not exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = n and c.status = 'connected')) u
       where s.workspace_id = $1 and s.key is not null and not s.paused and (not a.enabled or u.names is not null) order by s.key`,
      [ws],
    ),
    ...(await sourceFleetLists(tx, ws, now)),
    // A kernel stall or watchdog kill is an incident the fleet settles, never mistaken for a host sleep or a clean restart.
    kernel_stalls: await list(
      tx,
      KernelStall,
      `select (e->>'at')::timestamptz as at, coalesce((e->>'ms')::bigint, 0) as ms, left(e->>'by', 40) as by, coalesce((e->>'killed')::boolean, false) as killed
       from core.kernel_heartbeat hb cross join lateral jsonb_array_elements(hb.events) e
       where hb.workspace_id = $1 and e->>'kind' = 'stall' and (e->>'at')::timestamptz >= $2
       order by (e->>'at')::timestamptz`,
      [ws, before(STALL_KEEP_MS)],
    ),
    degraded_modules: await list(
      tx,
      Degraded,
      `select h.module, left(h.detail, 300) as detail, h.since,
              inc.result->'facts'->>'connection' as connection,
              inc.result->'facts'->>'owner_action' as owner_action
         from core.module_health h
         join core.modules m on m.workspace_id = h.workspace_id and m.name = h.module and m.state = 'loaded' and m.enabled
         left join lateral (
           select fx.result
             from core.task_markers tm
             join core.tasks t on t.workspace_id = tm.workspace_id and t.id = tm.task_id and ${OPEN_TASK("t")}
             join core.effects fx on fx.workspace_id = t.workspace_id and fx.effect_key = 'incident-task:' || t.id::text
            where tm.workspace_id = h.workspace_id and tm.marker = 'incident:' || h.module || '|health'
              and fx.result->>'producer' = h.module and fx.result->>'cause' = 'health'
            order by t.created_at desc limit 1
         ) inc on true
        where h.workspace_id = $1
        order by h.since`,
      [ws],
    ),
    unread_tool_drift: await list(
      tx,
      UnreadToolDrift,
      `select c.module, c.name as connection, count(distinct t.tool)::int as tool_count, $2::text as why,
              array(select distinct a.key from core.grants g
                      join core.tools held on held.workspace_id = g.workspace_id and held.connection = g.connection and held.tool = g.tool
                      join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id
                     where g.workspace_id = $1 and g.connection = c.name
                       and held.drift = 'tool ' || held.tool || ': ' || $2
                     order by a.key) as agents
         from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module and m.state = 'loaded' and m.enabled
         join core.tools t on t.workspace_id = c.workspace_id and t.connection = c.name
        where c.workspace_id = $1 and c.status <> 'disabled' and t.drift = 'tool ' || t.tool || ': ' || $2
        group by c.module, c.name
        order by c.module, c.name`,
      [ws, TOOL_LIST_UNREAD],
    ),
    ungranted_connections: await list(
      tx,
      Ungranted,
      `select c.name as connection, c.module, c.status from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module and m.state = 'loaded' and m.enabled
       where c.workspace_id = $1 and c.status <> 'disabled' and c.transport->>'kind' = 'mcp' and not exists (select 1 from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id and a.enabled where g.workspace_id = c.workspace_id and g.connection = c.name)
       order by c.name`,
      [ws],
    ),
    // A short-lived credential nobody holds a tool of (Slack's 12-hour app setup token) is no row: lapsing is expected for it.
    // Neither is a secret map that reads `needs_connect`: it holds no entry, which can't be told from one never set up. Its module says
    // when an entry that worked was lost (`degraded_modules`).
    lost_connections: await list(
      tx,
      Lost,
      `select c.name as connection, c.module, c.status, c.last_ok_at as since, left(c.problem, 300) as problem,
         array(select distinct a.key from core.grants g join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
               join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id and a.enabled
               where g.workspace_id = c.workspace_id and g.connection = c.name order by a.key) as agents
       from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module and m.state = 'loaded' and m.enabled
       where c.workspace_id = $1 and c.optional and c.status in ('problem', 'needs_connect') and c.last_ok_at is not null
         and not (c.status = 'needs_connect' and coalesce(c.transport->'auth'->>'kind', '') = 'secret_map')
         and exists (select 1 from core.grants g join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
                     join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id and a.enabled where g.workspace_id = c.workspace_id and g.connection = c.name)
       order by c.last_ok_at, c.name`,
      [ws],
    ),
    ...(await detectorLists(tx, ws, now, o)),
  };
}

/** The grants answer stays inside one tool reply (the loop caps one at 16,000 characters): whole agent/tool rows are paged. */
const GRANTS_REPLY_MAX = 14_000;
const GRANTS_CURSOR = /^[A-Za-z0-9_-]{1,1024}$/;
const GrantsCursor = z.object({ key: z.string(), tool: z.string() });
type GrantsCursor = z.infer<typeof GrantsCursor>;
const encodeGrantsCursor = (c: GrantsCursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
const decodeGrantsCursor = (cursor: string): GrantsCursor | undefined => {
  if (!GRANTS_CURSOR.test(cursor)) return undefined;
  return GrantsCursor.safeParse(parseJson(Buffer.from(cursor, "base64url").toString("utf8"))).data;
};
export const isGrantsCursor = (cursor: string) => decodeGrantsCursor(cursor) !== undefined;

const GrantConnection = z.object({ name: z.string(), module: z.string(), status: z.string() });
const GrantRow = z.object({
  key: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  tool: z.string(),
  access: z.enum(["read", "write", "destructive"]).nullable(),
});

/** Who can use connection `connection`, read from the grant table: each agent holding any of its tools, with each tool's access class.
 *  A page holds whole grant rows until the answer fits `GRANTS_REPLY_MAX`; `next` is the cursor of the first row left. */
export async function connectionGrants(tx: Tx, ws: string, connection: string, o: { after?: string } = {}) {
  const c = (await tx.query("select name, module, status from core.connections where workspace_id = $1 and name = $2", [ws, connection])).rows[0];
  if (!c) {
    const names = (await tx.query("select name from core.connections where workspace_id = $1 order by name", [ws])).rows.map((r) => String(r.name));
    return { unknown: names };
  }
  const after = o.after === undefined ? undefined : decodeGrantsCursor(o.after);
  if (o.after !== undefined && !after) throw new Error("bad grants cursor");
  const params: unknown[] = [ws, connection];
  let where = "g.workspace_id = $1 and g.connection = $2";
  if (after) {
    params.push(after.key, after.tool);
    where += " and (a.key, g.tool) >= ($3, $4)";
  }
  const { rows } = await tx.query(
    `select a.key, a.name, a.enabled, g.tool, t.access from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id
     left join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
     where ${where} order by a.key, g.tool`,
    params,
  );
  const conn = GrantConnection.parse(c);
  const all = z.array(GrantRow).parse(rows);
  const page = (upto: number) => {
    const grouped = new Map<string, { key: string; name: string; enabled: boolean; tools: { tool: string; access: "read" | "write" | "destructive" | null }[] }>();
    for (const r of all.slice(0, upto)) {
      const held = grouped.get(r.key) ?? { key: r.key, name: r.name, enabled: r.enabled, tools: [] };
      held.tools.push({ tool: r.tool, access: r.access });
      grouped.set(r.key, held);
    }
    const more = upto < all.length ? all[upto] : undefined;
    return {
      connection: conn.name,
      module: conn.module,
      status: conn.status,
      agents: [...grouped.values()],
      ...(more ? { next: encodeGrantsCursor({ key: more.key, tool: more.tool }) } : {}),
      ...(upto === 0 && !after ? { note: "no agent holds any tool of this connection" } : {}),
      ...(upto === 0 && after ? { note: "no more grants past that cursor" } : {}),
    };
  };
  if (!all.length) return page(0);
  let low = 1;
  let high = all.length;
  let best = 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (JSON.stringify(page(mid)).length <= GRANTS_REPLY_MAX) {
      best = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  return page(best);
}

const Profile = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  enabled_by: z.string(),
  module: z.string().nullable(),
  module_enabled: z.boolean().nullable(),
  module_enabled_by: z.string(),
  handbook: z.string(),
  rules: z.string().nullable(),
  skills: z.array(z.string()),
  description: z.string(),
});
const Run = z.object({ number: z.coerce.number(), state: z.string(), why: z.string().nullable(), ended_at: z.date().nullable() });
/** The review read stays inside one tool reply: the handbook comes a page at a time from `from`, and says where the next starts. */
const HANDBOOK_PAGE = 6_000;
/** The agent review read's whole reply, inside the loop's tool reply cap. */
const REVIEW_REPLY_MAX = 14_000;
const page = (s: string, from: number, chars = HANDBOOK_PAGE, arg = "from") => {
  // A page ends on a whole character: never between the two halves of a surrogate pair.
  let end = Math.min(s.length, from + chars);
  if (end < s.length && end > from && /[\uD800-\uDBFF]/.test(s.charAt(end - 1))) end = end - 1 > from ? end - 1 : Math.min(s.length, end + 1);
  return end < s.length ? `${s.slice(from, end)}\n[cut: ${s.length - end} more characters, pass ${arg}=${end}]` : s.slice(from);
};
const clippedText = (s: string, chars: number, marker: (more: number) => string) => {
  const cut = Math.min(chars, s.length);
  const end = cut > 0 && /[\uD800-\uDBFF]/.test(s.charAt(cut - 1)) ? cut - 1 : cut;
  return end === s.length ? s : `${s.slice(0, end)}${marker(s.length - end)}`;
};
const reviewFits = (value: unknown) => JSON.stringify(value).length <= REVIEW_REPLY_MAX;
function fitPrefix<T>(items: T[], set: (kept: T[]) => void, over: () => boolean) {
  let low = 0;
  let high = items.length;
  let best = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    set(items.slice(0, mid));
    if (over()) high = mid - 1;
    else {
      best = mid;
      low = mid + 1;
    }
  }
  set(items.slice(0, best));
}
function fitText(text: string, render: (chars: number) => string, set: (text: string) => void, over: () => boolean) {
  let low = 0;
  let high = text.length;
  let best = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    set(render(mid));
    if (over()) high = mid - 1;
    else {
      best = mid;
      low = mid + 1;
    }
  }
  set(best < 0 ? "" : render(best));
}
function fitPage(text: string, from: number, arg: string, set: (s: string) => void, over: () => boolean) {
  const remaining = text.length - from;
  const available = Math.max(0, Math.min(HANDBOOK_PAGE, remaining));
  const least = remaining > 0 ? 1 : 0;
  set(page(text, from, available, arg));
  if (!over()) return;
  let low = least;
  let high = remaining <= HANDBOOK_PAGE ? available - 1 : available;
  let best = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    set(page(text, from, mid, arg));
    if (over()) high = mid - 1;
    else {
      best = mid;
      low = mid + 1;
    }
  }
  set(page(text, from, best < 0 ? least : best, arg));
}
const RUNS_SHOWN = 20;
const TRACES = 4;
const ReviewCursor = z.object({
  runs: z.array(z.string().min(1).max(200)).max(RUNS_SHOWN),
  traces: z.array(z.string().min(1).max(200)).max(TRACES),
});
const REVIEW_CURSOR = /^[A-Za-z0-9_-]{1,4096}$/;
const decodeReviewCursor = (cursor: string) => {
  if (!REVIEW_CURSOR.test(cursor)) return undefined;
  return ReviewCursor.safeParse(parseJson(Buffer.from(cursor, "base64url").toString("utf8"))).data;
};
const parseReviewCursor = (cursor: string) => {
  const at = decodeReviewCursor(cursor);
  if (!at) throw new Error("bad agent review cursor");
  return at;
};
export const isAgentReviewCursor = (cursor: string) => decodeReviewCursor(cursor) !== undefined;
const reviewCursor = (runs: string[], traces: string[]) => Buffer.from(JSON.stringify({ runs, traces })).toString("base64url");

type ReviewRun = z.infer<typeof Run> & { truncated?: true };
type ReviewTrace = {
  task: number;
  state: string;
  ended_at: Date;
  why?: string;
  failed_writes: string[];
  last_words: string[];
  steps: number;
  slowest_commands?: string[];
  usd: number;
  truncated?: true;
};
type ReviewRunEntry = { value: ReviewRun; id: string };
type ReviewTraceEntry = { value: ReviewTrace; id: string };
type ReviewApp = { name: string; enabled: boolean; repo?: string; sources: string[] };
type AgentReviewPage = { key: string; runs: ReviewRun[]; runs_more: boolean; traces: ReviewTrace[]; traces_more: boolean; next_cursor?: string };
type AgentReview = {
  key: string;
  name: string;
  enabled: boolean;
  enabled_by: string;
  module: { name: string; enabled: boolean; enabled_by: string } | null;
  description: string;
  handbook: string;
  handbook_chars: number;
  rules: string;
  rules_chars: number;
  skills: string[];
  skills_more?: number;
  grants: string[];
  grants_more?: number;
  runs: ReviewRun[];
  runs_more: boolean;
  traces: ReviewTrace[];
  traces_more: boolean;
  spend: Awaited<ReturnType<typeof agentSpend>> & { days_more?: number };
  apps: ReviewApp[];
  apps_more: boolean;
  memory: string;
  tool_signals: Awaited<ReturnType<typeof tailSignals>> & { tail_calls_more?: number; find_misses_more?: number };
  next_cursor?: string;
};

const RunRow = Run.extend({ id: z.string() });
async function latestRuns(
  tx: Tx,
  ws: string,
  agent: string,
  o: { snapshot: Date; limit?: number },
): Promise<ReviewRunEntry[]> {
  const limit = Math.min(o.limit ?? RUNS_SHOWN, RUNS_SHOWN);
  const { rows } = await tx.query(
    `select x.id, t.number, x.state, left(x.why, 300) as why, x.ended_at from core.attempts x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
     where x.workspace_id = $1 and x.agent_id = $2 and x.started_at <= $3
     order by x.started_at desc, x.id desc limit $4`,
    [ws, agent, o.snapshot, limit],
  );
  return rows.map((raw) => {
    const row = RunRow.parse(raw);
    return { value: Run.parse(row), id: row.id };
  });
}

async function runsById(tx: Tx, ws: string, agent: string, ids: string[]): Promise<ReviewRunEntry[]> {
  const { rows } = await tx.query(
    `select x.id, t.number, x.state, left(x.why, 300) as why, x.ended_at from core.attempts x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
     where x.workspace_id = $1 and x.agent_id = $2 and x.id = any($3::text[])
     order by array_position($3::text[], x.id) limit $4`,
    [ws, agent, ids, ids.length],
  );
  return rows.map((raw) => {
    const row = RunRow.parse(raw);
    return { value: Run.parse(row), id: row.id };
  });
}

async function reviewPage(tx: Tx, ws: string, agent: { key: string; id: string }, cursor: string): Promise<AgentReviewPage> {
  const at = parseReviewCursor(cursor);
  const runs = at.runs.length ? await runsById(tx, ws, agent.id, at.runs) : [];
  const traces = at.traces.length ? await tracesById(tx, ws, agent.id, at.traces) : [];
  let runEnd = 0;
  let traceEnd = 0;
  const pageAt = (nextRuns: number, nextTraces: number): AgentReviewPage => {
    const runsMore = nextRuns < runs.length;
    const tracesMore = nextTraces < traces.length;
    const runsLeft = runs.slice(nextRuns).map((row) => row.id);
    const tracesLeft = traces.slice(nextTraces).map((row) => row.id);
    return {
      key: agent.key,
      runs: runs.slice(0, nextRuns).map((row) => row.value),
      runs_more: runsMore,
      traces: traces.slice(0, nextTraces).map((row) => row.value),
      traces_more: tracesMore,
      ...(runsMore || tracesMore
        ? { next_cursor: reviewCursor(runsLeft, tracesLeft) }
        : {}),
    };
  };
  let runsOpen = runEnd < runs.length;
  let tracesOpen = traceEnd < traces.length;
  while (runsOpen || tracesOpen) {
    let moved = false;
    if (runsOpen) {
      if (runEnd < runs.length) {
        if (reviewFits(pageAt(runEnd + 1, traceEnd))) {
          runEnd++;
          moved = true;
        } else runsOpen = false;
      } else runsOpen = false;
    }
    if (tracesOpen) {
      if (traceEnd < traces.length) {
        const next = traceEnd + 1;
        if (reviewFits(pageAt(runEnd, next))) {
          traceEnd = next;
          moved = true;
        } else if (traceEnd > 0 || reviewFits(pageAt(0, next))) {
          // A trace that fits on a page of its own goes to the cursor, whole, before any detail is trimmed.
          tracesOpen = false;
        } else {
          const entry = traces[next - 1];
          if (!entry) tracesOpen = false;
          else {
            const trace: ReviewTrace = { ...entry.value };
            traces[next - 1] = { ...entry, value: trace };
            const defer = () => {
              traces[next - 1] = entry;
              tracesOpen = false;
            };
            if (trace.slowest_commands) {
              delete trace.slowest_commands;
              trace.truncated = true;
            }
            if (reviewFits(pageAt(runEnd, next))) {
              traceEnd = next;
              moved = true;
            } else if (reviewFits(pageAt(0, next))) defer();
            else {
              if (trace.last_words.length || trace.failed_writes.length) {
                trace.last_words = [];
                trace.failed_writes = [];
                trace.truncated = true;
              }
              if (reviewFits(pageAt(runEnd, next))) {
                traceEnd = next;
                moved = true;
              } else defer();
            }
          }
        }
      } else tracesOpen = false;
    }
    if (!moved) break;
  }
  if (runEnd === 0 && traceEnd === 0 && traces.length) {
    const trace = traces[0]?.value;
    if (trace) {
      delete trace.slowest_commands;
      trace.last_words = [];
      trace.failed_writes = [];
      delete trace.why;
      trace.truncated = true;
      if (reviewFits(pageAt(0, 1))) traceEnd = 1;
    }
  }
  const result = pageAt(runEnd, traceEnd);
  if (!reviewFits(result)) throw new Error("agent review cursor page exceeds the reply cap");
  return result;
}

/** One agent as the settler reviews it: its definition, grants, latest runs and memory; undefined for an unknown key. `from`
 * and `rules_from` page the handbook and stored rules (each first page by default); `cursor` reads an omitted page of runs
 * and traces without the profile. */
export function agentReview(tx: Tx, ws: string, key: string, o: { memory: (agent: string) => Promise<string>; from?: number; rules_from?: number; cursor?: undefined; now?: Date }): Promise<AgentReview | undefined>;
export function agentReview(tx: Tx, ws: string, key: string, o: { memory: (agent: string) => Promise<string>; cursor: string; from?: number; rules_from?: number; now?: Date }): Promise<AgentReviewPage | undefined>;
export async function agentReview(
  tx: Tx,
  ws: string,
  key: string,
  o: { memory: (agent: string) => Promise<string>; from?: number; rules_from?: number; cursor?: string | undefined; now?: Date },
): Promise<AgentReview | AgentReviewPage | undefined> {
  const snapshot = o.now ?? new Date();
  const from = o.from ?? 0;
  const rulesFrom = o.rules_from ?? 0;
  const row = (
    await tx.query(
      `select a.id, a.key, a.name, a.enabled, ${setBySql("a.workspace_id", "'agent:' || a.id::text || ':enabled'")} as enabled_by,
              a.module, m.enabled as module_enabled, ${moduleOnSetBySql("m.workspace_id", "'module:' || m.name")} as module_enabled_by,
              a.handbook, a.rules, a.skills, a.description
       from core.agents a left join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module
       where a.workspace_id = $1 and a.key = $2`,
      [ws, key],
    )
  ).rows[0];
  if (!row) return undefined;
  const a = Profile.parse(row);
  if (o.cursor !== undefined) return reviewPage(tx, ws, a, o.cursor);
  const grants = (await tx.query("select connection || '.' || tool as t from core.grants where workspace_id = $1 and agent_id = $2 order by 1", [ws, a.id])).rows.map((r) => String(r.t));
  const runRows = await latestRuns(tx, ws, a.id, { snapshot });
  const traceRows = await runTraces(tx, ws, a.id, { snapshot });
  const runIds = runRows.map((row) => row.id);
  const traceIds = traceRows.map((row) => row.id);
  const runs = runRows.map((row) => row.value);
  const traces = traceRows.map((row) => row.value);
  const spend = await agentSpend(tx, ws, a.key, snapshot);
  const rules = a.rules ?? "";
  const allApps = (await tx.query("select name, enabled, decl->>'own_repo' as own_repo, decl->>'repo' as repo, decl->'sources' as sources from core.apps where workspace_id = $1 and owner = $2 order by updated_at desc, name", [ws, a.key])).rows.map((r) => {
    const app = OwnedApp.parse(r);
    const repo = app.own_repo ?? app.repo;
    return { name: app.name, enabled: app.enabled, ...(repo ? { repo } : {}), sources: app.sources ?? [] };
  });
  const out: AgentReview = {
    key: a.key,
    name: a.name,
    enabled: a.enabled,
    enabled_by: a.enabled_by,
    module: a.module === null ? null : { name: a.module, enabled: a.module_enabled ?? false, enabled_by: a.module_enabled_by },
    description: a.description,
    handbook: page(a.handbook, from),
    handbook_chars: a.handbook.length,
    rules: page(rules, rulesFrom, HANDBOOK_PAGE, "rules_from"),
    rules_chars: rules.length,
    skills: a.skills,
    grants,
    runs,
    runs_more: false,
    traces,
    traces_more: false,
    spend,
    apps: allApps.slice(0, APPS_SHOWN),
    apps_more: allApps.length > APPS_SHOWN,
    memory: await o.memory(a.id),
    tool_signals: await tailSignals(tx, ws, a.id),
  };
  // Budget order: slowest commands; runs to 8 and traces to 2; handbook page; find misses, tail calls, apps and spend days;
  // grants, skills and description; runs and traces to 1; remaining trace detail; memory. Omitted activity uses next_cursor.
  const over = () => !reviewFits(out);
  const syncCursor = () => {
    const runsLeft = runIds.slice(out.runs.length);
    const tracesLeft = traceIds.slice(out.traces.length);
    out.runs_more = runsLeft.length > 0;
    out.traces_more = tracesLeft.length > 0;
    if (runsLeft.length || tracesLeft.length) out.next_cursor = reviewCursor(runsLeft, tracesLeft);
    else delete out.next_cursor;
  };
  const cutRun = () => {
    if (out.runs.length > 1) {
      out.runs.pop();
      syncCursor();
    }
  };
  const cutTrace = () => {
    if (out.traces.length > 1) {
      out.traces.pop();
      syncCursor();
    }
  };
  if (over()) {
    for (const trace of out.traces) {
      if (trace.slowest_commands) {
        delete trace.slowest_commands;
        trace.truncated = true;
      }
    }
  }
  while (over() && out.runs.length > KEEP_RUNS) cutRun();
  while (over() && out.traces.length > KEEP_TRACES) cutTrace();
  if (over()) {
    fitPage(a.handbook, from, "from", (s) => { out.handbook = s; }, over);
    fitPage(rules, rulesFrom, "rules_from", (s) => { out.rules = s; }, over);
    if (over()) {
      const signals = { tail_calls: out.tool_signals.tail_calls.length, find_misses: out.tool_signals.find_misses.length };
      const spendDays = out.spend.days.length;
      while (over() && out.tool_signals.find_misses.length) out.tool_signals.find_misses.pop();
      while (over() && out.tool_signals.tail_calls.length) out.tool_signals.tail_calls.pop();
      while (over() && out.apps.length) {
        out.apps.pop();
        out.apps_more = true;
      }
      while (over() && out.spend.days.length) out.spend.days.pop();
      if (out.tool_signals.tail_calls.length < signals.tail_calls) out.tool_signals.tail_calls_more = signals.tail_calls - out.tool_signals.tail_calls.length;
      if (out.tool_signals.find_misses.length < signals.find_misses) out.tool_signals.find_misses_more = signals.find_misses - out.tool_signals.find_misses.length;
      if (out.spend.days.length < spendDays) out.spend.days_more = spendDays - out.spend.days.length;
    }
    if (over()) {
      const total = out.grants.length;
      fitPrefix(out.grants, (kept) => {
        out.grants = kept;
        if (kept.length < total) out.grants_more = total - kept.length;
        else delete out.grants_more;
      }, over);
    }
    if (over()) {
      const total = out.skills.length;
      fitPrefix(out.skills, (kept) => {
        out.skills = kept;
        if (kept.length < total) out.skills_more = total - kept.length;
        else delete out.skills_more;
      }, over);
    }
    if (over()) {
      const text = out.description;
      fitText(text, (chars) => clippedText(text, chars, (more) => `… [cut: ${more} more characters]`), (value) => {
        out.description = value;
      }, over);
    }
    if (over()) {
      const text = out.name;
      fitText(text, (chars) => clippedText(text, chars, (more) => `… [cut: ${more} more characters]`), (value) => {
        out.name = value;
      }, over);
    }
    fitPage(a.handbook, from, "from", (s) => { out.handbook = s; }, over);
    fitPage(rules, rulesFrom, "rules_from", (s) => { out.rules = s; }, over);
  }
  while (over() && out.runs.length > 1) cutRun();
  while (over() && out.traces.length > 1) cutTrace();
  if (over()) {
    for (const trace of out.traces) {
      if (trace.slowest_commands) {
        delete trace.slowest_commands;
        trace.truncated = true;
      }
      if (trace.last_words.length || trace.failed_writes.length) {
        trace.last_words = [];
        trace.failed_writes = [];
        trace.truncated = true;
      }
    }
  }
  if (over()) {
    for (const trace of out.traces) {
      if (trace.why !== undefined) {
        delete trace.why;
        trace.truncated = true;
      }
    }
  }
  if (over()) {
    const text = out.memory;
    fitText(text, (chars) => clippedText(text, chars, (more) => `[cut: ${more} more characters]`), (value) => {
      out.memory = value;
    }, over);
  }
  if (over()) {
    for (const run of out.runs) {
      if (run.why !== null) {
        run.why = null;
        run.truncated = true;
      }
    }
  }
  fitPage(a.handbook, from, "from", (s) => { out.handbook = s; }, over);
  fitPage(rules, rulesFrom, "rules_from", (s) => { out.rules = s; }, over);
  if (!reviewFits(out)) throw new Error("agent review exceeds the reply cap");
  syncCursor();
  return out;
}

const SIGNALS_SHOWN = 15;
const TailRow = z.object({ connection: z.string(), tool: z.string(), found: z.boolean().catch(false), n: z.coerce.number() });
const MissRow = z.object({ query: z.string(), n: z.coerce.number() });
/**
 * An agent's tool signals over the event window (the loop's `tool.tail_call` and `tool.find_miss`): the tools it reached by name
 * because they are not in its direct list, most called first (`found: false`: one it asked for and is not offered), and the
 * searches for a tool that found none. A tool called often enough joins its list by itself the next day; a miss is a tool or
 * grant the agent lacks, or one its handbook names wrong.
 */
async function tailSignals(tx: Tx, ws: string, agent: string) {
  const calls = await tx.query(
    `select coalesce(body->>'connection', '') as connection, coalesce(body->>'tool', '') as tool, body->>'found' = 'true' as found, count(*) as n from events.log
     where workspace_id = $1 and source = 'core' and kind = 'tool.tail_call' and body->>'agent' = $2 group by 1, 2, 3 order by n desc, 1, 2 limit $3`,
    [ws, agent, SIGNALS_SHOWN],
  );
  const misses = await tx.query(
    `select lower(coalesce(body->>'query', '')) as query, count(*) as n from events.log where workspace_id = $1 and source = 'core' and kind = 'tool.find_miss' and body->>'agent' = $2
     group by 1 order by n desc, 1 limit $3`,
    [ws, agent, SIGNALS_SHOWN],
  );
  return {
    tail_calls: calls.rows.map((r) => { const c = TailRow.parse(r); return { connection: c.connection, tool: c.tool, found: c.found, calls: c.n }; }),
    find_misses: misses.rows.map((r) => { const m = MissRow.parse(r); return { query: m.query, times: m.n }; }),
  };
}

/** What a trimmed review read keeps longest. */
const KEEP_RUNS = 8;
const KEEP_TRACES = 2;
const APPS_SHOWN = 10;
const OwnedApp = z.object({ name: z.string(), enabled: z.boolean(), own_repo: z.string().nullable(), repo: z.string().nullable(), sources: z.array(z.string()).nullable() });
/** How many of an agent's newest ended runs come with a trace, and what a trace carries of each. */
const TRACE_TEXT = 300;
const SlowCommands = z.array(z.object({ cmd: z.string(), at: z.string(), ms: z.number(), exit: z.number().nullable() }));
const StepCount = z.coerce.number().int().nonnegative().catch(0);
const SLOWEST = 5;
const TraceRow = z.object({ id: z.string(), number: z.coerce.number(), state: z.string(), why: z.string().nullable(), work_item: z.string(), ended_at: z.date(), usd: z.coerce.number() });

/**
 * The newest ended runs of an agent as the core's own journal holds them: the task, how it ended and the reason, the writes
 * that failed or were refused, the model's last words and the run's cost. All of it is data the agent wrote, clipped.
 */
async function traceEntries(tx: Tx, ws: string, rows: unknown[]): Promise<ReviewTraceEntry[]> {
  const out: ReviewTraceEntry[] = [];
  for (const raw of rows) {
    const r = TraceRow.parse(raw);
    const failed = await tx.query("select tool, connection, state from core.writes where workspace_id = $1 and attempt_id = $2 and state in ('failed', 'refused', 'unknown') order by created_at limit 6", [ws, r.id]);
    const said = await tx.query("select output->>'text' as text from core.model_outputs where workspace_id = $1 and work_item = $2 and coalesce(output->>'text', '') <> '' order by at desc, step desc limit 3", [ws, r.work_item]);
    const modelSteps = z.coerce.number().parse((await tx.query("select count(*) as n from core.model_outputs where workspace_id = $1 and work_item = $2", [ws, r.work_item])).rows[0]?.n ?? 0);
    // The steps and commands of the run's boxes: the box and its logs are purged soon after, the result is not.
    const boxes = await tx.query("select result->'commands' as commands, result->'steps' as steps from core.sandboxes where workspace_id = $1 and work_item = $2 and launched_by = $3", [ws, r.work_item, r.id]);
    const boxSteps = boxes.rows.reduce((n, x) => n + StepCount.parse(x.steps), 0);
    const slowest = boxes.rows.flatMap((x) => SlowCommands.catch([]).parse(x.commands)).sort((a, b) => b.ms - a.ms).slice(0, SLOWEST);
    const texts = said.rows.map((x) => z.string().parse(x.text));
    out.push({
      value: {
        task: r.number,
        state: r.state,
        ended_at: r.ended_at,
        ...(r.state !== "done" && r.why ? { why: clip(r.why, TRACE_TEXT) } : {}),
        failed_writes: failed.rows.map((x) => `${z.string().parse(x.connection)}.${z.string().parse(x.tool)}: ${z.string().parse(x.state)}`),
        last_words: texts.reverse().map((x) => clip(x, TRACE_TEXT)),
        steps: modelSteps + boxSteps,
        ...(slowest.length ? { slowest_commands: slowest.map((c) => `${(c.ms / 1000).toFixed(1)}s exit ${c.exit ?? "none"} at ${c.at}: ${c.cmd}`) } : {}),
        usd: r.usd,
      },
      id: r.id,
    });
  }
  return out;
}

async function runTraces(tx: Tx, ws: string, agent: string, o: { snapshot: Date; limit?: number }): Promise<ReviewTraceEntry[]> {
  const { rows } = await tx.query(
    `select x.id, t.number, x.state, x.why, x.work_item, x.ended_at,
       coalesce((select sum(l.usd) from core.ledger l where l.workspace_id = x.workspace_id and l.attempt_id = x.id), 0) as usd
     from core.attempts x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
     where x.workspace_id = $1 and x.agent_id = $2 and x.ended_at is not null and x.ended_at <= $3
     order by x.ended_at desc, x.id desc limit $4`,
    [ws, agent, o.snapshot, Math.min(o.limit ?? TRACES, TRACES)],
  );
  return traceEntries(tx, ws, rows);
}

async function tracesById(tx: Tx, ws: string, agent: string, ids: string[]): Promise<ReviewTraceEntry[]> {
  const { rows } = await tx.query(
    `select x.id, t.number, x.state, x.why, x.work_item, x.ended_at,
       coalesce((select sum(l.usd) from core.ledger l where l.workspace_id = x.workspace_id and l.attempt_id = x.id), 0) as usd
     from core.attempts x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
     where x.workspace_id = $1 and x.agent_id = $2 and x.id = any($3::text[])
     order by array_position($3::text[], x.id) limit $4`,
    [ws, agent, ids, ids.length],
  );
  return traceEntries(tx, ws, rows);
}

/** An agent's model spend over the last 7 days, newest day first, from the spend ledger (`fleetCosts`: priced calls). */
async function agentSpend(tx: Tx, ws: string, key: string, now: Date) {
  const days = (await fleetCosts(tx, ws, now, 7)).filter((c) => c.agent === key).map(({ day, calls, usd, tokens_in, tokens_out }) => ({ day, calls, usd, tokens_in, tokens_out }));
  return { days, total_usd: days.reduce((n, d) => n + d.usd, 0) };
}

const Cost = z.object({ day: z.string(), agent: z.string(), calls: z.coerce.number(), usd: z.coerce.number(), tokens_in: z.coerce.number(), tokens_out: z.coerce.number() });
/**
 * Model spend per agent per day (UTC) over the last `days`, from the spend ledger: priced calls and the money spent (as `SPENT` counts it), newest day
 * first. A call the provider priced at nothing adds nothing, so tokens and calls are the volume to rely on.
 */
export async function fleetCosts(tx: Tx, ws: string, now: Date, days: number) {
  const since = new Date(now.getTime() - days * 24 * HOUR).toISOString().slice(0, 10);
  const { rows } = await tx.query(
    `select s.day::text as day, coalesce(a.key, 'kernel') as agent, count(*) as calls, coalesce(sum(s.cost_usd), 0) as usd,
            coalesce(sum((s.tokens->>'input')::numeric), 0) as tokens_in, coalesce(sum((s.tokens->>'output')::numeric), 0) as tokens_out
     from core.spend s left join core.attempts x on x.workspace_id = s.workspace_id and x.id = s.attempt_id left join core.agents a on a.workspace_id = x.workspace_id and a.id = x.agent_id
     where s.workspace_id = $1 and s.day >= $2::date and s.status in ('settled', 'interrupted')
     group by s.day, a.key order by s.day desc, usd desc`,
    [ws, since],
  );
  return rows.map((r) => Cost.parse(r));
}

const DayCost = z.object({ day: z.string(), agent: z.string().nullable(), usd: z.coerce.number(), unsettled: z.coerce.number() });
type DayCost = z.infer<typeof DayCost>;
/** A spend figure, never a bare number: `settling` still has unpriced calls, so it can rise; `missing` has no day to read. */
function figure(rows: DayCost[], days: number) {
  if (!days) return { usd: null, state: "missing" as const };
  const usd = Math.round((rows.reduce((n, r) => n + r.usd, 0) / days) * 10_000) / 10_000;
  const unsettled = rows.reduce((n, r) => n + r.unsettled, 0);
  return unsettled ? { usd, state: "settling" as const, unsettled_calls: unsettled } : { usd, state: "complete" as const };
}

/**
 * The owner's morning figures, on their days (`zone`): yesterday's spend, the daily average of the seven days before it (only
 * the days the install existed) and yesterday's three costliest agents.
 */
export async function fleetSummary(tx: Tx, ws: string, now: Date, zone: string) {
  const today = dayIn(zone, now);
  const ago = (n: number) => new Date(Date.parse(today) - n * 24 * HOUR).toISOString().slice(0, 10);
  const yesterday = ago(1);
  const born = z.string().parse((await tx.query("select (created_at at time zone $2)::date::text as day from core.workspaces where id = $1", [ws, zone])).rows[0]?.day);
  const rows = (
    await tx.query(
      `select (s.at at time zone $2)::date::text as day, a.key as agent, coalesce(sum(${SPENT}), 0) as usd, count(*) filter (where s.status in ('reserved', 'estimated')) as unsettled
       from core.spend s left join core.attempts x on x.workspace_id = s.workspace_id and x.id = s.attempt_id left join core.agents a on a.workspace_id = x.workspace_id and a.id = x.agent_id
       where s.workspace_id = $1 and s.at >= $3 and not ${isEnvelope("s")} group by 1, 2`,
      [ws, zone, new Date(now.getTime() - 10 * 24 * HOUR)],
    )
  ).rows.map((r) => DayCost.parse(r));
  const before = [2, 3, 4, 5, 6, 7, 8].map(ago).filter((d) => d >= born);
  const last = rows.filter((r) => r.day === yesterday);
  const top = last
    .flatMap((r) => (r.agent !== null && (r.usd > 0 || r.unsettled > 0) ? [{ agent: r.agent, ...figure([r], 1) }] : []))
    .sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0) || a.agent.localeCompare(b.agent))
    .slice(0, 3);
  return {
    yesterday,
    spend_yesterday: figure(last, yesterday >= born ? 1 : 0),
    average_7d: { ...figure(rows.filter((r) => before.includes(r.day)), before.length), days: before.length },
    top_agents: yesterday >= born ? top : [],
  };
}

// Each routine with what a change through change_settings / change_authority names: its schedule and each field's revision.
const CatalogRoutine = z.object({ routine: z.string(), title: z.string(), schedule: z.string(), cron: z.string().nullable(), tz: z.string().nullable(), paused: z.boolean(), paused_by: z.string(), revs: z.record(z.string(), z.coerce.number()) });
const CatalogAgent = z.object({ id: z.string(), key: z.string(), name: z.string(), description: z.string(), module: z.string().nullable(), reports_to: z.string().nullable(), enabled: z.boolean(), internal: z.boolean(), enabled_by: z.string(), routines: z.array(CatalogRoutine) });
const CatalogModule = z.object({ name: z.string(), tier: z.string(), state: z.string(), enabled: z.boolean(), enabled_by: z.string() });
const CatalogApp = z.object({ name: z.string(), module: z.string(), owner: z.string(), enabled: z.boolean() });
const CatalogConnection = z.object({ name: z.string(), module: z.string(), status: z.string() });
/** The key of the agent that takes code work (the setting `code_agent`), as committed: its row, else the declaration's default. */
export async function codeAgentIn(tx: Tx, ws: string): Promise<string> {
  const { rows } = await tx.query("select value from core.settings where workspace_id = $1 and key = 'code_agent'", [ws]);
  return z.string().min(1).catch(CODE_AGENT_DEFAULT).parse(rows[0]?.value);
}
/** What the fleet can do and who owns what: its agents (with their routines), modules, apps and connections. */
export async function fleetCatalog(tx: Tx, ws: string) {
  const agents = await tx.query(
    `select a.id, a.key, a.name, a.description, a.module, r.key as reports_to, a.enabled, a.internal, ${setBySql("a.workspace_id", "'agent:' || a.id::text || ':enabled'")} as enabled_by,
            coalesce((select json_agg(json_build_object('routine', s.key, 'title', s.task_template->>'title', 'schedule', s.id, 'cron', s.cron, 'tz', s.tz, 'paused', s.paused, 'paused_by', ${setBySql("s.workspace_id", scheduleSubject("s.id", "'paused'"))},
              'revs', (select coalesce(json_object_agg(f, coalesce((select r.rev from core.subject_revs r where r.workspace_id = s.workspace_id and r.subject_key = ${scheduleSubject("s.id", "f")}), 0)), '{}')
                       from unnest(array['cron', 'tz', 'paused']) f)) order by s.key)
              from core.schedules s where s.workspace_id = a.workspace_id and s.agent_id = a.id and s.key is not null), '[]') as routines
     from core.agents a left join core.agents r on r.workspace_id = a.workspace_id and r.id = a.reports_to where a.workspace_id = $1 order by a.key`,
    [ws],
  );
  const modules = await tx.query(`select m.name, m.tier, m.state, m.enabled, ${moduleOnSetBySql("m.workspace_id", "'module:' || m.name")} as enabled_by from core.modules m where m.workspace_id = $1 order by m.name`, [ws]);
  const apps = await tx.query("select name, module, owner, enabled from core.apps where workspace_id = $1 order by name", [ws]);
  const connections = await tx.query("select name, module, status from core.connections where workspace_id = $1 order by name", [ws]);
  return {
    agents: agents.rows.map((r) => CatalogAgent.parse(r)),
    modules: modules.rows.map((r) => CatalogModule.parse(r)),
    apps: apps.rows.map((r) => CatalogApp.parse(r)),
    connections: connections.rows.map((r) => CatalogConnection.parse(r)),
  };
}
