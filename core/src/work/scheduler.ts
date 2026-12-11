import { OnlyIf } from "@aidenhq/core-sdk";
import { z } from "zod";
import { engineUpkeep } from "../engine/index.ts";
import { append, LOG_DAYS, prune, pruneKeys } from "../events/index.ts";
import { AgentId, AttemptId, Authority, TaskId, WorkspaceId, type Actor } from "../kinds/index.ts";
import { lowest } from "../policy/index.ts";
import { workspaces, type Store, type Tx } from "../store/index.ts";
import { lastSlot, nextSlot } from "../schedule/index.ts";
import { end, parkUnclaimed } from "./attempt.ts";
import { serialPass } from "./loop.ts";
import { TICK } from "./subscribe/deliver.ts";
import { closeRetiredRoutineTasks, handOverRoutine } from "./subscribe/routines.ts";
import { plan } from "./board.ts";
import { blocksAgentWork } from "./blocking.ts";
import { rebalance } from "./rebalance.ts";
import { applyPending, authorityFor, createTask, emit, fireWake, type W, type WorkDeps } from "./tasks.ts";
import { routineModel } from "./routine-model.ts";
import { drainUnarmed, sweepUnarmed } from "./unarmed.ts";

const DAY = 86_400_000;
const STALE_DAYS = 14;
/** How long a routine's pre-check may take before its slot runs without an answer. */
const CHECK_MS = 60_000;
/** How long one scheduler pass step may take before it is abandoned and logged. */
const STEP_MS = 60_000;
/** Server-side bounds for a scheduler transaction, so a query behind a killed run's lock aborts instead of holding the lane. */
const STATEMENT_MS = 55_000;
const LOCK_MS = 15_000;
/** How long spend rows (and the other run records) are kept: the Board's cost windows reach no further. */
export const RECORD_DAYS = 62;
/** A finished work item's model outputs (transcripts) are kept this long: the run-history rule, shorter than the record's own window. */
const OUTPUT_DAYS = 30;
const OUTPUT_BATCH = 5000;
const OUTPUT_BATCHES = 50;
const Key = z.object({ workspace_id: WorkspaceId, agent_id: AgentId, task_id: TaskId });
const Orphan = Key.extend({ live_run: AttemptId });
const StaleKey = z.object({ workspace_id: WorkspaceId, id: TaskId });
const RunRow = z.object({ fence: z.number(), authority: Authority });
// `settings`: each setting the body names (`${settings.<key>}`) with its declared default, so a run reads the saved value.
// `authority`: a task made recurring keeps the authority it was made with; a routine's runs are the owner's.
const Template = z.object({ title: z.string(), body: z.string().default(""), tools: z.array(z.string()).optional(), settings: z.record(z.string(), z.unknown()).optional(), authority: Authority.optional(), concurrency: z.enum(["skip_if_active", "coalesce_if_active", "always_enqueue"]).optional(), only_if: OnlyIf.optional() });
const Schedule = z.object({ workspace_id: WorkspaceId, id: z.uuid(), agent_id: AgentId, task_template: Template, cron: z.string().nullable(), tz: z.string().nullable(), next_at: z.date(), last_slot: z.date().nullable(), needs: z.array(z.string()), paused: z.boolean(), module: z.string().nullable(), key: z.string().nullable() });
const OneOff = z.object({ id: z.uuid(), agent_id: AgentId, key: z.string(), task_template: Template, tz: z.string().nullable() });

