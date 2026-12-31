import { z } from "zod";
import { cut, LIMIT, list, sourceEmpty, type List, type Tx } from "../store/index.ts";

// The settler's fleet read of the sources (work's `fleetStatus` spreads it): scopes that keep failing or stopped, scopes
// missing records, sources whose tables stay empty, and fleet-wide stops in finished passes. Nothing here acts.

const HOUR = 60 * 60_000;
/** A source scope whose last this many passes failed in a row. */
const SOURCE_FAILS = 3;
/** A source scope whose newest pass failed (a rate limit is not counted in a row) and that has had no good poll this long, or none since its account connected (a history walk counts from when the scope started: its live polls say nothing of the walk). */
const SOURCE_STALL_MS = HOUR;
// A shortfall or a cut is listed while it is this recent.
const INCOMPLETE_MS = 8 * 24 * HOUR;
/** No finished pass from any connected source for this long, with a poll overdue, is a fleet-wide stop: `all-sources-silent`. */
const SILENT_MS = 10 * 60_000;
/** A closed gap stays listed this long so the hourly Steward can read it (the row then leaves the list). */
const GAP_KEEP_MS = 2 * HOUR;
/** A source whose tables hold no rows while a finished pass this recent reported rows: green passes over an empty warehouse. */
const EMPTY_MS = 2 * HOUR;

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

// A scope whose coverage is incomplete: either its passes finish but read fewer records than the source held (its last two finished passes,
// both measured, `fetched < total`), or its history walk is still unfinished, or its next pass is over an hour overdue. The first rows keep
// the measured counts and the newest pass's own words; coverage rows give the scope's state and schedule. `age_ms` is the age of the
// oldest applicable condition. A pass that ends with more to read is not a measured cut here (the scope walks on at once).
const Incomplete = z.object({
  source: z.string(),
  account: z.string().nullable(),
  scope: z.string(),
  state: z.string().nullable(),
  short: z.boolean(),
  total: z.coerce.number().nullable(),
  fetched: z.coerce.number().nullable(),
  last_finished_at: z.date().nullable(),
  latest_at: z.date().nullable(),
  latest_finished: z.boolean().nullable(),
  detail: z.string().nullable(),
  latest_error: z.string().nullable(),
  overdue_since: z.date().nullable(),
  next_at: z.date().nullable(),
  age_ms: z.coerce.number().nullable(),
});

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

// A finished pass with no error: the ingest log's rows that are passes (a gap marker, a running start or a retirement is not).
const pass = (a: string) => `${a}.status is null and ${a}.error is null and ${a}.finished is true`;

// The ingest log exists once any source has loaded.
const hasIngestLog = async (tx: Tx): Promise<boolean> => Boolean((await tx.query("select to_regclass('src_meta.ingest_run') is not null as present")).rows[0]?.present);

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

