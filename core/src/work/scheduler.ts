import { OnlyIf } from "@aidenhq/core-sdk";
import { z } from "zod";
import { append } from "../events/index.ts";
import { AgentId, AttemptId, Authority, type Provenance, refuse, type Refusal, TaskId, WorkspaceId, type Actor, ARMED, ELIGIBLE_SQL, OPEN_TASK, SLOTS, log } from "../kinds/index.ts";
import type { SkipCode } from "../kinds/telemetry.ts";
import { lowest } from "../policy/index.ts";
import { lockDeclarations, tryLockRoutine, type Store, type Tx } from "../store/index.ts";
import { lastSlot, nextSlot } from "../schedule/index.ts";
import { end, ONE_RUN, parkUnclaimed } from "./attempt.ts";
import { dueClock, dueRows, singleFlight, steps, within, type DueClock, type DueRows, type DueStep } from "../proc/index.ts";
import { retain, type InWs } from "./retention.ts";
import { TICK } from "./subscribe/deliver.ts";
import { closeRetiredRoutineTasks, HANDOFFS, handOverRoutine } from "./subscribe/routines.ts";
import { plan } from "./board.ts";
import { blocksAgentWork } from "./blocking.ts";
import { rebalance } from "./rebalance.ts";
import { applyPending, authorityFor, awaitsModel, childOf, createTask, emit, fireWake, modelWorkedSql, quietChatTask, Report, scopeOfActor, type W, type WorkDeps } from "./tasks.ts";
import { routineModel } from "./routine-model.ts";
import { renderRoutineBody } from "./routine-body.ts";
import { closeOffModuleIncidents, stalledIncidents } from "./incidents.ts";
import { drainUnarmed, sweepUnarmed } from "./unarmed.ts";
import { HEARTBEAT_KEEP_MS, KERNEL_STALL_MS, recordKernelStall, SUSPEND_GRACE_MS } from "./heartbeat.ts";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const STALE_DAYS = 14;
/** How long a routine's pre-check may take before its slot runs without an answer. */
const CHECK_MS = 60_000;
/** A slot filed later than this after its time is late (the pass runs every minute). */
const LATE_MS = 5 * 60_000;
/** How long one scheduler pass step may take before it is abandoned and logged. */
const STEP_MS = 60_000;
/** Server-side bounds for a scheduler transaction, so a query behind a killed run's lock aborts instead of holding the lane. */
const STATEMENT_MS = 55_000;
const LOCK_MS = 15_000;
const Key = z.object({ workspace_id: WorkspaceId, agent_id: AgentId, task_id: TaskId });
const Orphan = Key.extend({ live_run: AttemptId });
const StaleKey = z.object({ workspace_id: WorkspaceId, id: TaskId });
type Rows = Record<string, unknown>[];
const RunRow = z.object({ fence: z.number(), authority: Authority });
// `settings`: each setting the body names (`${settings.<key>}`) with its declared default, so a run reads the saved value.
// `authority`: a task made recurring keeps the authority it was made with; a routine's runs are the owner's.
// `reads`: `tools` and whatever its agent can read when a run is filed; `report`: where its results go (chats.ts).
const Template = z.object({ title: z.string(), body: z.string().default(""), tools: z.array(z.string()).optional(), settings: z.record(z.string(), z.unknown()).optional(), authority: Authority.optional(), concurrency: z.enum(["skip_if_active", "coalesce_if_active", "always_enqueue"]).optional(), catch_up: z.enum(["latest", "each", "none"]).optional(), only_if: OnlyIf.optional(), reads: z.literal(true).optional(), report: Report.optional() });
const Schedule = z.object({ workspace_id: WorkspaceId, id: z.uuid(), agent_id: AgentId, task_template: Template, cron: z.string().nullable(), tz: z.string().nullable(), next_at: z.date(), last_slot: z.date().nullable(), needs: z.array(z.string()), paused: z.boolean(), module: z.string().nullable(), key: z.string().nullable() });
const OneOff = z.object({ id: z.uuid(), agent_id: AgentId, key: z.string(), task_template: Template, tz: z.string().nullable() });

// What the one who pressed Run now may do holds the run too: their authority, and an agent's own tools and request policy.
type Pressed = { authority: Authority; scope: string[] | null; provenance: Provenance };