// A setting's value as a run's text: a list as its entries joined, a string as is, anything else as JSON.
const asText = (v: unknown): string => (Array.isArray(v) ? v.map(asText).join(", ") : typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

// The body a run reads: `{{date}}` and `{{timestamp}}` at the run's time in the schedule's zone, each `${settings.<key>}` as
// saved now (else its declared default), in one pass, so no value's text is read as a placeholder.
async function render(w: W, t: z.infer<typeof Template>, at: Date, tz: string | null): Promise<string> {
  const keys = Object.keys(t.settings ?? {});
  const saved = keys.length ? new Map((await w.tx.query("select key, value from core.settings where workspace_id = $1 and key = any($2)", [w.ws, keys])).rows.map((r) => [String(r.key), r.value])) : new Map<string, unknown>();
  // A routine with no schedule line (its one-off runs) has no zone of its own: the install's time zone.
  const zone = tz ?? z.string().catch("UTC").parse((await w.tx.query("select value from core.settings where workspace_id = $1 and key = 'timezone'", [w.ws])).rows[0]?.value);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  return t.body.replace(/\{\{(date|timestamp)\}\}|\$\{settings\.([A-Za-z0-9_.-]+)\}/g, (whole, word: string | undefined, key: string | undefined) => {
    if (word === "date") return date;
    if (word === "timestamp") return at.toISOString();
    if (key !== undefined && t.settings && Object.hasOwn(t.settings, key)) return asText(saved.has(key) ? saved.get(key) : t.settings[key]);
    return whole;
  });
}

// One run of a schedule: a task for its agent, carrying the routine's tools (a recipe's `uses`), so the run is held to them.
// A routine's task points at its schedule, so the Board shows it as recurring and the stale pass leaves it alone.
async function fileRun(w: W, s: { id: string; agent_id: AgentId; task_template: z.infer<typeof Template>; tz: string | null }, input: { key: string; body: unknown }, markers?: string[]) {
  const id = await createTask(w, {
    route: true,
    title: s.task_template.title,
    body: await render(w, s.task_template, w.now(), s.tz),
    assignee: { agent: s.agent_id },
    by: { kind: "schedule", schedule: s.id },
    authority: s.task_template.authority ?? "owner",
    ...(s.task_template.tools ? { tools: s.task_template.tools } : {}),
    input,
    ...(markers ? { markers } : {}),
  });
  await w.tx.query("update core.tasks set schedule_id = $3 where workspace_id = $1 and id = $2 and schedule_id is null", [w.ws, id, s.id]);
  await routineModel(w, id, s.id);
  return id;
}

// A routine's run (from any of its schedule lines: `<module>.<routine>` and `#2`, `#3`...) is active while its task is open and its agent holds a live attempt or has input it has not yet answered
// (a failed revision is answered). A task waiting on the owner still counts while its attempt is parked.
async function active(w: W, schedule: string): Promise<boolean> {
  const { rowCount } = await w.tx.query(
    `select 1 from core.schedules s join core.schedules me on me.workspace_id = s.workspace_id and me.module = s.module and split_part(me.key, '#', 1) = split_part(s.key, '#', 1)
       join core.tasks t on t.workspace_id = s.workspace_id and t.schedule_id = s.id join core.pending p on p.workspace_id = t.workspace_id and p.task_id = t.id
     where me.workspace_id = $1 and me.id = $2 and t.status in ('open', 'waiting_owner')
       and (p.live_run is not null or (p.revision > p.acked and (p.failed_rev is null or p.revision > p.failed_rev))) limit 1`,
    [w.ws, schedule],
  );
  return (rowCount ?? 0) > 0;
}

// An agent has open work while a task of its own (not a routine's run of either kind, not a standing chat) is open or waits on the owner.
async function hasOpenWork(w: W, agent: AgentId): Promise<boolean> {
  const { rowCount } = await w.tx.query(
    "select 1 from core.tasks where workspace_id = $1 and assignee_agent_id = $2 and status in ('open', 'waiting_owner') and schedule_id is null and coalesce(created_by->>'kind', '') <> 'schedule' and chat_agent is null and merged_into is null limit 1",
    [w.ws, agent],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * The owner's Run now: one run of the schedule, rendered and scoped as the scheduler files it, under the click's own
 * request id (a resent click returns the recorded task). It sets no `schedule_id`: the run is a one-off, not the routine.
 */
export async function runNow(w: W, schedule: string, b: { request: string; by: Actor }): Promise<TaskId | undefined> {
  const { rows } = await w.tx.query("select agent_id, task_template, tz from core.schedules where workspace_id = $1 and id = $2", [w.ws, schedule]);
  const s = z.object({ agent_id: AgentId, task_template: Template, tz: z.string().nullable() }).safeParse(rows[0]);
  if (!s.success) return undefined;
  const t = s.data.task_template;
  const key = `run:${schedule}:${b.request}`;
  const id = await createTask(w, {
    route: true,
    title: t.title,
    body: await render(w, t, w.now(), s.data.tz),
    ...(t.tools ? { tools: t.tools } : {}),
    assignee: { agent: s.data.agent_id },
    by: b.by,
    authority: lowest([t.authority ?? "owner", await authorityFor(w, b.by)]),
    effect: { key, item: key },
    input: { key, body: { kind: "run_now" } },
  });
  await routineModel(w, id, schedule);
  return id;
}

// A routine's one-off runs (after its connection first connects, after Get started, the teammate's trial) are owed on
// the schedule row (`owed`) when triggered and filed once the routine is eligible, the same as a slot: not paused, its
// agent enabled, every connection it needs connected. Each files once ever: its receipt is a task this schedule filed
// with the marker `run:<why>:<schedule key>` (the routine's durable key, so a recreated row keeps it). Owed runs file under the declarations lock, the one module publishes take,
// so the two never lock schedule rows in different orders.
type Why = "after_connect" | "after_setup" | "trial";
const filedSql = (why: Why) =>
  `exists (select 1 from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = s.workspace_id and m.marker = 'run:${why}:' || s.key and t.created_by->>'kind' = 'schedule')`;

// Taken before any schedule row is read or locked, by owing and filing alike.
const lockDeclarations = (w: W) => w.tx.query("select pg_advisory_xact_lock(hashtext('core.declarations:' || $1))", [w.ws]);

async function owe(w: W, why: Why, where: string, params: unknown[]) {
  await lockDeclarations(w);
  await w.tx.query(`update core.schedules s set owed = array_append(owed, '${why}') where workspace_id = $1 and ${where} and not ('${why}' = any(owed)) and not ${filedSql(why)}`, [w.ws, ...params]);
}

async function fileOwed(w: W): Promise<number> {
  await lockDeclarations(w);
  const { rows } = await w.tx.query(
    `select id, agent_id, key, task_template, tz, owed from core.schedules s where workspace_id = $1 and cardinality(owed) > 0 and not paused
       and exists (select 1 from core.agents a where a.workspace_id = s.workspace_id and a.id = s.agent_id and a.enabled)
       and not exists (select 1 from unnest(s.needs) n where not exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = n and c.status = 'connected'))
     order by id for update`,
    [w.ws],
  );
  let filed = 0;
  for (const s of rows.map((r) => OneOff.extend({ owed: z.array(z.enum(["after_connect", "after_setup", "trial"])) }).parse(r))) {
    for (const why of s.owed) {
      const marker = `run:${why}:${s.key}`;
      await fileRun(w, s, { key: marker, body: { kind: "schedule", run: why } }, [marker]);
      filed++;
    }
    await w.tx.query("update core.schedules set owed = '{}' where workspace_id = $1 and id = $2", [w.ws, s.id]);
  }
  return filed;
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

export type TrialRun = { key: string; agent: AgentId; task: TaskId; createdAt: Date; state: "running" | "done" | "failed" };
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
  await lockDeclarations(w);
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
    await fileRun(w, s, { key: marker, body: { kind: "schedule", run: "trial" } }, [marker]);
    filed++;
  }
  return filed;
}

// `due` adds another module's due pass to this one loop (the source runner's spawns), and `retain` its hourly retention.
export function startScheduler(store: Store, deps: WorkDeps, o: { ticks?: boolean; backstopMs?: number; owner?: Store; reconcile?: () => Promise<void>; due?: () => Promise<void>; retain?: () => Promise<void> } = {}) {
  const inWs = <T>(ws: WorkspaceId, fn: (w: W) => Promise<T>) =>
    store.tx(async (tx) => {
      await tx.query(`set local statement_timeout = '${STATEMENT_MS} ms'`);
      await tx.query(`set local lock_timeout = '${LOCK_MS} ms'`);
      return fn({ ...deps, tx, ws });
    });
  // A step whose work outlived its deadline stays here until it settles: the next pass skips that name rather than stacking
  // another copy of the same abandoned database work and draining the pool.
  const inflight = new Map<string, Promise<unknown>>();
  // One step under its own deadline. Abandoned or failed work is logged with the step's duration and the pass goes on: the
  // schedule lane must never wait for an earlier step, and a stall must name itself.
  const step = async <T>(name: string, budgetMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
    if (inflight.has(name)) {
      console.warn(JSON.stringify({ msg: "scheduler step", step: name, ms: 0, outcome: "skipped", why: "an earlier run is still in flight" }));
      return undefined;
    }
    const began = performance.now();
    const ctl = new AbortController();
    const over = Promise.withResolvers<true>();
    const timer = setTimeout(() => {
      over.resolve(true);
      ctl.abort(new Error(`${name} ran past its ${budgetMs} ms bound`));
    }, Math.max(1, budgetMs));
    timer.unref?.();
    try {
      const work = run(ctl.signal);
      work.catch(() => undefined);
      inflight.set(name, work);
      const settle = () => {
        if (inflight.get(name) === work) inflight.delete(name);
      };
      work.then(settle, settle);
      const first = await Promise.race([
        work.then((value) => ({ done: true as const, value })),
        over.promise.then(() => ({ done: false as const })),
      ]);
      const ms = Math.round(performance.now() - began);
      if (!first.done) {
        console.warn(JSON.stringify({ msg: "scheduler step", step: name, ms, outcome: "overran", budget_ms: budgetMs }));
        return undefined;
      }
      console.info(JSON.stringify({ msg: "scheduler step", step: name, ms, outcome: "ok" }));
      return first.value;
    } catch (err) {
      const ms = Math.round(performance.now() - began);
      console.warn(JSON.stringify({ msg: "scheduler step", step: name, ms, outcome: "failed", error: err instanceof Error ? err.message : String(err) }));
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  let lastRetention = 0;
  let lastReconcile = 0;
  let lastStale = 0;
  let lastRetired = 0;
  let lastNet = 0;
  let lastBeat = 0;
  let reconciling: Promise<void> | undefined;
  let unarming: Promise<void> | undefined;
  // The kernel's own liveness, one row per workspace at most a minute apart: `boot` and `uptime_ms` let a fleet read see a
  // suspend (wall time grew while monotonic time did not) or a restart past the gap it is explaining. The two hours of
  // `events` keep that evidence for a gap the Steward reads late, after a later restart moved `boot` on.
  const boot = new Date(deps.now().getTime() - process.uptime() * 1000);
  const beat = async () => {
    const now = deps.now();
    if (now.getTime() - lastBeat < 60_000) return;
    lastBeat = now.getTime();
    const uptime = Math.round(process.uptime() * 1000);
    await store.pool.query(
      `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events)
       select w.id, $1::timestamptz, $2::timestamptz, $3::bigint, jsonb_build_array(jsonb_build_object('at', $1::timestamptz, 'kind', 'boot'))
       from core.workspaces w
       on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms,
         events = (
           with kept as (select e from jsonb_array_elements(core.kernel_heartbeat.events) e where (e->>'at')::timestamptz > excluded.at - interval '2 hours'),
                added as (select jsonb_build_object('at', excluded.at, 'kind', 'boot') as e
                          -- A restart is the one thing that sends the monotonic clock back down: process.uptime() is
                          -- CLOCK_MONOTONIC and does not move while the host sleeps, so a sleep never drops it.
                          where excluded.uptime_ms < core.kernel_heartbeat.uptime_ms
                          union all
                          -- A sleep (or a clock the host set back) moves boot forward by the time the monotonic clock did
                          -- not see; wall time outrunning uptime by more than clock jitter is that same fact.
                          select jsonb_build_object('at', excluded.at, 'kind', 'suspend')
                          where excluded.boot > core.kernel_heartbeat.boot + interval '1 minute'
                             or (excluded.at - core.kernel_heartbeat.at) - make_interval(secs => ((excluded.uptime_ms - core.kernel_heartbeat.uptime_ms) / 1000.0)::double precision) > interval '2 minutes')
           select coalesce(jsonb_agg(e order by e->>'at'), '[]'::jsonb) from (select e from kept union all select e from added) u
         )
       where core.kernel_heartbeat.at < excluded.at - interval '1 minute'`,
      [now, boot, uptime],
    );
  };

  const due = async () => {
    const now = deps.now();
    const { rows } = await store.pool.query(
      `select workspace_id, agent_id, task_id from core.pending
       where live_run is null and revision > acked and due_at <= $1 and (failed_rev is null or revision > failed_rev)
         -- Agents already at max_parallel are skipped here so they never crowd the batch; the spawn rechecks under lock.
         and (select enabled from core.agents g where g.workspace_id = core.pending.workspace_id and g.id = core.pending.agent_id)
         and (select count(*) from core.pending q join core.engine_runs r on r.run = q.live_run
              where q.workspace_id = core.pending.workspace_id and q.agent_id = core.pending.agent_id and r.holds_slot)
             < (select max_parallel from core.agents g where g.workspace_id = core.pending.workspace_id and g.id = core.pending.agent_id)
       limit 500`,
      [now],
    );
    for (const r of rows.map((x) => Key.parse(x))) await inWs(r.workspace_id, (w) => applyPending(w, { agent: r.agent_id, task: r.task_id }, { kind: "due", now }));
    // A never-started task on a busy team member goes to a free one.
    await rebalance(store, deps);
    // A routine that moved to another agent hands its former standing task over.
    const moved = await store.pool.query("select workspace_id, id from core.subscriptions where handoff_from is not null limit 500");
    for (const r of moved.rows.map((x) => z.object({ workspace_id: WorkspaceId, id: z.string() }).parse(x))) await inWs(r.workspace_id, (w) => handOverRoutine(w, r.id));
    // A run killed on its last engine try never reaches its handler's catch: settle it as failed (A6, P4) here.
    const orphans = await store.pool.query(
      `select p.workspace_id, p.agent_id, p.task_id, p.live_run from core.pending p
       join core.engine_runs t on t.run = p.live_run where t.outcome = 'failed' limit 500`,
    );
    for (const r of orphans.rows.map((x) => Orphan.parse(x))) {
      await inWs(r.workspace_id, async (w) => {
        const run = await w.tx.query("select fence, authority from core.attempts where workspace_id = $1 and id = $2 and state = 'running'", [w.ws, r.live_run]);
        const a = RunRow.safeParse(run.rows[0]);
        if (!a.success) return void (await parkUnclaimed(w, { agent: r.agent_id, task: r.task_id, run: r.live_run, why: "engine retries exhausted" }));
        const ref = { ws: w.ws, agent: r.agent_id, task: r.task_id, attempt: r.live_run, fence: a.data.fence, authority: a.data.authority };
        await end(w, ref, { state: "failed", why: "engine retries exhausted", actor: { kind: "system" } });
      });
    }
  };

  // `only_if: { tool, nonempty }`: false when the routine's tool pre-check answered that there is nothing to do. A schedule without one,
  // a paused one, a disabled agent, a connection it needs that is not connected, an absent port and every failure of the check say nothing, and the slot files.
  const precheck = async (ws: WorkspaceId, id: string, budgetMs = CHECK_MS): Promise<boolean | undefined> => {
    if (!deps.due) return undefined;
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
    const timer = Promise.withResolvers<undefined>();
    const late = setTimeout(() => timer.reject(new Error(`no answer in ${bound} ms`)), bound);
    try {
      return await Promise.race([deps.due(AgentId.parse(rows[0]?.agent_id), only.data), timer.promise]);
    } catch (err) {
      console.error(`scheduler: the check of schedule ${id} failed, its slot runs`, err);
      return undefined;
    } finally {
      clearTimeout(late);
    }
  };

  // Every missed slot fires once: the schedule row is locked, each slot files one task, and the cursor moves with it.
  // A slot passes without a task while the schedule is paused, its agent is disabled, or any connection the routine
  // needs is not connected: catch-up covers downtime, never time the routine was turned off.
  const schedules = async (signal?: AbortSignal) => {
    const now = deps.now();
    const { rows } = await store.pool.query("select workspace_id, id from core.schedules where next_at <= $1 order by next_at, id", [now]);
    // Pre-checks share one window per pass: once it is spent, the remaining slots file without one rather than starve behind
    // slow vendors (a check that cannot answer already says nothing, and its slot files).
    const checkBy = deps.now().getTime() + CHECK_MS;
    for (const r of rows.map((x) => Key.pick({ workspace_id: true }).extend({ id: z.uuid() }).parse(x))) {
      if (signal?.aborted) return;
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
        const held = s.paused ? "the routine is paused" : !enabled.rowCount ? "its agent is disabled" : unmet.rowCount ? `needs ${unmet.rows.map((r) => String(r.n)).join(", ")} connected` : undefined;
        const files = held === undefined;
        let slot = s.last_slot ? nextSlot(s.cron, s.tz, s.last_slot) : s.next_at;
        let last = s.last_slot;
        // `skip_if_active`: while an earlier run of the routine is still going, its slots pass with one event saying why.
        const skipping = files && (s.task_template.concurrency === "skip_if_active" || s.task_template.concurrency === "coalesce_if_active");
        // One claim at a time across the routine's cron lines (sibling rows, other schedulers): the check and the filing are one step.
        if (skipping) await w.tx.query("select pg_advisory_xact_lock(hashtext('core.routine:' || $1 || ':' || $2 || ':' || split_part($3, '#', 1)))", [w.ws, s.module ?? "", s.key ?? ""]);
        let running = skipping && (await active(w, s.id));
        const dropped: Date[] = [];
        while (slot && slot <= now) {
          if (running) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: slot.toISOString(), why: "an earlier run is still active" } });
          else if (!files) dropped.push(slot);
          else if (s.task_template.only_if === "open_work" && !(await hasOpenWork(w, s.agent_id))) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: slot.toISOString(), why: "the agent has no open work" } });
          else if (checked === false) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: slot.toISOString(), why: "its check found nothing to do" } });
          else {
            await fileRun(w, s, { key: `schedule:${s.id}:${slot.toISOString()}`, body: { kind: "schedule", slot: slot.toISOString() } });
            if (skipping) running = true;
          }
          last = slot;
          slot = nextSlot(s.cron, s.tz, slot);
        }
        // Slots that pass without a task say so once per pass, so a routine that never runs is visible (fleet_status lists it too).
        const [first] = dropped;
        if (first && held) await emit(w, "schedule.skipped", { body: { schedule: s.id, slot: first.toISOString(), slots: dropped.length, why: held } });
        await w.tx.query("update core.schedules set last_slot = $3, next_at = $4 where workspace_id = $1 and id = $2", [w.ws, s.id, last, slot]);
      });
    }
    // A routine's run is owed the first time its after_connect connection is connected; owed runs file once eligible.
    const connectedSql = "exists (select 1 from core.connections c where c.workspace_id = s.workspace_id and c.name = s.after_connect and c.status = 'connected')";
    const owing = await store.pool.query(
      `select distinct workspace_id from core.schedules s where cardinality(owed) > 0 or (${connectedSql} and not ${filedSql("after_connect")})`,
    );
    for (const r of owing.rows.map((x) => z.object({ workspace_id: WorkspaceId }).parse(x))) {
      await inWs(r.workspace_id, async (w) => {
        await owe(w, "after_connect", connectedSql, []);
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
    const triage = `assignee_user_id is not null and status in ('open', 'waiting_owner') and coalesce(bucket, 'triage') = 'triage' and schedule_id is null and merged_into is null and not ${blocksAgentWork("core.tasks")}`;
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

  // Model outputs (and the tool calls a run recorded) go OUTPUT_DAYS after their work item ends (the rest of its record keeps RECORD_DAYS). Batches keep each delete short;
  // a pass takes at most OUTPUT_BATCHES of them and the next hour's continues.
  const prunedOutputs = async (before: Date) => {
    for (const ws of await workspaces(store)) {
      for (let i = 0; i < OUTPUT_BATCHES; i++) {
        const done = await store.pool.query(
          `delete from core.model_outputs where ctid = any(array(
             select m.ctid from core.work_items i join core.model_outputs m on m.workspace_id = i.workspace_id and m.work_item = i.id
              where i.workspace_id = $1 and i.state in ('done', 'abandoned') and i.ended_at < $2 limit $3))`,
          [ws, before, OUTPUT_BATCH],
        );
        if ((done.rowCount ?? 0) < OUTPUT_BATCH) break;
      }
      // A run's recorded tool calls go with its outputs.
      for (let i = 0; i < OUTPUT_BATCHES; i++) {
        const done = await store.pool.query(
          `delete from core.tool_calls where ctid = any(array(
             select c.ctid from core.work_items i join core.tool_calls c on c.workspace_id = i.workspace_id and c.work_item = i.id
              where i.workspace_id = $1 and i.state in ('done', 'abandoned') and i.ended_at < $2 limit $3))`,
          [ws, before, OUTPUT_BATCH],
        );
        if ((done.rowCount ?? 0) < OUTPUT_BATCH) break;
      }
    }
  };

  // Deduplication metadata follows its work item and goes only once the item is terminal and past the window; domain rows
  // (tasks, comments, attachments) are never pruned here.
  const retention = async () => {
    const now = deps.now().getTime();
    const events = new Date(now - LOG_DAYS * DAY);
    const record = new Date(now - RECORD_DAYS * DAY);
    for (const ws of await workspaces(store)) {
      await prune(store, ws, events);
      // Receipts outlive the log: an announcement re-read within 30 days is still known.
      await pruneKeys(store, ws, new Date(now - 30 * DAY));
      // Flow's churn keeps the window its read needs (30 days of maturing and 30 of rewrites) and a margin.
      await store.pool.query("delete from core.flow_churn where workspace_id = $1 and merged_at < $2", [ws, new Date(now - 120 * DAY)]);
      // The tool ranking reads the 30 days before a run's day (the loop's tail.ts RANK_DAYS); older counts go.
      await store.pool.query("delete from core.tool_use where workspace_id = $1 and day < $2::date", [ws, new Date(now - 31 * DAY).toISOString().slice(0, 10)]);
      // A file staged for a message that never landed (its reply refused) goes after a day.
      await store.pool.query("delete from core.staged_files where workspace_id = $1 and created_at < $2", [ws, new Date(now - DAY)]);
      await inWs(ws, async (w) => {
        // A task keeps the total of what is pruned, so its spend cap holds however old its calls are. The delete and the
        // sum are one statement, so two passes never count the same row twice.
        await w.tx.query(
          // An estimate was never a price: it rolls up as nothing, so a row retention reaches before the reconciler does never counts.
          `with gone as (delete from core.spend where workspace_id = $1 and status <> 'reserved' and at < $2 returning attempt_id, cost_usd, status)
           insert into core.task_spend_pruned (workspace_id, task_id, usd)
           select $1, a.task_id, sum(case when g.status = 'estimated' then 0 else coalesce(g.cost_usd, 0) end) from gone g join core.attempts a on a.workspace_id = $1 and a.id = g.attempt_id group by a.task_id
           on conflict (workspace_id, task_id) do update set usd = core.task_spend_pruned.usd + excluded.usd`,
          [ws, record],
        );
        // Imported spend (E8-4) ages out with the ledger; a task's imported total moves to its pruned total like a call's cost.
        await w.tx.query(
          `with gone as (delete from core.spend_imported where workspace_id = $1 and day < $2::date returning task_id, usd)
           insert into core.task_spend_pruned (workspace_id, task_id, usd)
           select $1, task_id, sum(usd) from gone where task_id is not null group by task_id
           on conflict (workspace_id, task_id) do update set usd = core.task_spend_pruned.usd + excluded.usd`,
          [ws, record],
        );
        await w.tx.query(
          `create temp table gone on commit drop as
             select id, origin_key from core.work_items where workspace_id = $1 and state in ('done', 'abandoned') and ended_at < $2`,
          [ws, record],
        );
        // An episode's claim (a report made) outlives its record: the task may still be open, and the report is not made again.
        await w.tx.query("delete from core.effects e using gone g where e.workspace_id = $1 and e.work_item = g.id and e.kind <> 'episode'", [ws]);
        await w.tx.query("delete from core.wait_results r using gone g where r.workspace_id = $1 and starts_with(r.wait, g.origin_key || ':')", [ws]);
        await w.tx.query("delete from core.contexts c using gone g where c.workspace_id = $1 and c.work_item = g.id", [ws]);
        await w.tx.query("delete from core.context_prefixes p where p.workspace_id = $1 and not exists (select 1 from core.contexts c where c.workspace_id = p.workspace_id and c.prefix_rev = p.rev)", [ws]);
        // A write that has not settled (its delivery unknown, or still in flight) stays with its attempt until the owner
        // resolves it, however old: resolving it reads both.
        await w.tx.query(
          `create temp table gone_writes on commit drop as
             select x.id, x.attempt_id from core.writes x join core.attempts a on a.workspace_id = x.workspace_id and a.id = x.attempt_id join gone g on g.id = a.work_item
             where x.workspace_id = $1 and x.state in ('delivered', 'failed', 'refused', 'cancelled')`,
          [ws],
        );
        await w.tx.query("delete from core.decisions d using gone_writes x where d.workspace_id = $1 and d.write_id = x.id", [ws]);
        await w.tx.query("delete from core.writes x using gone_writes g where x.workspace_id = $1 and x.id = g.id", [ws]);
        await w.tx.query(
          `delete from core.attempts a using gone g where a.workspace_id = $1 and a.work_item = g.id
             and not exists (select 1 from core.writes x where x.workspace_id = a.workspace_id and x.attempt_id = a.id)
             and not exists (select 1 from core.spend s where s.workspace_id = a.workspace_id and s.attempt_id = a.id)`,
          [ws],
        );
      });
    }
    await prunedOutputs(new Date(now - OUTPUT_DAYS * DAY));
    if (o.retain) await o.retain();
    await engineUpkeep(store, o.owner);
  };

  // A loaded module's due ticks: one `<module>.tick` per tick, at its latest due slot (a tick says "now", so missed slots
  // are not caught up), keyed by tick and slot so a pass that runs twice posts it once.
  const ticks = async () => {
    const now = deps.now();
    const Due = z.object({ workspace_id: WorkspaceId, module: z.string(), name: z.string() });
    const { rows } = await store.pool.query(
      "select t.workspace_id, t.module, t.name from core.module_ticks t join core.modules m on m.workspace_id = t.workspace_id and m.name = t.module and m.state = 'loaded' where t.next_at <= $1 limit 500",
      [now],
    );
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

  // Timed wakes due now become input on their tasks, before the due pass starts runs.
  const wakes = async () => {
    const now = deps.now();
    const { rows } = await store.pool.query("select workspace_id, key from core.wakes where due_at <= $1 order by due_at limit 500", [now]);
    for (const r of rows.map((x) => z.object({ workspace_id: WorkspaceId, key: z.string() }).parse(x))) await inWs(r.workspace_id, (w) => fireWake(w, r.key, now));
  };

  const loop = serialPass(
    "scheduler",
    async () => {
      await step("wakes", STEP_MS, () => wakes());
      await step("due", STEP_MS, () => due());
      // A module's wait probe can take seconds: the unarmed checks run beside the pass, never overlapping themselves.
      if (!unarming) {
        const net = Date.now() - lastNet >= 3_600_000;
        if (net) lastNet = Date.now();
        unarming = (net ? drainUnarmed(store, deps).then(() => sweepUnarmed(store, deps)) : drainUnarmed(store, deps))
          .then(() => undefined)
          .catch((err: unknown) => console.error("scheduler: the unarmed checks failed", err))
          .finally(() => {
            unarming = undefined;
          });
      }
      if (o.ticks !== false) await step("ticks", STEP_MS, () => ticks());
      await step("beat", STEP_MS, () => beat());
      if (Date.now() - lastStale >= 3_600_000) {
        lastStale = Date.now();
        await step("stale", STEP_MS, () => stale());
      }
      if (Date.now() - lastRetired >= 60_000) {
        lastRetired = Date.now();
        await step("retired routines", STEP_MS, () => closeRetiredRoutineTasks(store, deps));
      }
      if (o.due) await step("module due", STEP_MS, o.due);
      // Reconciliation waits on vendors, so it runs beside the pass: a slow vendor never holds up due work or routines.
      if (o.reconcile && !reconciling && Date.now() - lastReconcile >= 60_000) {
        lastReconcile = Date.now();
        reconciling = o
          .reconcile()
          .catch((err: unknown) => console.error("scheduler: reconcile failed", err))
          .finally(() => {
            reconciling = undefined;
          });
      }
      if (Date.now() - lastRetention >= 3_600_000) {
        lastRetention = Date.now();
        await step("retention", STEP_MS * 2, () => retention());
      }
    },
    o.backstopMs ?? 1000,
  );
  // Routines file on their own single-flight lane: a step ahead of them that stalls (a lock a killed run left, a slow vendor)
  // can never hold a due slot, while `for update skip locked` and the slot's input key still make two schedulers file once.
  const routines = serialPass("scheduler.schedules", () => step("schedules", STEP_MS + CHECK_MS, (signal) => schedules(signal)), o.backstopMs ?? 1000);
  return {
    pass: async () => {
      await Promise.all([loop.run(), routines.run()]);
    },
    ticks,
    retention,
    stale,
    async close() {
      await Promise.all([loop.close(), routines.close()]);
      await reconciling;
      await unarming;
    },
  };
}
