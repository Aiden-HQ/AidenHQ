import { clip } from "@aidenhq/core-sdk";
import { z } from "zod";
import { setBySql, sourceEmpty, type Tx } from "../store/index.ts";
import { cut, detectorLists, HOUR, LIMIT, TITLE, type DetectorLists, type List } from "./fleet-detector.ts";
import type { ModuleGate } from "./subscribe.ts";
import { unarmedSql } from "./unarmed-sql.ts";

// The fleet read the settler (the agent of the module providing `fleet_ops`) works from: what the core's leases, journal and
// wait expiry leave for a judgement. Each list names the task or routine and the fact that put it there; nothing here acts.
// Every list holds at most LIMIT rows, oldest first, and says when it was cut (`more`), so a missing row means recovered only
// on a list that was not cut.

/** Work owed to an agent that the scheduler could start but has not, this long after it came due. */
const QUEUED_MS = HOUR;
/** A child waiting on its requesting agent's answer this long. */
const ASKED_MS = HOUR;
/** A routine whose next fire is this far overdue: its schedule stopped. */
const MISSED_MS = 15 * 60_000;
/** A source scope whose last this many passes failed in a row. */
const SOURCE_FAILS = 3;
/** A source scope whose newest pass failed (a rate limit is not counted in a row) and that has had no good poll this long, or none since its account connected (a history walk counts from when the scope started: its live polls say nothing of the walk). */
const SOURCE_STALL_MS = HOUR;
// A shortfall or a cut is listed while it is this recent (the legacy detector's window).
const INCOMPLETE_MS = 8 * 24 * HOUR;
/** No finished pass from any connected source for this long, with a poll overdue, is a fleet-wide stop: `all-sources-silent`. */
const SILENT_MS = 10 * 60_000;
/** A closed gap stays listed this long so the hourly Steward can read it (the row then leaves the list). */
const GAP_KEEP_MS = 2 * HOUR;
/** A source whose tables hold no rows while a finished pass this recent reported rows: green passes over an empty warehouse. */
const EMPTY_MS = 2 * HOUR;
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
// A connected source that keeps failing, or waits on the owner to authorize it
// (`needs_authorization`): what the runner's own cursor repair or authorization backoff left.
// `auth`: set while a scope waits on the owner to authorize it (the provider's own words and the page that fixes it), so a
// refused credential is routed with its fix, not just its error. Only once the run of refusals reaches the bound: a single
// refusal that recovers on its next poll is not an owner action, so it never reaches the settler as a source to reconnect.
// `overdue_since`: set when the scope's next pass (or its account's rate-limit pause, if later) was due over an hour ago and has
// not run, failing or not: a scope that silently stopped. `connected` false says its connection is the reason.
const Source = z.object({
  source: z.string(), account: z.string(), scope: z.string(), state: z.string(), fails: z.coerce.number(), last_error: z.string().nullable(), covered_to: z.date().nullable(),
  auth: z.object({ cause: z.string(), message: z.string(), url: z.string().optional(), fails: z.coerce.number() }).nullable(),
  overdue_since: z.date().nullable(), connected: z.boolean(),
});

// A scope whose passes finish but read fewer records than the source held (its last two finished passes, both measured, `fetched < total`):
// records are being missed. A pass that ends with more to read is not a cut here (the scope walks on at once), so only the shortfall lists
// a scope. `latest_*` say what its newest pass was (`detail` is the writer's own words and `latest_error` the failure of one that failed:
// neither is the core's, so the tool fences them).
const Incomplete = z.object({
  source: z.string(),
  scope: z.string(),
  short: z.boolean(),
  total: z.coerce.number().nullable(),
  fetched: z.coerce.number().nullable(),
  last_finished_at: z.date().nullable(),
  latest_at: z.date(),
  latest_finished: z.boolean().nullable(),
  detail: z.string().nullable(),
  latest_error: z.string().nullable(),
});

// A module that reports its own work failing while it stays up (`module.health`): its words, fenced by the tool.
const Degraded = z.object({ module: z.string(), detail: z.string(), since: z.date() });

// A source whose tables hold no rows while a recent finished pass reported rows: its passes are green but nothing is
// readable. Independent of `last_ok`: the pass that reports rows is the evidence, not the failure flag.
const Empty = z.object({ source: z.string(), last_rows: z.coerce.number(), last_finished_at: z.date(), why: z.string() });

// No connected source finished a pass for 10 minutes. `since` is the last finished pass before the gap, `until` the first
// one after it (null while the gap is still open); `expected` is true when the kernel's own heartbeat shows the host slept or
// restarted instead of the fleet stalling (a boot or suspend mark, or the kernel/postgres starting inside the gap), so the
// Steward logs a note rather than opening an incident. A live scheduler whose heartbeat went stale is an incident: the host
// is up but the kernel stopped ticking.
const Silent = z.object({
  since: z.date(),
  until: z.date().nullable(),
  gap_ms: z.coerce.number(),
  expected: z.boolean(),
  reason: z.string().nullable(),
  kernel_boot: z.date().nullable(),
  heartbeat_at: z.date().nullable(),
  postgres_started_at: z.date().nullable(),
  applied_at: z.date().nullable(),
});

// An enabled module's connection to a vendor's own MCP server that no agent holds a tool of: connected (or not) but nobody can use it.
const Ungranted = z.object({ connection: z.string(), module: z.string(), status: z.string() });