// One run of a schedule: a task for its agent, carrying the routine's tools (a recipe's `recipe.uses`), so the run is held to them.
// Every run is the schedule's own, whoever asked for it. A slot's task points at its schedule, so the Board shows it as recurring
// and the stale pass leaves it alone; one the owner `pressed` is a one-off with no `schedule_id`, filed once under its key.
async function fileRun(w: W, s: { id: string; agent_id: AgentId; task_template: z.infer<typeof Template>; tz: string | null }, input: { key: string; body: Record<string, unknown> }, o: { markers?: string[]; slot?: Date; pressed?: Pressed } = {}) {
  // Its result lands in its agent's own chat, made here when the owner never wrote in it.
  if (s.task_template.report?.own) await quietChatTask(w, s.agent_id, { kind: "system" });
  const { authority: own = "owner", reads, tools: listed } = s.task_template;
  const scope = o.pressed?.scope ?? null;
  const tools = (scope && listed?.filter((t) => scope.includes(t))) ?? listed ?? scope;
  // Whichever run comes first is the first one a new repeat owes (`runFirst`): a slot due meanwhile, or Run now, never adds a second.
  const first = (await w.tx.query("update core.schedules set owed = array_remove(owed, 'first') where workspace_id = $1 and id = $2 and 'first' = any(owed)", [w.ws, s.id])).rowCount === 1;
  let made = false;
  const id = await createTask(w, {
    route: true,
    inserted: () => (made = true),
    title: s.task_template.title,
    body: await renderRoutineBody(w, s.task_template, w.now(), s.tz, o.slot),
    assignee: { agent: s.agent_id },
    by: { kind: "schedule", schedule: s.id },
    authority: o.pressed ? lowest([own, o.pressed.authority]) : own,
    labels: [ONE_RUN],
    ...(tools ? { tools } : {}),
    input: first ? { ...input, body: { ...input.body, run: "first" } } : input,
    ...(o.markers ? { markers: o.markers } : {}),
    ...(o.pressed ? { effect: { key: input.key, item: input.key }, provenance: o.pressed.provenance } : {}),
  });
  // Every read held by whoever got it (a team's address hands it to a member), so a connection made since the repeat was is read too.
  if (reads && made)
    await w.tx.query(
      `update core.tasks x set tools = array(select unnest(x.tools) union select t.connection || '.' || t.tool from core.grants g join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
          where g.workspace_id = x.workspace_id and g.agent_id = x.assignee_agent_id and t.access = 'read' and t.drift is null and ($3::text[] is null or t.connection || '.' || t.tool = any($3)) order by 1)
        where x.workspace_id = $1 and x.id = $2`,
      [w.ws, id, scope],
    );
  if (!o.pressed) await w.tx.query("update core.tasks set schedule_id = $3 where workspace_id = $1 and id = $2 and schedule_id is null", [w.ws, id, s.id]);
  await routineModel(w, id, s.id);
  return id;
}

// A routine's run (from any of its schedule lines: `<module>.<routine>` and `#2`, `#3`...) is active while its task is open and its agent holds a live attempt or has input it has not yet answered
// (a failed revision is answered). A repeating task's schedule (no module, `recur`) counts only the runs it filed, never its definition task.
// Its event subscription's standing task (`schedule_id` null, linked by `core.subscriptions`) counts too. A task waiting on the owner still counts while its attempt is parked.
async function active(w: W, schedule: string): Promise<boolean> {
  const { rowCount } = await w.tx.query(
    `select 1 from core.schedules me
     where me.workspace_id = $1 and me.id = $2
       and (
         exists (select 1 from core.schedules s
                   join core.tasks t on t.workspace_id = s.workspace_id and t.schedule_id = s.id
                   join core.pending p on p.workspace_id = t.workspace_id and p.task_id = t.id
                 where s.workspace_id = me.workspace_id
                   and (s.module = me.module and split_part(s.key, '#', 1) = split_part(me.key, '#', 1)
                     or s.id = me.id and me.key is null and t.created_by->>'kind' = 'schedule')
                   and ${OPEN_TASK("t")} and ${ARMED("p")})
         or exists (select 1 from core.subscriptions sb
                      join core.tasks t on t.workspace_id = sb.workspace_id and t.id = sb.task_id
                      join core.pending p on p.workspace_id = t.workspace_id and p.task_id = t.id
                    where sb.workspace_id = me.workspace_id and sb.agent_id = me.agent_id and sb.routine = split_part(me.key, '#', 1)
                      and t.schedule_id is null and t.assignee_agent_id = me.agent_id and p.agent_id = me.agent_id
                      and ${OPEN_TASK("t")} and ${ARMED("p")}))
     limit 1`,
    [w.ws, schedule],
  );
  return (rowCount ?? 0) > 0;
}