export async function sourceFleetLists(tx: Tx, ws: string, now: Date) {
  const before = (ms: number) => new Date(now.getTime() - ms);
  return {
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
    // Measured shortfalls read from the ingest log (a gap marker and a pass still running are not passes; a retirement is a cutoff for
    // its scope's history, and a scope whose newest pass is retired is in no list), plus active scopes whose history walk is unfinished or
    // whose next pass is over an hour past greatest(next_at, paused_until). Both are one row per scope, oldest first.
    incomplete_sources: await list(
      tx,
      Incomplete,
      `with cand as (
         -- Read per scope, only for scopes with a short pass in the window: a listed scope's latest pass is short and inside it.
         select distinct source, scope from src_meta.ingest_run
         where workspace_id = $1 and status is null and error is null and finished is true and fetched < total and finished_at > $2
       ),
       short as (
         select c.source, c.scope, r.short, r.total, r.fetched, r.last_finished_at, r.last_finished_at as since
         from cand c
         cross join lateral (select max(i.finished_at) as at from src_meta.ingest_run i where i.workspace_id = $1 and i.source = c.source and i.scope = c.scope and i.status = 'retired') s
         cross join lateral (select i.status from src_meta.ingest_run i where i.workspace_id = $1 and i.source = c.source and i.scope = c.scope
                               and i.status is distinct from 'gap' and i.status is distinct from 'running' order by i.finished_at desc limit 1) w
         -- The scope's last two finished passes: short when both measured less than their total. The first is the latest.
         cross join lateral (select count(*) = 2 and bool_and(q.total is not null and q.fetched is not null and q.fetched < q.total) as short,
                                    (array_agg(q.total order by q.finished_at desc))[1] as total, (array_agg(q.fetched order by q.finished_at desc))[1] as fetched,
                                    max(q.finished_at) as last_finished_at
                             from (select i.total, i.fetched, i.finished_at from src_meta.ingest_run i
                                   where i.workspace_id = $1 and i.source = c.source and i.scope = c.scope and ${pass("i")} and i.finished_at > coalesce(s.at, '-infinity')
                                   order by i.finished_at desc limit 2) q) r
         where w.status is distinct from 'retired' and r.short and r.last_finished_at > $2
       ),
       coverage as (
         select s.source, s.account, s.account || '/' || s.scope as scope, s.state, s.next_at,
                case when s.next_at is not null and greatest(s.next_at, a.paused_until) < $3 then greatest(s.next_at, a.paused_until) end as overdue_since,
                case when s.state = 'history' then least(coalesce((s.resync->>'startedAt')::timestamptz, s.live_since), case when s.next_at is not null then greatest(s.next_at, a.paused_until) end)
                     when s.next_at is not null then greatest(s.next_at, a.paused_until)
                     else null end as since
         from core.source_scopes s
         join core.source_accounts a on a.workspace_id = s.workspace_id and a.source = s.source and a.account = s.account
         where s.workspace_id = $1 and a.live and a.disconnected_at is null and s.state <> 'retired'
           and exists (select 1 from core.source_schemas ss join core.modules m on m.workspace_id = ss.workspace_id and m.name = ss.module and m.state = 'loaded' and m.enabled
                       where ss.workspace_id = s.workspace_id and ss.source = s.source)
           and (s.state = 'history' or (s.next_at is not null and greatest(s.next_at, a.paused_until) < $3))
       ),
       joined as (
         select coalesce(sh.source, cv.source) as source,
                coalesce(cv.account, case when strpos(sh.scope, '/') > 0 then split_part(sh.scope, '/', 1) else null end) as account,
                coalesce(sh.scope, cv.scope) as scope,
                cv.state, coalesce(sh.short, false) as short, sh.total, sh.fetched, sh.last_finished_at,
                cv.overdue_since, cv.next_at, least(sh.since, cv.since) as since
         from short sh full outer join coverage cv on cv.source = sh.source and cv.scope = sh.scope
       )
       select j.source, j.account, j.scope, j.state, j.short, j.total, j.fetched, j.last_finished_at, l.latest_at, l.latest_finished, l.detail, l.latest_error,
              j.overdue_since, j.next_at,
              case when j.since is null then null else greatest(0, floor(extract(epoch from ($4 - j.since)) * 1000))::bigint end as age_ms
       from joined j
       -- The newest pass after the scope's latest retirement, for shortfall and coverage rows alike.
       left join lateral (select i.finished_at as latest_at, i.finished as latest_finished, left(i.detail, 300) as detail, left(i.error, 300) as latest_error
                            from src_meta.ingest_run i
                            cross join lateral (select max(r.finished_at) as at from src_meta.ingest_run r
                                                where r.workspace_id = $1 and r.source = j.source and r.scope = j.scope and r.status = 'retired') s
                            where i.workspace_id = $1 and i.source = j.source and i.scope = j.scope and i.status is null and i.finished_at > coalesce(s.at, '-infinity')
                            order by i.finished_at desc, i.id desc limit 1) l on true
       order by age_ms desc nulls last, j.source, j.scope`,
      [ws, before(INCOMPLETE_MS), before(SOURCE_STALL_MS), now],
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
      `with hb as (select boot, scheduler_at, coalesce(events, '[]'::jsonb) as events from core.kernel_heartbeat where workspace_id = $1),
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
       marks as (select (e->>'at')::timestamptz as at, e->>'kind' as kind, coalesce((e->>'ms')::bigint, 0) as ms,
                        e->>'by' as by, coalesce((e->>'killed')::boolean, false) as killed,
                        coalesce((e->>'prev_at')::timestamptz, (e->>'at')::timestamptz - make_interval(secs => coalesce((e->>'ms')::bigint, 0)::double precision / 1000.0)) as prev_at
                 from hb cross join lateral jsonb_array_elements(hb.events) e),
       stop as (select g.starts, g.ends,
                       (g.ends is not null and h.boot between g.starts and g.ends) or (g.ends is null and h.boot between g.starts and $2 and h.boot >= $2 - interval '10 minutes') as boot_now,
                       (g.ends is not null and pg.started between g.starts and g.ends) or (g.ends is null and pg.started between g.starts and $2 and pg.started >= $2 - interval '10 minutes') as pg_now,
                       exists (select 1 from marks m where m.kind = 'boot' and m.at between g.starts and coalesce(g.ends, $2)
                              and (g.ends is not null or m.at >= $2 - interval '10 minutes')) as booted,
                       -- A kernel stall mark in the gap (the kernel's own or the watchdog's kill) is an incident, never excused as
                       -- a host sleep or a deliberate restart.
                       exists (select 1 from marks m where m.kind = 'stall' and m.at between g.starts and coalesce(g.ends, $2)) as stalled,
                       exists (select 1 from marks m where m.kind = 'stall' and m.killed and m.at between g.starts and coalesce(g.ends, $2)) as stall_kill,
                       -- A sleep mark's ms lies somewhere in [prev_at, at]: a delayed wake beat puts at after the
                       -- sleep. Excuse the gap only when every placement of that span overlaps it.
                       exists (select 1 from marks m where m.kind = 'suspend' and m.at <= $2
                              and m.prev_at + make_interval(secs => m.ms::double precision / 1000.0) >= g.starts
                              and m.at - make_interval(secs => m.ms::double precision / 1000.0) <= coalesce(g.ends, $2)
                              and (g.ends is not null or m.at >= $2 - interval '10 minutes')) as slept,
                       -- The scheduler ticked through the gap, as its own beat shows. (No scheduler beat at all is
                       -- not this: a fresh kernel that has not written one yet only excuses a gap through a boot mark.)
                       g.ends is null and (h.scheduler_at is null or h.scheduler_at < $2 - interval '2 minutes') as stale,
                       g.ends is null and (h.scheduler_at is null or h.scheduler_at < g.starts) as unheard
                from gaps g left join hb h on true cross join pg)
       select s.starts as since, s.ends as until, floor(extract(epoch from coalesce(s.ends, $2) - s.starts) * 1000)::bigint as gap_ms,
         -- Only the host-not-running evidence excuses a gap: a boot or suspend mark in it, or the kernel/postgres starting
         -- inside it. A kernel stall mark, or a live but stale heartbeat, is an incident, not a note.
         (not coalesce(s.stalled, false)) and (coalesce(s.pg_now, false) or coalesce(s.boot_now, false) or coalesce(s.booted, false) or coalesce(s.slept, false)) as expected,
         -- A stall is named first (the watchdog's kill is not a clean restart); host-not-running evidence names what explained
         -- the gap next, and a stale heartbeat is reported when nothing did.
         case when coalesce(s.stalled, false) then 'the kernel event loop stalled' || case when coalesce(s.stall_kill, false) then ': the watchdog killed and restarted it' else ': the kernel recovered and recorded it' end
              when coalesce(s.pg_now, false) then 'postgres started inside the gap'
              when coalesce(s.boot_now, false) or coalesce(s.booted, false) then 'the kernel started inside the gap'
              when coalesce(s.slept, false) then 'the host was suspended: the kernel saw wall time pass that its monotonic clock did not'
              when coalesce(s.stale, false) then 'the kernel heartbeat stopped while the process ran: the scheduler is not ticking'
              when coalesce(s.unheard, false) then 'no kernel heartbeat through the gap'
              else null end as reason,
         h.boot as kernel_boot, h.scheduler_at as heartbeat_at, pg.started as postgres_started_at,
         (select max(r.at) from core_meta.reopened r where r.at between s.starts and coalesce(s.ends, $2)) as applied_at
       from stop s left join hb h on true cross join pg
       order by s.starts`,
      [ws, now, before(SILENT_MS), SILENT_MS / 1000, GAP_KEEP_MS / 1000],
    )
      : { items: [], more: false },
  };
}