// An optional extra (the module works without it, so the owner was never asked to connect it) that worked and stopped while an
// agent holds a tool of it: the fleet's to repair. `since`: when it last worked. `problem` is the connection's own words (fenced by the tool).
const Lost = z.object({ connection: z.string(), module: z.string(), status: z.string(), since: z.date(), problem: z.string().nullable(), agents: z.array(z.string()) });

type FleetStatus = {
  // Open agent tasks left with nothing to move them (nothing armed, or a failed item parked), each already told once to whoever asked (`to`: agent, owner, module or parked).
  unarmed: List<z.infer<typeof Unarmed>>;
  queued: List<z.infer<typeof Queued>>;
  asked: List<z.infer<typeof Asked>>;
  owner_stale: List<z.infer<typeof Owner>>;
  failing_agents: List<z.infer<typeof Failing>>;
  failing_routines: List<z.infer<typeof FailingRoutine>>;
  missed_routines: List<z.infer<typeof Missed>>;
  paused_routines: List<z.infer<typeof Routine>>;
  held_routines: List<z.infer<typeof Held>>;
  failing_sources: List<z.infer<typeof Source>>;
  incomplete_sources: List<z.infer<typeof Incomplete>>;
  empty_sources: List<z.infer<typeof Empty>>;
  all_sources_silent: List<z.infer<typeof Silent>>;
  degraded_modules: List<z.infer<typeof Degraded>>;
  ungranted_connections: List<z.infer<typeof Ungranted>>;
  lost_connections: List<z.infer<typeof Lost>>;
} & DetectorLists;

/** Lists the Steward does not settle: the unarmed list is told to whoever asked already, and the owner's stale tasks have their own recheck. */
export const STEWARD_SKIPS = new Set<keyof FleetStatus>(["unarmed", "owner_stale"]);

// A finished pass with no error: the ingest log's rows that are passes (a gap marker, a running start or a retirement is not).
const pass = (a: string) => `${a}.status is null and ${a}.error is null and ${a}.finished is true`;

async function list<T>(tx: Tx, schema: z.ZodType<T>, sql: string, params: unknown[]): Promise<List<T>> {
  const { rows } = await tx.query(`${sql} limit ${LIMIT + 1}`, params);
  const { items, more } = cut(rows);
  return { items: items.map((r) => schema.parse(r)), more };
}

// The ingest log exists once any source has loaded.
const hasIngestLog = async (tx: Tx): Promise<boolean> => Boolean((await tx.query("select to_regclass('src_meta.ingest_run') is not null as present")).rows[0]?.present);

// A schedule's revision subject: `field` is a SQL expression for the field's name.
const scheduleSubject = (id: string, field: string) => `'schedule:' || lower(${id}::text) || ':' || ${field}`;

// Sources whose tables hold no rows while a recent finished pass reported rows. The probe reads the source's own tables
// (the views are granted only to readers); a source with no applied schema is not a candidate.
async function emptySources(tx: Tx, ws: string, now: Date): Promise<List<z.infer<typeof Empty>>> {
  if (!(await hasIngestLog(tx))) return { items: [], more: false };
  const { rows } = await tx.query(
    `select distinct on (i.source) i.source, i.rows, i.finished_at
     from src_meta.ingest_run i join core.source_schemas s on s.workspace_id = i.workspace_id and s.source = i.source and s.applied_at is not null
     where i.workspace_id = $1 and i.status is null and i.error is null and i.finished is true and i.rows > 0 and i.finished_at >= $2
     order by i.source, i.finished_at desc`,
    [ws, new Date(now.getTime() - EMPTY_MS)],
  );
  const items: z.infer<typeof Empty>[] = [];
  for (const r of rows) {
    const source = z.string().parse(r.source);
    if (!(await sourceEmpty(tx, ws, source)).empty) continue;
    items.push({
      source,
      last_rows: z.coerce.number().parse(r.rows),
      last_finished_at: z.date().parse(r.finished_at),
      why: "its passes report rows but its tables hold none: the rows may not have been carried, or its warehouse scopes may be retired by bulk ingest",
    });
    if (items.length > LIMIT) break;
  }
  return cut(items);
}

const ROUTINE_COLS = `s.key as routine, a.key as agent, s.id::text as schedule,
  coalesce((select r.rev from core.subject_revs r where r.workspace_id = s.workspace_id and r.subject_key = ${scheduleSubject("s.id", "'paused'")}), 0) as paused_rev,
  ${setBySql("s.workspace_id", scheduleSubject("s.id", "'paused'"))} as paused_by`;