// An agent has open work while a task of its own (not a routine's run of either kind, not a standing chat) is open or waits on the owner.
async function hasOpenWork(w: W, agent: AgentId): Promise<boolean> {
  const { rowCount } = await w.tx.query(
    `select 1 from core.tasks where workspace_id = $1 and assignee_agent_id = $2 and ${OPEN_TASK()} and schedule_id is null and coalesce(created_by->>'kind', '') <> 'schedule' and chat_agent is null and merged_into is null limit 1`,
    [w.ws, agent],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * The owner's Run now: one run of the schedule, rendered and scoped as the scheduler files it, under the click's own
 * request id (a resent click returns the recorded task). Like a slot, it waits for the connections the schedule needs.
 */
export async function runNow(w: W, schedule: string, b: { request: string; by: Actor }): Promise<TaskId | Refusal | undefined> {
  const key = `run:${schedule}:${b.request}`;
  const { rows } = await w.tx.query(
    `select agent_id, task_template, tz, array(select n from unnest(needs) n where not exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = n and c.status = 'connected')
         and not exists (select 1 from core.effects e where e.workspace_id = s.workspace_id and e.effect_key = $3)) as waits
       from core.schedules s where workspace_id = $1 and id = $2`,
    [w.ws, schedule, key],
  );
  const s = z.object({ agent_id: AgentId, task_template: Template, tz: z.string().nullable(), waits: z.array(z.string()) }).safeParse(rows[0]);
  if (!s.success) return undefined;
  if (s.data.waits.length) return refuse("not_connected", `it needs ${s.data.waits.join(" and ")} connected first`);
  return fileRun(w, { id: schedule, ...s.data }, { key, body: { kind: "run_now", by: b.by } }, { pressed: { authority: await authorityFor(w, b.by), scope: await scopeOfActor(w, b.by), provenance: await childOf(w, b.by) } });
}

// A schedule's one-off runs (a repeat's first, a routine's after its connection first connects, after Get started, the teammate's trial) are owed on
// the schedule row (`owed`) when triggered and filed once the routine is eligible, the same as a slot: not paused, its
// agent enabled, every connection it needs connected. Each files once ever: its receipt is a task this schedule filed
// with the marker `run:<why>:<schedule key>` (the routine's durable key, so a recreated row keeps it). Owed runs file under the declarations lock, the one module publishes take,
// so the two never lock schedule rows in different orders.
const WHYS = ["first", "after_connect", "after_setup", "trial"] as const;
type Why = Exclude<(typeof WHYS)[number], "first">;
const filedSql = (why: Why) =>
  `exists (select 1 from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = s.workspace_id and m.marker = 'run:${why}:' || s.key and t.created_by->>'kind' = 'schedule')`;

const notOwed = (why: Why) => `not ('${why}' = any(s.owed)) and not ${filedSql(why)}`;
// The declarations lock is taken before any schedule row is read or locked, by owing and filing alike.
async function owe(w: W, why: Why, where: string, params: unknown[]) {
  await lockDeclarations(w.tx, w.ws);
  await w.tx.query(`update core.schedules s set owed = array_append(owed, '${why}') where workspace_id = $1 and ${where} and ${notOwed(why)}`, [w.ws, ...params]);
}

// What the core serves itself (its own tools, the web) has no connection row: it is always there.
const AFTER_CONNECT = "(s.after_connect in ('core', 'web') or exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = s.after_connect and c.status = 'connected'))";
// A schedule whose owed runs may be filed now.
const FILES_OWED = `cardinality(s.owed) > 0 and not s.paused
       and exists (select 1 from core.agents a where a.workspace_id = s.workspace_id and a.id = s.agent_id and a.enabled)
       and not exists (select 1 from unnest(s.needs) n where not exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = n and c.status = 'connected'))
       and (not 'first' = any(s.owed) or not exists (select 1 from unnest(s.needs) n where not exists (select 1 from core.grants g where g.workspace_id = s.workspace_id and g.agent_id = s.agent_id and g.connection = n)))`;

async function fileOwed(w: W, made?: string): Promise<number> {
  // One this transaction just made is nobody else's to lock.
  if (!made) await lockDeclarations(w.tx, w.ws);
  if (await awaitsModel(w)) return 0;
  const { rows } = await w.tx.query(
    `select id, agent_id, coalesce(key, id::text) as key, task_template, tz, owed from core.schedules s where workspace_id = $1 and ($2::uuid is null or id = $2) and ${FILES_OWED}
     order by id for update`,
    [w.ws, made ?? null],
  );
  let filed = 0;
  for (const s of rows.map((r) => OneOff.extend({ owed: z.array(z.enum(WHYS)) }).parse(r))) {
    for (const why of s.owed) {
      const marker = `run:${why}:${s.key}`;
      await fileRun(w, s, { key: marker, body: { kind: "schedule", run: why } }, { markers: [marker] });
      filed++;
    }
    await w.tx.query("update core.schedules set owed = '{}' where workspace_id = $1 and id = $2", [w.ws, s.id]);
  }
  return filed;
}

/** A new repeat's first run: now, or once the connections it needs are connected and its agent has their tools. Whether it filed now. */
export async function runFirst(w: W, schedule: string): Promise<boolean> {
  await w.tx.query("update core.schedules set owed = '{first}' where workspace_id = $1 and id = $2", [w.ws, schedule]);
  return (await fileOwed(w, schedule)) > 0;
}

/** Owes each routine's one run for the owner finishing Get started (phase 5's finish calls it); returns how many filed now. */
export async function runAfterSetup(w: W): Promise<number> {
  await owe(w, "after_setup", "after_setup", []);
  return fileOwed(w);
}
/** Owes the trial run of each routine of the module's agents (the teammate and its staff) that declares one (phase 5's teammate setup calls it). */
export async function runTrial(w: W, module: string, agents: AgentId[]): Promise<number> {
  await owe(w, "trial", "trial and module = $2 and agent_id = any($3)", [module, agents]);
  return fileOwed(w);
}

type TrialRun = { key: string; agent: AgentId; task: TaskId; createdAt: Date; state: "running" | "done" | "failed" };
const TrialRow = z.object({ key: z.string(), agent: AgentId, task: TaskId, created_at: z.date(), state: z.string() });
/**
 * The latest run of each trial routine of the module's agents, and when its first run was filed. Only the scheduler's own
 * tasks count (an agent can put any marker on a task). A run is running while its task has no attempt and is still open, done
 * when its last attempt (or its task, with no attempt left) is, and failed otherwise.
 */
export async function trialRuns(tx: Tx, ws: WorkspaceId, module: string, agents: AgentId[]): Promise<{ latest: TrialRun[]; since: Date | null; tasks: TaskId[] }> {
  const { rows } = await tx.query(
    `select r.key, r.agent_id as agent, r.task_id as task, r.created_at,
       case coalesce((select a.state from core.attempts a where a.workspace_id = $1 and a.task_id = r.task_id order by a.started_at desc limit 1),
                     case r.status when 'done' then 'done' when 'cancelled' then 'failed' else 'running' end)
         when 'running' then 'running' when 'done' then 'done' else 'failed' end as state
     from (select regexp_replace(m.marker, '^run:trial:([^:]+).*$', '\\1') as key, t.assignee_agent_id as agent_id, t.id as task_id, t.created_at, t.status
           from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
           where m.workspace_id = $1 and m.marker like 'run:trial:%' and t.created_by->>'kind' = 'schedule' and t.assignee_agent_id = any($3)) r
       join core.schedules s on s.workspace_id = $1 and s.key = r.key and s.module = $2
     order by r.created_at desc`,
    [ws, module, agents],
  );
  const runs = rows.map((r) => TrialRow.parse(r));
  const seen = new Set<string>();
  const latest = runs.filter((r) => !seen.has(r.key) && seen.add(r.key)).map((r) => ({ key: r.key, agent: r.agent, task: r.task, createdAt: r.created_at, state: z.enum(["running", "done", "failed"]).parse(r.state) }));
  return { latest, since: runs.length ? runs[runs.length - 1]!.created_at : null, tasks: runs.map((r) => r.task) };
}

/**
 * Re-runs the trial of each routine of the module's agents whose latest trial run failed (the Retry of a first look that did
 * not finish), when the routine could run now: not paused, its agent on, its connections connected. The run is a new task
 * under its own marker, `run:trial:<routine>:retry:<n>`, so a resent press files it once. Returns how many filed.
 */
export async function retryTrial(w: W, module: string, agents: AgentId[]): Promise<number> {
  await lockDeclarations(w.tx, w.ws);
  const { rows } = await w.tx.query(
    `select id, agent_id, key, task_template, tz from core.schedules s where workspace_id = $1 and trial and module = $2 and agent_id = any($3) and not paused
       and exists (select 1 from core.agents a where a.workspace_id = s.workspace_id and a.id = s.agent_id and a.enabled)
       and not exists (select 1 from unnest(s.needs) n where not exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = n and c.status = 'connected'))
     order by id for update`,
    [w.ws, module, agents],
  );
  const { latest } = await trialRuns(w.tx, w.ws, module, agents);
  let filed = 0;
  for (const s of rows.map((r) => OneOff.parse(r))) {
    if (latest.find((l) => l.key === s.key)?.state !== "failed") continue;
    const n = (await w.tx.query("select count(*)::int as n from core.task_markers where workspace_id = $1 and (marker = $2 or starts_with(marker, $2 || ':retry:'))", [w.ws, `run:trial:${s.key}`])).rows[0]?.n;
    const marker = `run:trial:${s.key}:retry:${z.number().parse(n)}`;
    await fileRun(w, s, { key: marker, body: { kind: "schedule", run: "trial" } }, { markers: [marker] });
    filed++;
  }
  return filed;
}

/** This process's start on the kernel's wall clock: the monotonic clock's uptime backs it out of `now`. */
function kernelStart(now: Date): Date {
  return new Date(now.getTime() - process.uptime() * 1000);
}

/**
 * Writes the kernel's heartbeat row: one per workspace at most a minute apart (`unconditional` writes at kernel start
 * regardless), with `boot` and `uptime_ms` for suspend/restart evidence, `writers_at` for the delivery uptime clock's
 * start, and a day of `events` (suspends and the unobserved gap before a boot) for gaps and waits read late.
 * `scheduler` marks a beat the scheduler itself made: it updates `scheduler_at` (and is never held back by the one-minute
 * spacing), so a heartbeat delivery health writes cannot hide a wedged scheduler from stall detection.
 */
async function writeKernelHeartbeat(store: Store, now: Date, boot: Date, writersAt: Date, o: { unconditional?: boolean; scheduler?: boolean } = {}): Promise<void> {
  const uptime = Math.round(process.uptime() * 1000);
  await store.pool.query(
    `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at, scheduler_at)
     select w.id, $1::timestamptz, $2::timestamptz, $3::bigint, jsonb_build_array(jsonb_build_object('at', $1::timestamptz, 'kind', 'boot')), $4::timestamptz, $5::timestamptz
     from core.workspaces w
     on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, writers_at = excluded.writers_at,
       scheduler_at = coalesce(excluded.scheduler_at, core.kernel_heartbeat.scheduler_at),
       events = (
         with kept as (select e from jsonb_array_elements(core.kernel_heartbeat.events) e where (e->>'at')::timestamptz > excluded.at - make_interval(secs => ${HEARTBEAT_KEEP_MS / 1000})),
              added as (select jsonb_build_object('at', excluded.at, 'kind', 'boot',
                           -- The gap since the previous beat is unobserved: a host sleep across a restart is recorded as
                           -- a boot, not a suspend, so the watchdog must not count it as idle.
                           'ms', greatest(0::bigint, round(extract(epoch from (excluded.at - core.kernel_heartbeat.at)) * 1000)::bigint)) as e
                        -- A restart is the one thing that sends the monotonic clock back down or starts a new writers
                        -- session: process.uptime() is CLOCK_MONOTONIC and does not move while the host sleeps.
                        where excluded.uptime_ms < core.kernel_heartbeat.uptime_ms
                           or excluded.writers_at is distinct from core.kernel_heartbeat.writers_at
                        union all
                        -- A sleep (or a clock the host set back) moves boot forward by the time the monotonic clock did
                        -- not see; wall time outrunning uptime by more than clock jitter is that same fact. ms records
                        -- how long delivery did not run, somewhere in [prev_at, at]: a delayed wake beat puts at after
                        -- the sleep, so readers use the window instead of assuming the sleep ended at at. A restart or
                        -- a new writers session is not a sleep.
                        select jsonb_build_object('at', excluded.at, 'kind', 'suspend',
                          'prev_at', core.kernel_heartbeat.at,
                          'ms', greatest(0::bigint, round(extract(epoch from (excluded.at - core.kernel_heartbeat.at)) * 1000)::bigint - (excluded.uptime_ms - core.kernel_heartbeat.uptime_ms)))
                        where excluded.writers_at is not distinct from core.kernel_heartbeat.writers_at
                          and excluded.uptime_ms >= core.kernel_heartbeat.uptime_ms
                          and (excluded.boot > core.kernel_heartbeat.boot + interval '1 minute'
                               or (excluded.at - core.kernel_heartbeat.at) - make_interval(secs => ((excluded.uptime_ms - core.kernel_heartbeat.uptime_ms) / 1000.0)::double precision) > make_interval(secs => ${SUSPEND_GRACE_MS / 1000})))
         select coalesce(jsonb_agg(e order by e->>'at'), '[]'::jsonb) from (select e from kept union all select e from added) u
       )
     ${o.unconditional || o.scheduler ? "" : "where core.kernel_heartbeat.at < excluded.at - interval '1 minute'"}`,
    [now, boot, uptime, writersAt, o.scheduler ? now : null],
  );
}

// `due` adds another module's timed work to this one loop (the source runner's passes), and `retain` its hourly retention.
export function startScheduler(store: Store, deps: WorkDeps, o: { ticks?: boolean; clock?: DueClock; owner?: Store; reconcile?: () => Promise<void>; due?: DueStep[]; retain?: () => Promise<void>; stallMs?: number; stallBeatMs?: number } = {}) {
  const inWs: InWs = (ws, fn) =>
    store.tx(async (tx) => {
      await tx.query(`set local statement_timeout = '${STATEMENT_MS} ms'`);
      await tx.query(`set local lock_timeout = '${LOCK_MS} ms'`);
      return fn({ ...deps, tx, ws });
    });
  // A module's wait probe can take seconds: the unarmed checks run beside the pass, never overlapping themselves.
  const unarming = singleFlight(async (net: boolean) => {
    await drainUnarmed(store, deps);
    if (net) await sweepUnarmed(store, deps);
  });
  // Reconciliation waits on vendors, so it runs beside the pass: a slow vendor never holds up due work or routines.
  const reconciling = singleFlight(async () => o.reconcile?.());
  const bounded = steps("scheduler");
  // Retention can take a minute, so it runs beside the pass too: timed wakes and due runs never wait for it.
  const retaining = singleFlight(async () => bounded("retention", STEP_MS * 2, () => retention()));
  // The kernel's own liveness, one row per workspace at most a minute apart: `boot` and `uptime_ms` let a fleet read see a
  // suspend (wall time grew while monotonic time did not) or a restart past the gap it is explaining. The two hours of
  // `events` keep that evidence for a gap the Steward reads late, after a later restart moved `boot` on.
  // `opened` is when this process's writers open: the delivery uptime clock starts there, after any hold behind the reopen
  // gate, and `writers_at` records it separately from the `boot` evidence above.
  const opened = deps.now();
  const boot = kernelStart(opened);
  const heartbeat = (now = deps.now()) => writeKernelHeartbeat(store, now, boot, opened);
  const tick = (now = deps.now()) => writeKernelHeartbeat(store, now, boot, opened, { scheduler: true });
  // The event loop's own liveness: a timer that fires this late means the loop was blocked. A stall is recorded for
  // fleet_status even when it recovers before the watchdog's two intervals (it still delayed worker pings and HTTP).
  const STALL_BEAT_MS = o.stallBeatMs ?? 1_000;
  const stallMs = o.stallMs ?? KERNEL_STALL_MS;
  let expectedAt = performance.now() + STALL_BEAT_MS;
  const stallWatch = setInterval(() => {
    const at = performance.now();
    const late = at - expectedAt;
    expectedAt = at + STALL_BEAT_MS;
    if (late < stallMs) return;
    void recordKernelStall(store, { at: new Date(), ms: Math.round(late), by: "kernel" }).catch((err: unknown) => log("error", "scheduler", "recording a kernel stall failed", err));
  }, STALL_BEAT_MS);
  stallWatch.unref?.();
  // Resolves once this process's boot is recorded (unconditionally on the first pass): delivery health's first look waits on
  // it, so a backlog queued while the kernel was down is not read against uptime the kernel never had.
  let booted: (recorded: boolean) => void = () => undefined;
  const ready = new Promise<boolean>((resolve) => (booted = resolve));
  let bootRecorded = false;

  // Input that waits on nothing but its agent's slot: agents already at max_parallel are left out so they never crowd the batch
  // (the spawn rechecks under lock), and so is everything until a model has worked.
  const pendingDue: DueRows = (bind) => `select p.workspace_id, p.agent_id, p.task_id from core.pending p
     where ${ELIGIBLE_SQL("p", bind(deps.now()))}
       and (select g.enabled and ${SLOTS("g")} < g.max_parallel from core.agents g where g.workspace_id = p.workspace_id and g.id = p.agent_id)
       and ${modelWorkedSql(deps, "p.workspace_id")}
     limit 500`;
  const pending = async (rows: Rows) => {
    const now = deps.now();
    for (const r of rows.map((x) => Key.parse(x))) await inWs(r.workspace_id, (w) => applyPending(w, { agent: r.agent_id, task: r.task_id }, { kind: "due", now }));
  };
  const handOffs = async (rows: Rows) => {
    for (const r of rows.map((x) => z.object({ workspace_id: WorkspaceId, id: z.string() }).parse(x))) await inWs(r.workspace_id, (w) => handOverRoutine(w, r.id));
  };
  // A run killed on its last engine try never reaches its handler's catch: settle it as failed (A6, P4) here.
  const orphans = async (rows: Rows) => {
    for (const r of rows.map((x) => Orphan.parse(x))) {
      await inWs(r.workspace_id, async (w) => {
        const run = await w.tx.query("select fence, authority from core.attempts where workspace_id = $1 and id = $2 and state = 'running'", [w.ws, r.live_run]);
        const a = RunRow.safeParse(run.rows[0]);
        if (!a.success) return void (await parkUnclaimed(w, { agent: r.agent_id, task: r.task_id, run: r.live_run, why: "engine retries exhausted" }));
        const ref = { ws: w.ws, agent: r.agent_id, task: r.task_id, attempt: r.live_run, fence: a.data.fence, authority: a.data.authority };
        await end(w, ref, { state: "failed", why: "engine retries exhausted", actor: { kind: "system" }, code: "engine_retries" });
      });
    }
  };

  // `only_if: { tool, nonempty }`: false when the routine's tool pre-check answered that there is nothing to do. A schedule without one,
  // a paused one, a disabled agent, a connection it needs that is not connected, an absent port and every failure of the check say nothing, and the slot files.
  const precheck = async (ws: WorkspaceId, id: string, budgetMs = CHECK_MS): Promise<boolean | undefined> => {
    // Before a model works the slot passes anyway: no vendor is asked.
    if (!deps.due || (await store.tx((tx) => awaitsModel({ ...deps, tx, ws })))) return undefined;
    const { rows } = await store.pool.query(
      `select s.agent_id, s.task_template->'only_if' as only_if from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
       where s.workspace_id = $1 and s.id = $2 and not s.paused and a.enabled
         and not exists (select 1 from unnest(s.needs) n where not exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = n and c.status = 'connected'))`,
      [ws, id],
    );
    const only = OnlyIf.safeParse(rows[0]?.only_if);
    if (!only.success || only.data === "open_work") return undefined;
    // Bounded by what is left of the pass's shared window, so a check that starts late cannot wait the whole window again.
    const bound = Math.max(1, Math.min(CHECK_MS, budgetMs));
    try {
      return await within(deps.due(AgentId.parse(rows[0]?.agent_id), only.data), bound, () => {
        throw new Error(`no answer in ${bound} ms`);
      });
    } catch (err) {
      log("error", "scheduler", `the check of schedule ${id} failed, its slot runs`, err);
      return undefined;
    }
  };

  // Every missed slot fires once: the schedule row is locked, each slot files one task, and the cursor moves with it.
  // A slot passes without a task while the schedule is paused, its agent is disabled, or any connection the routine
  // needs is not connected: catch-up covers downtime, never time the routine was turned off.
  const schedules = async (rows: Rows, signal: AbortSignal) => {
    const now = deps.now();
    // Pre-checks share one window per pass: once it is spent, the remaining slots file without one rather than starve behind
    // slow vendors (a check that cannot answer already says nothing, and its slot files).
    const checkBy = deps.now().getTime() + CHECK_MS;
    for (const r of rows.map((x) => Key.pick({ workspace_id: true }).extend({ id: z.uuid() }).parse(x))) {
      if (signal.aborted) return;
      // A tool pre-check (Drive, a vendor) runs once for the pass, before the row's lock is taken: it can take seconds.
      const left = checkBy - deps.now().getTime();
      const checked = left <= 0 ? undefined : await precheck(r.workspace_id, r.id, left);
      await inWs(r.workspace_id, async (w) => {
        const locked = await w.tx.query("select * from core.schedules where workspace_id = $1 and id = $2 and next_at <= $3 for update skip locked", [w.ws, r.id, now]);
        if (!locked.rowCount) return;
        const s = Schedule.parse(locked.rows[0]);
        const unmet = await w.tx.query("select n from unnest($2::text[]) n where not exists (select 1 from core.connections c where c.workspace_id = $1 and c.name = n and c.status = 'connected') order by n", [w.ws, s.needs]);
        const enabled = await w.tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and enabled", [w.ws, s.agent_id]);
        // Why its slots pass without a task, if they do.
        const noModel = await awaitsModel(w);
        const held = s.paused ? "the routine is paused" : !enabled.rowCount ? "its agent is disabled" : unmet.rowCount ? `needs ${unmet.rows.map((r) => String(r.n)).join(", ")} connected` : noModel ? "no model has worked yet" : undefined;
        const heldCode: SkipCode = s.paused ? "paused" : !enabled.rowCount ? "agent_disabled" : "needs_connection";
        const files = held === undefined;
        let slot = s.last_slot ? nextSlot(s.cron, s.tz, s.last_slot) : s.next_at;
        let last = s.last_slot;
        // `skip_if_active`: while an earlier run of the routine is still going, its slots pass with one event saying why.
        const skipping = files && (s.task_template.concurrency === "skip_if_active" || s.task_template.concurrency === "coalesce_if_active");
        // One claim at a time across the routine's cron lines (sibling rows, other schedulers): the check and the filing are one step.
        // A slot whose routine a delivery is working defers to a later pass, so one blocked routine never holds up the rest.
        if (skipping && !(await tryLockRoutine(w.tx, w.ws, s.module ?? "", s.key ?? s.id))) return;
        let running = skipping && (await active(w, s.id));
        const dropped: Date[] = [];
        const catchUp = s.task_template.catch_up ?? "each";
        while (slot && slot <= now) {
          if (running) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: slot.toISOString(), why: "an earlier run is still active", code: "still_active" satisfies SkipCode } });
          else if (!files) dropped.push(slot);
          // `catch_up`: `latest` files only the newest of the slots due this pass; `none` files a slot only while it is on time; `each` (the default) files every one, each dated its own slot.
          else if (catchUp === "latest" && (nextSlot(s.cron, s.tz, slot) ?? now) <= now) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: slot.toISOString(), why: "a later slot covers it" } });
          else if (catchUp === "none" && now.getTime() - slot.getTime() > LATE_MS) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: slot.toISOString(), why: "it is past its time" } });
          else if (s.task_template.only_if === "open_work" && !(await hasOpenWork(w, s.agent_id))) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: slot.toISOString(), why: "the agent has no open work", code: "no_open_work" satisfies SkipCode } });
          else if (checked === false) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: slot.toISOString(), why: "its check found nothing to do", code: "check_empty" satisfies SkipCode } });
          else {
            await fileRun(w, s, { key: `schedule:${s.id}:${slot.toISOString()}`, body: { kind: "schedule", slot: slot.toISOString(), filed_at: now.toISOString() } }, { slot });
            // A slot filed well after its time (a kernel down or held across it) says how late, for product telemetry.
            const late = now.getTime() - slot.getTime();
            if (late > LATE_MS) await emit(w, "schedule.late", { body: { schedule: s.id, slot: slot.toISOString(), late_s: Math.round(late / 1000) } });
            if (skipping) running = true;
          }
          last = slot;
          slot = nextSlot(s.cron, s.tz, slot);
        }
        // Slots that pass without a task say so once per pass, so a routine that never runs is visible (fleet_status lists it too).
        const [first] = dropped;
        if (first && held) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: first.toISOString(), slots: dropped.length, why: held, code: heldCode } });
        await w.tx.query("update core.schedules set last_slot = $3, next_at = $4 where workspace_id = $1 and id = $2", [w.ws, s.id, last, slot]);
      });
    }
  };
  // A routine's run is owed the first time its after_connect connection is connected; owed runs file once eligible.
  const owedDue: DueRows = () => `select distinct s.workspace_id from core.schedules s where (${FILES_OWED} and ${modelWorkedSql(deps, "s.workspace_id")}) or (${AFTER_CONNECT} and ${notOwed("after_connect")})`;
  const owed = async (rows: Rows) => {
    for (const r of rows.map((x) => z.object({ workspace_id: WorkspaceId }).parse(x))) {
      await inWs(r.workspace_id, async (w) => {
        await owe(w, "after_connect", AFTER_CONNECT, []);
        await fileOwed(w);
      });
    }
  };

  // An owner task left in triage for 14 days with no activity gets one `task.stale` event (the mark on the row is what
  // makes it one, since the log prunes). A day later, still idle, it moves to the top of Later. Activity drops the mark.
  const stale = async () => {
    const now = deps.now();
    const idle = new Date(now.getTime() - STALE_DAYS * DAY);
    // A task agent work waits on is never stale: its age is the agent's wait, not the owner's neglect.
    const triage = `assignee_user_id is not null and ${OPEN_TASK()} and coalesce(bucket, 'triage') = 'triage' and schedule_id is null and merged_into is null and not ${blocksAgentWork("core.tasks")}`;
    await store.pool.query(`update core.tasks set stale_at = null where stale_at is not null and (updated_at > stale_at or ${blocksAgentWork("core.tasks")})`);
    const marks = await store.pool.query(`select workspace_id, id from core.tasks where ${triage} and stale_at is null and updated_at <= $1 limit 500`, [idle]);
    for (const r of marks.rows.map((x) => StaleKey.parse(x))) {
      await inWs(r.workspace_id, async (w) => {
        const hit = await w.tx.query(`update core.tasks set stale_at = $3 where workspace_id = $1 and id = $2 and ${triage} and stale_at is null and updated_at <= $4 returning updated_at`, [w.ws, r.id, now, idle]);
        if (hit.rowCount) await emit(w, "task.stale", { task: r.id, body: { idleDays: STALE_DAYS } });
      });
    }
    const moves = await store.pool.query(`select workspace_id, id from core.tasks where ${triage} and stale_at <= $1 and updated_at <= stale_at limit 500`, [new Date(now.getTime() - DAY)]);
    for (const r of moves.rows.map((x) => StaleKey.parse(x))) {
      await inWs(r.workspace_id, async (w) => {
        const t = await w.tx.query(`select assignee_user_id from core.tasks where workspace_id = $1 and id = $2 and ${triage} and stale_at <= $3 and updated_at <= stale_at for no key update`, [w.ws, r.id, new Date(now.getTime() - DAY)]);
        const owner = t.rows[0]?.assignee_user_id;
        if (!owner) return;
        const top = await w.tx.query("select coalesce(min(bucket_rank), 1) - 1 as rank from core.tasks where workspace_id = $1 and assignee_user_id = $2 and bucket = 'backlog'", [w.ws, owner]);
        const moved = await plan(w, r.id, { bucket: "backlog", rank: z.number().parse(top.rows[0]?.rank) }, { kind: "system" });
        if ("undo" in moved) await w.tx.query("update core.tasks set stale_at = null where workspace_id = $1 and id = $2", [w.ws, r.id]);
      });
    }
  };

  const retention = () => retain(store, deps, inWs, o);

  // A loaded module's due ticks: one `<module>.tick` per tick, at its latest due slot (a tick says "now", so missed slots
  // are not caught up), keyed by tick and slot so a pass that runs twice posts it once.
  const ticksDue: DueRows = (bind) =>
    `select t.workspace_id, t.module, t.name from core.module_ticks t join core.modules m on m.workspace_id = t.workspace_id and m.name = t.module and m.state = 'loaded' where t.next_at <= ${bind(deps.now())} limit 500`;
  const ticks = async (rows: Rows) => {
    const now = deps.now();
    const Due = z.object({ workspace_id: WorkspaceId, module: z.string(), name: z.string() });
    for (const r of rows.map((x) => Due.parse(x))) {
      await inWs(r.workspace_id, async (w) => {
        const locked = await w.tx.query("select cron, tz, next_at from core.module_ticks where workspace_id = $1 and module = $2 and name = $3 and next_at <= $4 for update skip locked", [w.ws, r.module, r.name, now]);
        const t = z.object({ cron: z.string(), tz: z.string(), next_at: z.date() }).safeParse(locked.rows[0]);
        if (!t.success) return;
        // The latest due slot, never before the stored cursor.
        const latest = lastSlot(t.data.cron, t.data.tz, now);
        const slot = latest && latest > t.data.next_at ? latest : t.data.next_at;
        await append(w.tx, w.ws, { source: r.module, sourceId: `${TICK}${r.name}:${slot.toISOString()}`, kind: `${r.module}.tick`, actor: { kind: "system" }, body: { name: r.name, slot: slot.toISOString() } });
        await w.tx.query("update core.module_ticks set next_at = $4 where workspace_id = $1 and module = $2 and name = $3", [w.ws, r.module, r.name, nextSlot(t.data.cron, t.data.tz, slot)]);
      });
    }
  };

  const wakes = async (rows: Rows) => {
    const now = deps.now();
    for (const r of rows.map((x) => z.object({ workspace_id: WorkspaceId, key: z.string() }).parse(x))) await inWs(r.workspace_id, (w) => fireWake(w, r.key, now));
  };

  const background = (what: string, work: Promise<unknown>) => void work.catch((err: unknown) => log("error", "scheduler", `${what} failed`, err));
  // The memory clocks (`everyMs`) keep the wall clock: a test world moves `deps.now` freely, and the hourly sweeps must not follow it mid-test.
  const work: DueStep[] = [
    // The first write records this boot regardless of the minutely spacing; the next pass retries it until it lands.
    {
      name: "boot",
      when: () => !bootRecorded,
      everyMs: 0,
      run: async () => {
        await writeKernelHeartbeat(store, deps.now(), boot, opened, { unconditional: true, scheduler: true });
        bootRecorded = true;
        booted(true);
      },
    },
    // The heartbeat runs first so a wake from a host sleep records its suspend evidence before the rest of the pass.
    { name: "beat", everyMs: MINUTE, run: () => tick() },
    // Timed wakes due now become input on their tasks, before the due step starts runs.
    { name: "wakes", due: (bind) => `select workspace_id, key from core.wakes where due_at <= ${bind(deps.now())} order by due_at limit 500`, run: wakes },
    { name: "due", due: pendingDue, run: pending },
    // A never-started task on a busy team member goes to a free one.
    rebalance(store, deps),
    // A routine that moved to another agent hands its former standing task over.
    { name: "handoffs", due: () => HANDOFFS, run: handOffs },
    // A subquery, not a join: a join may read every run ever kept to find the few live ones.
    { name: "orphans", due: () => "select p.workspace_id, p.agent_id, p.task_id, p.live_run from core.pending p where p.live_run is not null and (select t.outcome from core.engine_runs t where t.run = p.live_run) = 'failed' limit 500", run: orphans },
    { name: "unarmed sweep", when: () => !unarming.busy, everyMs: HOUR, run: async () => background("the unarmed checks", unarming.run(true)) },
    { name: "unarmed", when: () => !unarming.busy, due: () => "select 1 from core.unarmed_checks limit 1", run: async () => background("the unarmed checks", unarming.run(false)) },
    { name: "ticks", when: () => o.ticks !== false, due: ticksDue, run: ticks },
    { name: "stale", everyMs: HOUR, run: () => stale() },
    { name: "retired routines", everyMs: MINUTE, run: () => closeRetiredRoutineTasks(store, deps) },
    // First, so nothing nags about what a switched-off module left open.
    { name: "off modules' incidents", everyMs: MINUTE, run: () => closeOffModuleIncidents(store, deps) },
    { name: "stalled incidents", everyMs: MINUTE, run: () => stalledIncidents(store, deps) },
    ...(o.due ?? []),
    { name: "reconcile", when: () => !!o.reconcile && !reconciling.busy, everyMs: MINUTE, run: async () => background("reconcile", reconciling.run()) },
    { name: "retention", when: () => !retaining.busy, everyMs: HOUR, run: async () => background("retention", retaining.run()) },
  ];
  const clock = o.clock ?? dueClock(store.pool);
  const loop = clock.lane("scheduler", work, { budgetMs: STEP_MS });
  // Routines file on their own single-flight lane: a step ahead of them that stalls (a lock a killed run left, a slow vendor)
  // can never hold a due slot, while `for update skip locked` and the slot's input key still make two schedulers file once.
  const routines = clock.lane(
    "scheduler.schedules",
    [
      { name: "schedules", due: (bind) => `select workspace_id, id from core.schedules where next_at <= ${bind(deps.now())} order by next_at, id`, run: schedules },
      { name: "owed", due: owedDue, run: owed },
    ],
    { budgetMs: STEP_MS + CHECK_MS, log: "scheduler" },
  );
  return {
    pass: async () => {
      await Promise.all([loop.run(), routines.run()]);
      await reconciling.idle();
      await retaining.idle();
    },
    ticks: async () => ticks(await dueRows(store.pool, ticksDue)),
    retention,
    stale,
    heartbeat,
    booted: ready,
    async close() {
      clearInterval(stallWatch);
      await Promise.all([loop.close(), routines.close()]);
      if (!bootRecorded) booted(false);
      await reconciling.idle();
      await retaining.idle();
      await unarming.idle();
    },
  };
}