export async function fleetStatus(tx: Tx, ws: string, now: Date, ownerAfter = 0, o: { gate?: ModuleGate } = {}): Promise<FleetStatus> {
  const before = (ms: number) => new Date(now.getTime() - ms);
  const title = `left(t.title, ${TITLE}) as title`;
  return {
    unarmed: await list(
      tx,
      Unarmed,
      `select * from (
         select t.number, ${title}, a.key as agent, e.at as since, e.result->>'to' as to
         from (${unarmedSql("$1", null, true)}) u join core.tasks t on t.workspace_id = $1 and t.id = u.task
         join core.agents a on a.workspace_id = t.workspace_id and a.id = u.agent
         join core.effects e on e.workspace_id = t.workspace_id and e.effect_key = 'failed:' || u.item and e.result->>'to' is distinct from 'seeded'
         union all
         -- A failed item parked until input or a Retry: reported once under the same key, and left standing.
         select t.number, ${title}, a.key, e.at, 'parked'
         from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id
         join core.agents a on a.workspace_id = p.workspace_id and a.id = p.agent_id and a.enabled
         left join core.effects e on e.workspace_id = p.workspace_id and e.effect_key = 'failed:' || p.item
         where p.workspace_id = $1 and p.failed_rev is not null and p.live_run is null and p.revision <= p.failed_rev and t.status = 'open' and t.chat_agent is null
       ) x order by since`,
      [ws],
    ),
    // What the scheduler could start (not a failed item waiting for a retry or new input): owed this long and not started.
    queued: await list(
      tx,
      Queued,
      `select t.number, ${title}, a.key as agent, a.enabled as agent_enabled, p.due_at as since from core.pending p
       join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id join core.agents a on a.workspace_id = p.workspace_id and a.id = p.agent_id
       where p.workspace_id = $1 and p.revision > p.acked and p.live_run is null and (p.failed_rev is null or p.revision > p.failed_rev)
         and p.due_at < $2 and t.status not in ('done', 'cancelled')
       order by p.due_at`,
      [ws, before(QUEUED_MS)],
    ),
    asked: await list(
      tx,
      Asked,
      `select t.number, ${title}, a.key as agent, t.updated_at as since, r.number as requester_task from core.tasks t
       join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id
       left join core.tasks r on r.workspace_id = t.workspace_id and r.id::text = t.waiting_on->'requester'->>'task'
       where t.workspace_id = $1 and t.status = 'waiting_owner' and t.waiting_on->>'kind' = 'reply' and t.waiting_on->'requester'->>'kind' = 'agent' and t.updated_at < $2
       order by t.updated_at`,
      [ws, before(ASKED_MS)],
    ),
    owner_stale: await list(
      tx,
      Owner,
      `select t.number, ${title}, t.updated_at as since from core.tasks t join core.users u on u.workspace_id = t.workspace_id and u.id = t.assignee_user_id
       where t.workspace_id = $1 and u.role = 'owner' and t.status in ('open', 'waiting_owner') and t.merged_into is null and t.updated_at < $2 and t.number > $3
         and not exists (select 1 from core.snoozes z where z.workspace_id = t.workspace_id and z.user_id = u.id and z.ref = 'task:' || t.id::text and z.until > $4)
       order by t.number`,
      [ws, before(OWNER_STALE_MS), ownerAfter, now],
    ),
    // An enabled agent whose last runs all failed (ended runs only: a superseded or refused run is the core's own doing), and an
    // agent that cannot run at all (off, with work waiting for it, or its module refused at load), with why.
    failing_agents: await list(
      tx,
      Failing,
      `select name, last_why from (
         select a.key as name, left((array_agg(x.why order by x.ended_at desc))[1], 300) as last_why from core.agents a
         join lateral (select state, why, ended_at from core.attempts x where x.workspace_id = a.workspace_id and x.agent_id = a.id and x.state in ('done', 'failed') order by x.ended_at desc limit ${FAILS}) x on true
         where a.workspace_id = $1 and a.enabled group by a.key having count(*) = ${FAILS} and bool_and(x.state = 'failed')
         union all
         select a.key, left('cannot run: ' || case when m.state = 'refused' then 'its module ' || m.name || ' was refused at load: ' || coalesce(m.why, 'no reason recorded')
                                                   when m.name is not null and not m.enabled then 'its module ' || m.name || ' is turned off' else 'the agent is disabled' end
                            || case when w.n > 0 then ' (' || w.n || ' task' || case when w.n = 1 then '' else 's' end || ' waiting)' else '' end, 300)
         from core.agents a left join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module
         cross join lateral (select count(*) as n from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id
                             where p.workspace_id = a.workspace_id and p.agent_id = a.id and p.revision > p.acked and p.live_run is null and t.status not in ('done', 'cancelled')) w
         where a.workspace_id = $1 and not a.enabled and (w.n > 0 or (m.state = 'refused' and m.enabled))
       ) f order by name`,
      [ws],
    ),
    failing_routines: await list(
      tx,
      FailingRoutine,
      `select ${ROUTINE_COLS}, left((array_agg(x.why order by x.ended_at desc))[1], 300) as last_why from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
       join lateral (select x.state, x.why, x.ended_at from core.attempts x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
                     where x.workspace_id = s.workspace_id and t.schedule_id = s.id and x.state in ('done', 'failed') order by x.ended_at desc limit ${FAILS}) x on true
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
    failing_sources: await list(
      tx,
      Source,
      `select s.source, s.account, s.scope, s.state, s.fails, left(s.last_error, 300) as last_error, s.covered_to, s.auth,
         case when a.live and s.state in ('starting', 'history', 'live') and s.next_at is not null and greatest(s.next_at, a.paused_until) < $2
              and exists (select 1 from core.source_schemas ss join core.modules m on m.workspace_id = ss.workspace_id and m.name = ss.module and m.state = 'loaded' and m.enabled where ss.workspace_id = s.workspace_id and ss.source = s.source) then greatest(s.next_at, a.paused_until) end as overdue_since,
         -- The module's connection named as the source when it has one (the usual pairing), else every connection of the module:
         -- one that needs signing in is the likely reason, never read as the scheduler's fault.
         coalesce((select c.status = 'connected' from core.source_schemas ss join core.connections c on c.workspace_id = ss.workspace_id and c.module = ss.module and c.name = ss.source
                   where ss.workspace_id = s.workspace_id and ss.source = s.source),
                  not exists (select 1 from core.source_schemas ss join core.connections c on c.workspace_id = ss.workspace_id and c.module = ss.module and c.status <> 'connected'
                              where ss.workspace_id = s.workspace_id and ss.source = s.source)) as connected
       from core.source_scopes s
       join core.source_accounts a on a.workspace_id = s.workspace_id and a.source = s.source and a.account = s.account
       where s.workspace_id = $1 and a.disconnected_at is null
         and (s.state = 'needs_authorization' or coalesce((s.auth->>'fails')::int, 0) >= ${SOURCE_FAILS} or (s.state <> 'retired' and (s.fails >= ${SOURCE_FAILS} or (s.last_error is not null and case when s.state = 'history' then s.live_since else coalesce(s.covered_to, a.live_since) end < $2)))
              -- Due over an hour ago and not run, with or without an error: a one-time scope that finished (no next pass) is not.
              or (a.live and s.state in ('starting', 'history', 'live') and s.next_at is not null and greatest(s.next_at, a.paused_until) < $2
              and exists (select 1 from core.source_schemas ss join core.modules m on m.workspace_id = ss.workspace_id and m.name = ss.module and m.state = 'loaded' and m.enabled where ss.workspace_id = s.workspace_id and ss.source = s.source)))
       order by s.source, s.account, s.scope`,
      [ws, before(SOURCE_STALL_MS)],
    ),
    // Passes read from the ingest log: a gap marker and a pass still running are not passes, a retirement is a cutoff for its
    // scope's history (a re-added scope starts fresh), and a scope whose newest pass is retired is in no list. Listed while the
    // shortfall is recent.
    incomplete_sources: await list(
      tx,
      Incomplete,
      // Read per scope, only for scopes with a short pass in the window: a listed scope's latest pass is short and inside it.
      `with cand as (select distinct source, scope from src_meta.ingest_run
                     where workspace_id = $1 and status is null and error is null and finished is true and fetched < total and finished_at > $2)
       select c.source, c.scope, r.short, r.total, r.fetched, r.last_finished_at, l.latest_at, l.latest_finished, l.detail, l.latest_error
       from cand c
       cross join lateral (select max(i.finished_at) as at from src_meta.ingest_run i where i.workspace_id = $1 and i.source = c.source and i.scope = c.scope and i.status = 'retired') s
       cross join lateral (select i.status from src_meta.ingest_run i where i.workspace_id = $1 and i.source = c.source and i.scope = c.scope
                             and i.status is distinct from 'gap' and i.status is distinct from 'running' order by i.finished_at desc limit 1) w
       cross join lateral (select i.finished_at as latest_at, i.finished as latest_finished, left(i.detail, 300) as detail, left(i.error, 300) as latest_error from src_meta.ingest_run i
                             where i.workspace_id = $1 and i.source = c.source and i.scope = c.scope and i.status is null and i.finished_at > coalesce(s.at, '-infinity')
                             order by i.finished_at desc limit 1) l
       -- The scope's last two finished passes: short when both measured less than their total. The first is the latest.
       cross join lateral (select count(*) = 2 and bool_and(q.total is not null and q.fetched is not null and q.fetched < q.total) as short,
                                  (array_agg(q.total order by q.finished_at desc))[1] as total, (array_agg(q.fetched order by q.finished_at desc))[1] as fetched,
                                  max(q.finished_at) as last_finished_at
                           from (select i.total, i.fetched, i.finished_at from src_meta.ingest_run i
                                 where i.workspace_id = $1 and i.source = c.source and i.scope = c.scope and ${pass("i")} and i.finished_at > coalesce(s.at, '-infinity')
                                 order by i.finished_at desc limit 2) q) r
       where w.status is distinct from 'retired' and r.short and r.last_finished_at > $2
       order by c.source, c.scope`,
      [ws, before(INCOMPLETE_MS)],
    ),
    empty_sources: await emptySources(tx, ws, now),
    // One row per all-sources stop: no pass for ten minutes while a connected, enabled scope is ten minutes past the poll it
    // scheduled, or a failed pass's own scheduled retry is ten minutes overdue (so a vendor's rate-limit delay is not a stall);
    // and a gap that closed within two hours, for the hourly Steward to read. Each source's own scheduled poll decides a closed
    // gap, and only a scope that stayed eligible across that gap counts (so a faster source added later, or a deliberate
    // disconnect and reconnect, does not rewrite history). A pass is every finished error-free pass, retired scopes
    // included: the fleet's timeline is what happened.
    // The kernel's own heartbeat says whether the host slept or restarted through the gap (a mark, or a boot inside it),
    // which makes it a note, not an incident; a kernel that ticked straight through, or one that went silent on an awake
    // host, leaves `expected` false. `applied_at` is the latest apply the kernel opened inside the gap
    // (`core_meta.reopened`), evidence only.
    all_sources_silent: (await hasIngestLog(tx))
      ? await list(
      tx,
      Silent,
      `with hb as (select at, boot, coalesce(events, '[]'::jsonb) as events from core.kernel_heartbeat where workspace_id = $1),
       -- A scope waits for its account's rate-limit pause too, so a vendor's long wait is not a stall.
       eligible as (select s.source, s.account, s.account || '/' || s.scope as run_scope, s.every_ms, case when s.next_at is not null then greatest(s.next_at, a.paused_until) end as next_at, s.live_run,
                           coalesce(s.live_since, a.live_since) as start_at
                    from core.source_scopes s
                    join core.source_accounts a on a.workspace_id = s.workspace_id and a.source = s.source and a.account = s.account
                    join core.source_schemas ss on ss.workspace_id = s.workspace_id and ss.source = s.source
                    join core.modules m on m.workspace_id = ss.workspace_id and m.name = ss.module and m.state = 'loaded' and m.enabled
                    where s.workspace_id = $1 and s.state in ('starting', 'history', 'live', 'needs_authorization')
                      and s.every_ms > 0 and a.live and a.disconnected_at is null
                      and exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.module = ss.module and c.status = 'connected')),
       last as (select max(i.finished_at) as at from src_meta.ingest_run i where i.workspace_id = $1 and ${pass("i")}),
       first as (select min(e.start_at) as at from eligible e),
       gaps as (
         select coalesce(l.at, f.at) as starts, null::timestamptz as ends from last l, first f
         where coalesce(l.at, f.at) is not null and coalesce(l.at, f.at) <= $3
           and (exists (select 1 from eligible e where e.live_run is null
                          and $2 >= coalesce(e.next_at, e.start_at + make_interval(secs => e.every_ms::double precision / 1000.0)) + make_interval(secs => $4))
                or (coalesce(l.at, f.at) <= $2 - make_interval(secs => $4)
                    and exists (select 1 from src_meta.ingest_run i join eligible e on e.run_scope = i.scope and e.source = i.source
                                where i.workspace_id = $1 and i.finished_at > coalesce(l.at, f.at) and i.finished_at <= $2
                                  and (i.error is not null or i.finished is not true)
                                  -- The poll the failed pass scheduled (its cadence, or a vendor's retry deadline) is itself ten
                                  -- minutes overdue: a retry the vendor asked to wait for is not a stall.
                                  and coalesce(i.next_at, i.finished_at + make_interval(secs => e.every_ms::double precision / 1000.0)) <= $2 - make_interval(secs => $4))))
         union all
         -- Only a gap that closed inside the window is listed: the passes in it, and the last one before it, which opens the first.
         select p.starts, p.ends from (select lag(q.finished_at) over (order by q.finished_at) as starts, q.finished_at as ends
                                       from (select i.finished_at from src_meta.ingest_run i where i.workspace_id = $1 and ${pass("i")} and i.finished_at > $2 - make_interval(secs => $5)
                                             union
                                             select (select max(i.finished_at) from src_meta.ingest_run i where i.workspace_id = $1 and ${pass("i")} and i.finished_at <= $2 - make_interval(secs => $5))) q) p
         where p.starts is not null and p.ends > $2 - make_interval(secs => $5)
           and p.ends - p.starts >= make_interval(secs => $4)
           and exists (select 1 from eligible e
                       -- Only a scope that was eligible across the whole gap counts: a reconnect restarts its start, so a
                       -- deliberate disconnect and reconnect does not pair the passes on either side of it.
                       where e.start_at <= p.starts
                         -- The scope's own latest pass at or before the gap decides it, never an older one: its scheduled
                         -- poll (cadence, or a vendor's Retry-After) plus the bound must be at or before the closing pass,
                         -- so a source polling on time is not flagged off the first pass it ever made.
                         and p.ends >= (select coalesce(q1.next_at, q1.finished_at + make_interval(secs => e.every_ms::double precision / 1000.0))
                                        from src_meta.ingest_run q1
                                        where q1.workspace_id = $1 and ${pass("q1")} and q1.source = e.source and q1.scope = e.run_scope and q1.finished_at <= p.starts
                                        order by q1.finished_at desc limit 1) + make_interval(secs => $4)
                         -- A rate limit on its account held every scope of it: the pause the limited pass recorded is the scope's
                         -- deadline too.
                         and not exists (select 1 from src_meta.ingest_run i2 where i2.workspace_id = $1 and i2.source = e.source
                                           and left(i2.scope, length(e.account) + 1) = e.account || '/' and i2.error like 'rate limited%'
                                           and i2.finished_at <= p.ends and i2.next_at + make_interval(secs => $4) > p.ends)
                         and exists (select 1 from src_meta.ingest_run q2 where q2.workspace_id = $1 and ${pass("q2")} and q2.source = e.source and q2.scope = e.run_scope and q2.finished_at >= p.ends))),
       pg as (select pg_postmaster_start_time() as started),
       marks as (select (e->>'at')::timestamptz as at, e->>'kind' as kind from hb cross join lateral jsonb_array_elements(hb.events) e),
       stop as (select g.starts, g.ends,
                       (g.ends is not null and h.boot between g.starts and g.ends) or (g.ends is null and h.boot between g.starts and $2 and h.boot >= $2 - interval '10 minutes') as boot_now,
                       (g.ends is not null and pg.started between g.starts and g.ends) or (g.ends is null and pg.started between g.starts and $2 and pg.started >= $2 - interval '10 minutes') as pg_now,
                       exists (select 1 from marks m where m.kind = 'boot' and m.at between g.starts and coalesce(g.ends, $2)
                              and (g.ends is not null or m.at >= $2 - interval '10 minutes')) as booted,
                       exists (select 1 from marks m where m.kind = 'suspend' and m.at between g.starts and coalesce(g.ends, $2)
                              and (g.ends is not null or m.at >= $2 - interval '10 minutes')) as slept,
                       -- The scheduler ticked through the gap, as the kernel's own heartbeat shows. (No heartbeat at all is
                       -- not this: a fresh kernel that has not written one yet only excuses a gap through a boot mark.)
                       g.ends is null and (h.at is null or h.at < $2 - interval '2 minutes') as stale,
                       g.ends is null and (h.at is null or h.at < g.starts) as unheard
                from gaps g left join hb h on true cross join pg)
       select s.starts as since, s.ends as until, floor(extract(epoch from coalesce(s.ends, $2) - s.starts) * 1000)::bigint as gap_ms,
         -- Only the host-not-running evidence excuses a gap: a boot or suspend mark in it, or the kernel/postgres starting
         -- inside it. A live but stale heartbeat is the scheduler wedged on an awake host, so it raises an incident, not a note.
         coalesce(s.pg_now, false) or coalesce(s.boot_now, false) or coalesce(s.booted, false) or coalesce(s.slept, false) as expected,
         -- Host-not-running evidence names the reason first, so a note says what explained the gap (a stale heartbeat is only
         -- reported when nothing did, and then it is an incident).
         case when coalesce(s.pg_now, false) then 'postgres started inside the gap'
              when coalesce(s.boot_now, false) or coalesce(s.booted, false) then 'the kernel started inside the gap'
              when coalesce(s.slept, false) then 'the host was suspended: the kernel saw wall time pass that its monotonic clock did not'
              when coalesce(s.stale, false) then 'the kernel heartbeat stopped while the process ran: the scheduler is not ticking'
              when coalesce(s.unheard, false) then 'no kernel heartbeat through the gap'
              else null end as reason,
         h.boot as kernel_boot, h.at as heartbeat_at, pg.started as postgres_started_at,
         (select max(r.at) from core_meta.reopened r where r.at between s.starts and coalesce(s.ends, $2)) as applied_at
       from stop s left join hb h on true cross join pg
       order by s.starts`,
      [ws, now, before(SILENT_MS), SILENT_MS / 1000, GAP_KEEP_MS / 1000],
    )
      : { items: [], more: false },
    degraded_modules: await list(tx, Degraded, "select h.module, left(h.detail, 300) as detail, h.since from core.module_health h join core.modules m on m.workspace_id = h.workspace_id and m.name = h.module and m.state = 'loaded' and m.enabled where h.workspace_id = $1 order by h.since", [ws]),
    ungranted_connections: await list(
      tx,
      Ungranted,
      `select c.name as connection, c.module, c.status from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module and m.state = 'loaded' and m.enabled
       where c.workspace_id = $1 and c.status <> 'disabled' and c.transport->>'kind' = 'mcp' and not exists (select 1 from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id and a.enabled where g.workspace_id = c.workspace_id and g.connection = c.name)
       order by c.name`,
      [ws],
    ),
    // A short-lived credential nobody holds a tool of (Slack's 12-hour app setup token) is no row: lapsing is expected for it.
    lost_connections: await list(
      tx,
      Lost,
      `select c.name as connection, c.module, c.status, c.last_ok_at as since, left(c.problem, 300) as problem,
         array(select distinct a.key from core.grants g join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
               join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id and a.enabled
               where g.workspace_id = c.workspace_id and g.connection = c.name order by a.key) as agents
       from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module and m.state = 'loaded' and m.enabled
       where c.workspace_id = $1 and c.optional and c.status in ('problem', 'needs_connect') and c.last_ok_at is not null
         and exists (select 1 from core.grants g join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
                     join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id and a.enabled where g.workspace_id = c.workspace_id and g.connection = c.name)
       order by c.last_ok_at, c.name`,
      [ws],
    ),
    ...(await detectorLists(tx, ws, now, o)),
  };
}

/** Who can use connection `connection`, read from the grant table: each agent holding any of its tools, with the tools. */
export async function connectionGrants(tx: Tx, ws: string, connection: string) {
  const c = (await tx.query("select name, module, status from core.connections where workspace_id = $1 and name = $2", [ws, connection])).rows[0];
  if (!c) {
    const names = (await tx.query("select name from core.connections where workspace_id = $1 order by name", [ws])).rows.map((r) => String(r.name));
    return { unknown: names };
  }
  const { rows } = await tx.query(
    `select a.key, a.name, a.enabled, array_agg(g.tool order by g.tool) as tools from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id
     where g.workspace_id = $1 and g.connection = $2 group by a.key, a.name, a.enabled order by a.key`,
    [ws, connection],
  );
  const agents = rows.map((r) => z.object({ key: z.string(), name: z.string(), enabled: z.boolean(), tools: z.array(z.string()) }).parse(r));
  const conn = z.object({ name: z.string(), module: z.string(), status: z.string() }).parse(c);
  return { connection: conn.name, module: conn.module, status: conn.status, agents, ...(agents.length ? {} : { note: "no agent holds any tool of this connection" }) };
}

const Profile = z.object({ id: z.string(), key: z.string(), name: z.string(), enabled: z.boolean(), enabled_by: z.string(), handbook: z.string(), skills: z.array(z.string()), description: z.string() });
const Run = z.object({ number: z.coerce.number(), state: z.string(), why: z.string().nullable(), ended_at: z.date().nullable() });
/** The review read stays inside one tool reply: the handbook comes a page at a time from `from`, and says where the next starts. */
const HANDBOOK_PAGE = 6_000;
/** The agent review read's whole reply, inside the loop's tool reply cap. */
const REVIEW_REPLY_MAX = 14_000;
const page = (s: string, from: number) => {
  // A page ends on a whole character: never between the two halves of a surrogate pair.
  const cut = from + HANDBOOK_PAGE;
  const end = /[\uD800-\uDBFF]/.test(s.charAt(cut - 1)) ? cut - 1 : cut;
  return end < s.length ? `${s.slice(from, end)}\n[cut: ${s.length - end} more characters, pass from=${end}]` : s.slice(from);
};

/** One agent as the settler reviews it: its definition, grants, latest runs and memory; undefined for an unknown key. `from`
 * pages the handbook (its first page by default); the memory comes whole (it is kept under its own limit). */
export async function agentReview(tx: Tx, ws: string, key: string, o: { memory: (agent: string) => Promise<string>; from?: number; now?: Date }) {
  const from = o.from ?? 0;
  const row = (await tx.query(`select a.id, a.key, a.name, a.enabled, ${setBySql("a.workspace_id", "'agent:' || a.id::text || ':enabled'")} as enabled_by, a.handbook, a.skills, a.description from core.agents a where a.workspace_id = $1 and a.key = $2`, [ws, key])).rows[0];
  if (!row) return undefined;
  const a = Profile.parse(row);
  const grants = (await tx.query("select connection || '.' || tool as t from core.grants where workspace_id = $1 and agent_id = $2 order by 1", [ws, a.id])).rows.map((r) => String(r.t));
  const runs = await tx.query(
    `select t.number, x.state, left(x.why, 300) as why, x.ended_at from core.attempts x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
     where x.workspace_id = $1 and x.agent_id = $2 order by x.started_at desc limit 20`,
    [ws, a.id],
  );
  const traces = await runTraces(tx, ws, a.id);
  const spend = await agentSpend(tx, ws, a.key, o.now ?? new Date());
  const apps = (await tx.query("select name, enabled, decl->>'own_repo' as own_repo, decl->>'repo' as repo, decl->'sources' as sources from core.apps where workspace_id = $1 and owner = $2 order by name", [ws, a.key])).rows.map((r) => OwnedApp.parse(r));
  // The whole read stays inside one tool reply: the oldest traces give way first (`traces_more`), then the oldest runs (`runs_more`), after the handbook page and memory.
  const out = {
    key: a.key,
    name: a.name,
    enabled: a.enabled,
    enabled_by: a.enabled_by,
    description: a.description,
    handbook: page(a.handbook, from),
    handbook_chars: a.handbook.length,
    skills: a.skills,
    grants,
    runs: runs.rows.map((r) => Run.parse(r)),
    runs_more: false,
    traces,
    traces_more: false,
    spend,
    apps: apps.slice(0, APPS_SHOWN).map((x) => ({ name: x.name, enabled: x.enabled, ...(x.own_repo ?? x.repo ? { repo: x.own_repo ?? x.repo } : {}), sources: x.sources ?? [] })),
    apps_more: apps.length > APPS_SHOWN,
    memory: await o.memory(a.id),
    tool_signals: await tailSignals(tx, ws, a.id),
  };
  // Older runs give way first, down to 8, then older traces, down to 2: some trace of the newest runs always survives a full handbook page.
  const over = () => JSON.stringify(out).length > REVIEW_REPLY_MAX;
  const cutRun = () => (out.runs.pop(), (out.runs_more = true));
  const cutTrace = () => (out.traces.pop(), (out.traces_more = true));
  // The timing lists are the first detail to go: a trace's failure reasons and last words matter more.
  if (over()) for (const t of out.traces) delete t.slowest_commands;
  while (over() && out.runs.length > KEEP_RUNS) cutRun();
  while (over() && out.traces.length > KEEP_TRACES) cutTrace();
  while (over() && out.runs.length) cutRun();
  while (over() && out.traces.length) cutTrace();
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
const TRACES = 4;
const TRACE_TEXT = 300;
const SlowCommands = z.array(z.object({ cmd: z.string(), at: z.string(), ms: z.number(), exit: z.number().nullable() }));
const SLOWEST = 5;
const TraceRow = z.object({ id: z.string(), number: z.coerce.number(), state: z.string(), why: z.string().nullable(), work_item: z.string(), ended_at: z.date(), usd: z.coerce.number() });

/**
 * The newest ended runs of an agent as the core's own journal holds them: the task, how it ended and the reason, the writes
 * that failed or were refused, the model's last words and the run's cost. All of it is data the agent wrote, clipped.
 */
async function runTraces(tx: Tx, ws: string, agent: string) {
  const { rows } = await tx.query(
    `select x.id, t.number, x.state, x.why, x.work_item, x.ended_at,
       coalesce((select sum(l.usd) from core.ledger l where l.workspace_id = x.workspace_id and l.attempt_id = x.id), 0) as usd
     from core.attempts x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.task_id
     where x.workspace_id = $1 and x.agent_id = $2 and x.ended_at is not null order by x.ended_at desc limit $3`,
    [ws, agent, TRACES],
  );
  const out = [];
  for (const raw of rows) {
    const r = TraceRow.parse(raw);
    const failed = await tx.query("select tool, connection, state from core.writes where workspace_id = $1 and attempt_id = $2 and state in ('failed', 'refused', 'unknown') order by created_at limit 6", [ws, r.id]);
    const said = await tx.query("select output->>'text' as text from core.model_outputs where workspace_id = $1 and work_item = $2 and coalesce(output->>'text', '') <> '' order by at desc, step desc limit 3", [ws, r.work_item]);
    const steps = z.coerce.number().parse((await tx.query("select count(*) as n from core.model_outputs where workspace_id = $1 and work_item = $2", [ws, r.work_item])).rows[0]?.n ?? 0);
    // The commands the run's boxes timed, slowest first: the box and its logs are purged soon after, the result is not.
    const boxes = await tx.query("select result->'commands' as commands from core.sandboxes where workspace_id = $1 and work_item = $2 and launched_by = $3 and result->'commands' is not null", [ws, r.work_item, r.id]);
    const slowest = boxes.rows.flatMap((x) => SlowCommands.catch([]).parse(x.commands)).sort((a, b) => b.ms - a.ms).slice(0, SLOWEST);
    const texts = said.rows.map((x) => z.string().parse(x.text));
    out.push({
      task: r.number,
      state: r.state,
      ended_at: r.ended_at,
      ...(r.state !== "done" && r.why ? { why: clip(r.why, TRACE_TEXT) } : {}),
      failed_writes: failed.rows.map((x) => `${z.string().parse(x.connection)}.${z.string().parse(x.tool)}: ${z.string().parse(x.state)}`),
      last_words: texts.reverse().map((x) => clip(x, TRACE_TEXT)),
      steps,
      ...(slowest.length ? { slowest_commands: slowest.map((c) => `${(c.ms / 1000).toFixed(1)}s exit ${c.exit ?? "none"} at ${c.at}: ${c.cmd}`) } : {}),
      usd: r.usd,
    });
  }
  return out;
}

/** An agent's model spend over the last 7 days, newest day first, from the spend ledger (`fleetCosts`: settled calls). */
async function agentSpend(tx: Tx, ws: string, key: string, now: Date) {
  const days = (await fleetCosts(tx, ws, now, 7)).filter((c) => c.agent === key).map(({ day, calls, usd, tokens_in, tokens_out }) => ({ day, calls, usd, tokens_in, tokens_out }));
  return { days, total_usd: days.reduce((n, d) => n + d.usd, 0) };
}

const Cost = z.object({ day: z.string(), agent: z.string(), calls: z.coerce.number(), usd: z.coerce.number(), tokens_in: z.coerce.number(), tokens_out: z.coerce.number() });
/**
 * Model spend per agent per day (UTC) over the last `days`, from the spend ledger: calls and settled dollars, newest day
 * first. A call the provider priced at nothing adds nothing, so tokens and calls are the volume to rely on.
 */
export async function fleetCosts(tx: Tx, ws: string, now: Date, days: number) {
  const since = new Date(now.getTime() - days * 24 * HOUR).toISOString().slice(0, 10);
  const { rows } = await tx.query(
    `select s.day::text as day, coalesce(a.key, 'kernel') as agent, count(*) as calls, coalesce(sum(s.cost_usd), 0) as usd,
            coalesce(sum((s.tokens->>'input')::numeric), 0) as tokens_in, coalesce(sum((s.tokens->>'output')::numeric), 0) as tokens_out
     from core.spend s left join core.attempts x on x.workspace_id = s.workspace_id and x.id = s.attempt_id left join core.agents a on a.workspace_id = x.workspace_id and a.id = x.agent_id
     where s.workspace_id = $1 and s.day >= $2::date and s.status = 'settled'
     group by s.day, a.key order by s.day desc, usd desc`,
    [ws, since],
  );
  return rows.map((r) => Cost.parse(r));
}

// Each routine with what a change through change_settings / change_authority names: its schedule and each field's revision.
const CatalogRoutine = z.object({ routine: z.string(), title: z.string(), schedule: z.string(), cron: z.string().nullable(), tz: z.string().nullable(), paused: z.boolean(), paused_by: z.string(), revs: z.record(z.string(), z.coerce.number()) });
const CatalogAgent = z.object({ id: z.string(), key: z.string(), name: z.string(), description: z.string(), module: z.string().nullable(), reports_to: z.string().nullable(), enabled: z.boolean(), enabled_by: z.string(), routines: z.array(CatalogRoutine) });
const CatalogModule = z.object({ name: z.string(), tier: z.string(), state: z.string(), enabled: z.boolean(), enabled_by: z.string() });
const CatalogApp = z.object({ name: z.string(), module: z.string(), owner: z.string(), enabled: z.boolean() });
const CatalogConnection = z.object({ name: z.string(), module: z.string(), status: z.string() });
export const CATALOG_SECTIONS = ["agents", "modules", "apps", "connections"] as const;
/** What the fleet can do and who owns what: its agents (with their routines), modules, apps and connections. */
export async function fleetCatalog(tx: Tx, ws: string) {
  const agents = await tx.query(
    `select a.id, a.key, a.name, a.description, a.module, r.key as reports_to, a.enabled, ${setBySql("a.workspace_id", "'agent:' || a.id::text || ':enabled'")} as enabled_by,
            coalesce((select json_agg(json_build_object('routine', s.key, 'title', s.task_template->>'title', 'schedule', s.id, 'cron', s.cron, 'tz', s.tz, 'paused', s.paused, 'paused_by', ${setBySql("s.workspace_id", scheduleSubject("s.id", "'paused'"))},
              'revs', (select coalesce(json_object_agg(f, coalesce((select r.rev from core.subject_revs r where r.workspace_id = s.workspace_id and r.subject_key = ${scheduleSubject("s.id", "f")}), 0)), '{}')
                       from unnest(array['cron', 'tz', 'paused']) f)) order by s.key)
              from core.schedules s where s.workspace_id = a.workspace_id and s.agent_id = a.id and s.key is not null), '[]') as routines
     from core.agents a left join core.agents r on r.workspace_id = a.workspace_id and r.id = a.reports_to where a.workspace_id = $1 order by a.key`,
    [ws],
  );
  const modules = await tx.query(`select m.name, m.tier, m.state, m.enabled, ${setBySql("m.workspace_id", "'module:' || m.name")} as enabled_by from core.modules m where m.workspace_id = $1 order by m.name`, [ws]);
  const apps = await tx.query("select name, module, owner, enabled from core.apps where workspace_id = $1 order by name", [ws]);
  const connections = await tx.query("select name, module, status from core.connections where workspace_id = $1 order by name", [ws]);
  return {
    agents: agents.rows.map((r) => CatalogAgent.parse(r)),
    modules: modules.rows.map((r) => CatalogModule.parse(r)),
    apps: apps.rows.map((r) => CatalogApp.parse(r)),
    connections: connections.rows.map((r) => CatalogConnection.parse(r)),
  };
}
