// Reads of the kernel's jobs (phase 2 W7, W12): what the monitoring side sees, from the jobs table and the
// records. Read-only; the loops that use them are started at the big switch, where the runner's copies are deleted.
//   GET /v1/work?task=<id>   a task's (by id or identifier) jobs (newest first) and the write records filed on it (with their args and outcome text): { status, busy, jobs, records }
//   GET /v1/work             what runs now, what waits (queued) and what ended lately, and the agents failing (their last 3 jobs all failed or were lost): the board's Agents view;
//                            `capacity` (the computers the kernel admits jobs into), `waiting` (the wakes a dispatch pass can take now, by claim's own
//                            rule: count, oldest_at, oldest_cause, `reasons` grouping them by the newest `job.held` reason admission recorded
//                            (`reason: null` with `claimed: true` for one a pass took without a hold, else `null` for one no pass claimed), and
//                            `last_pass` from dispatch's newest fact: its at, duration_ms, claimed and startable_left; `oldest_unheld_at` is the
//                            oldest wake no hold that intentionally parks work explains (`capacity`, `max_parallel`, `spend_cap`,
//                            `provider_paused`; a `launcher_unavailable`/`no_computer` wake is dispatch failing, so it stays unheld),
//                            which is what a stall is timed from) and `last_started_at`
//                            say whether dispatch has stalled
//   GET /v1/work?job=<id>    one job for its run page (the board): state, times, why it ended, its engine's token count, its
//                            progress (said, plan, steps) and final words (both the agent's: untrusted)
//   GET /v1/work?record=<id> one write record (an approval card) by its id: state, kind, task, identifier, ok and outcome text
//                            (never the card's args or its requester)
//   GET /v1/work?agent=<id>[&since=<iso>][&brief=1]  an agent's last 50 jobs (newest first; with `since`, every job `at` or after
//                            it, newest first, uncut), each with how it ended (and `started`: whether the run got a shell, false for
//                            one that failed or was cancelled before launching) and the routine its task traces to, and for the
//                            board's timeline the wake that started it, why it ended, its billed cost, whether it was a quiet
//                            routine run and the records the agent filed while it ran: { jobs }. `brief=1` leaves the timeline
//                            out: one query for a caller that needs only each job's task and how it went.
//   GET /v1/work?since=<iso>[&to=<iso>]  the records filed or decided since then (tier 1 and 2) and the billed cost per agent and
//                            owner's day (midnight in the owner's timezone) from the gateway ledger: { records, usage, spend_components, spend_subjects } (usage and the last two: confirmed spend only; each day's
//                            five costliest components and subjects; the Fleet Steward's scorecards and spend check; each record says
//                            whether it is a `judged` rejection: the AI reviewer's, not code's)
//   GET /v1/work?generations=1[&cursor=<n>&tails=<n>&limit=<n>]  the host's apply generations, newest first: the current product pin
//                               and a page of the last 20 applies, cut to about 8,000 characters (`more` names the next `cursor`);
//                               at most `tails` (default 3) failed rows on it carry their bounded log tail (generations.ts)
//   GET /v1/work?owner_cards=1[&after=<record id>][&limit=<n>]  the cards that reached the owner, newest first (by when they did), a page at
//                            a time (default 20, at most 100; `next` is the id to pass as `after`): what interrupted the owner, for
//                            the Fleet Steward's daily interruption pass. The card's sentence and who filed it, never its args.
//   GET /v1/work?pauses=1    the Fleet Steward's open pauses (fleet-ops.ts): the detector keeps each one an incident
//   GET /v1/work?spend_tasks=<prefix>[&day=<owner's date>]  (a module only) the confirmed charges in that owner's day (default today; by each call's `at`) on
//                            the tasks that module filed under a source starting with <prefix> (task_filers): { day, from (the instant the day began), by_task }. A closed
//                            task counts like an open one, and a task spending past midnight counts on the day it spent.
//   GET /v1/work/metrics     Prometheus text (aidenhq_kernel_jobs_*, aidenhq_kernel_session_*) over the same rows
import type { DatabaseSync } from "node:sqlite";
import { fleetGenerations } from "./generations.ts";
import { addDays, dayStart, ownerDay } from "../sdk/src/owner-day.ts";
import { MALICE } from "./tier.ts";
import { machineryOf } from "./jobs.ts";
import type { Records } from "./records.ts";
import { leasedTasks, startableWakes } from "./wakes.ts";

/**
 * The `job.held` reasons that intentionally park a wake, so a wait on one is not a stall: admission's own refusals (`capacity` for
 * a full pool, `max_parallel`, the task's `spend_cap`, a paused `provider_paused`). A wake admission could not even launch
 * (`launcher_unavailable`, `no_computer`) is dispatch failing to start work, which is exactly what the stall page is for.
 */
const HOLDING = new Set(["capacity", "max_parallel", "spend_cap", "provider_paused"]);
/** Job duration buckets, seconds: a quick reply to a two-hour build. */
const BUCKETS = [60, 300, 900, 1800, 3600, 7200, Infinity];
/** The columns job() reads, and enough of a job's final words for its first line (cut to 200). */
const JOB_COLS = "id, agent, task, engine, state, pid, at, ended, session, profile, saw, exit, why";
/** A job's step count from its progress as stored: the step list's length, else the count retention left (`stepCount`). */
const STEP_COUNT = "CASE WHEN json_valid(progress) THEN (CASE WHEN json_type(progress, '$.steps') = 'array' THEN json_array_length(progress, '$.steps') ELSE COALESCE(json_extract(progress, '$.stepCount'), 0) END) ELSE 0 END AS steps";
/** Whether the engine reported anything of the agent's own, from progress as stored: jobs.ts's `acted`, or for a row written before
 * it existed, its words, plan, replies, a retained step count or the usage a billed call left. A Claude run's text and `TodoWrite`
 * plan are no steps, so an empty step list alone never proves the run did nothing. */
const ACTED = "CASE WHEN json_valid(progress) THEN (CASE WHEN json_extract(progress, '$.acted') = 1 THEN 1 WHEN json_type(progress, '$.said') = 'text' THEN 1 WHEN json_type(progress, '$.plan') = 'array' AND json_array_length(progress, '$.plan') > 0 THEN 1 WHEN json_type(progress, '$.replies') = 'array' AND json_array_length(progress, '$.replies') > 0 THEN 1 WHEN json_type(progress, '$.steps') = 'array' AND json_array_length(progress, '$.steps') > 0 THEN 1 WHEN COALESCE(json_extract(progress, '$.stepCount'), 0) > 0 THEN 1 WHEN usage IS NOT NULL THEN 1 ELSE 0 END) ELSE 0 END AS acted";
const FINAL_HEAD = "substr(final, 1, 400) AS final";
/** A `jobs` row (jobs.ts's DDL): the columns job() and its callers read. `steps` is STEP_COUNT's, or from `progress` on a full row. */
type JobRow = { id: string; agent: string; task: string; engine: string; state: string; pid: number | null; at: number | null; ended: number | null; exit?: number | null; steps?: number; acted?: number; progress?: string | null; session?: string | null; profile?: string | null; saw?: string | null; final?: string | null; why?: string | null; routine?: string | null; usage?: string | null }
/**
 * Confirmed spend only: a `reserved` call's amount is an estimate, an `unsettled` one the gateway's fail-closed hold, an
 * `estimated` one (a usage-less plan stream's reservation, no true-up to settle it) a marked estimate, and a call that settled
 * with no tokens seen (a stream cut or gone quiet, `upstream_aborted`) was closed at its reservation. A billed call has tokens (a
 * free refusal, at $0, is confirmed too).
 */
const SETTLED = "status NOT IN ('reserved', 'unsettled', 'estimated') AND cost_usd IS NOT NULL AND (cost_usd = 0 OR input > 0 OR cached > 0 OR output > 0)";
const iso = (ms: unknown) => (typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null);

export function createWork({ db, records, timezone = () => "UTC", generationsFile = "", capacity = () => 0, pauses = async () => [], sessionAgents = () => [], dispatched = () => true }: { db: DatabaseSync; records: Records; /** The owner's timezone: the day edge of the usage and spend rows. */ timezone?: () => string; generationsFile?: string; capacity?: () => number; /** The agents whose grants have profile `session` (grants table): their tasks are the board's Sessions. */ sessionAgents?: () => string[]; pauses?: () => Promise<{ target: string; kind: string; name: string; at: string }[]>; /** Whether a joined dispatcher runs this agent (wakes.ts `polls`): the `waiting` set's filter, as claim's. */ dispatched?: (agent: string) => boolean }) {
  const rows = (sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as Record<string, any>[];
  /** The same rows, typed as the jobs columns (the DDL is jobs.ts's): a SELECT over `jobs` states its own column list. */
  // as: the columns are the `jobs` table's own DDL (jobs.ts), which the SELECT above names
  const jobRows = (sql: string, ...args: (string | number)[]) => rows(sql, ...args) as unknown as JobRow[];
  // `started`: whether the run got a shell. A row is written `admitted` with pid 0 and only `start()` sets the pid, so a job
  // that failed or was cancelled before launching is `failed`/`cancelled` with pid 0, and nothing about it ran.
  // A run the box killed before the agent recorded a step (exit 137, zero steps) is a runner termination, not an agent's
  // decision: the row keeps its state, but the failure counters and the last-3 flag leave it out. Derived here, once, so every
  // reader of a job payload shares the definition.
  const stepsOf = (r: JobRow) => {
    if (typeof r.steps === "number") return r.steps;
    // as: a job's progress is the JSON jobs.ts writes (sdk/src/progress.ts): a step list, or stepCount once retention cleared it
    try { const p = JSON.parse(r.progress ?? "{}") as { steps?: unknown[]; stepCount?: unknown }; return Array.isArray(p.steps) ? p.steps.length : (Number(p.stepCount) || 0); } catch { return 0; }
  };
  const actedOf = (r: JobRow) => {
    if (typeof r.acted === "number") return r.acted > 0;
    const acted = (p: { acted?: unknown; said?: unknown; plan?: unknown[]; replies?: unknown[] }) =>
      p.acted === true || typeof p.said === "string" || (Array.isArray(p.plan) && p.plan.length > 0) || (Array.isArray(p.replies) && p.replies.length > 0);
    try {
      // as: the same progress jobs.ts writes; `acted` is its mark, the rest the fields a row written before the mark carries
      return acted(JSON.parse(r.progress ?? "{}")) || stepsOf(r) > 0 || Boolean(r.usage);
    } catch { return stepsOf(r) > 0 || Boolean(r.usage); }
  };
  // A kill before the run did anything of the agent's own (exit 137, no recorded activity) is a runner termination: the row keeps its
  // state, but the failure counters and the last-3 flag leave it out. `steps === 0` alone is not that proof: a Claude run records its
  // words and `TodoWrite` plan as no steps, so `acted` (jobs.ts) decides.
  const killedBeforeStart = (r: JobRow) => r.state === "failed" && (r.exit ?? null) === 137 && !actedOf(r);
  /** The kill a row's `why` records (jobs.ts `machinery`), or null for one that ended by its own exit, a timeout or a stop. */
  const machineryOfRow = (r: JobRow): string | null => { try { return machineryOf(JSON.parse(r.why ?? "{}")); } catch { return null; } };
  const job = (r: JobRow) => {
    const steps = stepsOf(r), exit = r.exit ?? null, machinery = machineryOfRow(r);
    return { id: r.id, agent: r.agent, task: r.task, engine: r.engine, state: r.state, started_at: iso(r.at), ended_at: iso(r.ended), started: r.state !== "admitted" && Number(r.pid) > 0, exit, steps, acted: actedOf(r), killed_before_start: killedBeforeStart(r), machinery, session: r.session ?? null, profile: r.profile ?? null, saw: r.saw ? JSON.parse(r.saw) : [] };
  };
  // A failed run that is no verdict on the agent: the kernel recorded a machinery kill on its row (`why.machinery`: a sandbox SIGKILL or the
  // box's OOM), or — for rows written before that field — it is a 137 kill before the run did anything of the agent's own. Both leave every
  // failure count and the last-3 window; a real failure beside one still counts.
  const machineryKill = (r: { state: string; exit?: number | null; killed_before_start?: boolean; machinery?: string | null }) => r.state === "failed" && (Boolean(r.machinery) || r.killed_before_start === true);
  /** A rejection the AI reviewer judged malicious (tier.ts MALICE), not code's refusal. */
  const judged = (r: { state: string; decided_by?: string | null; review_code?: string | null }) => r.state === "rejected" && /^reviewer:/.test(r.decided_by ?? "") && MALICE.includes(r.review_code ?? "");
  /** One row, or undefined when its table isn't there (a kernel without the wake inbox or the fact log). */
  const one = (sql: string, ...args: (string | number)[]) => { try { return db.prepare(sql).get(...args) as Record<string, any> | undefined; } catch { return undefined; } };
  const factData = (subject: string, type: string) => { const f = one("SELECT data FROM facts WHERE subject = ? AND type = ? ORDER BY seq DESC LIMIT 1", subject, type); return f ? (JSON.parse(f.data) as Record<string, unknown>) : undefined; };
  /**
   * What the agent page's timeline adds to a job (the board's Activity tab): the task's identifier, the wake that started it
   * (its cause and who caused it, from its wake.opened fact), why it ended and what the gateway billed (its job.ended fact;
   * null while it runs or when the fact is gone), and the write records the agent filed on its task while it ran.
   */
  /** Admission's newest `job.held` reason on a wake, at or after its own `at`; null when none attached (never admitted). */
  const reasonOf = (key: string, at: number) => {
    const f = one("SELECT json_extract(data, '$.reason') AS reason FROM facts WHERE subject = ? AND type = 'job.held' AND at >= ? ORDER BY at DESC, seq DESC LIMIT 1", `wake:${key}`, new Date(at).toISOString());
    return typeof f?.reason === "string" ? f.reason : null;
  };
  const timeline = (r: Record<string, any>) => {
    const wake = r.wake ? one("SELECT key, cause FROM wakes WHERE key = ?", r.wake) : one("SELECT key, cause FROM wakes WHERE job = ?", r.id);
    const ended = factData(`job:${r.id}`, "job.ended");
    // A SIGTERM stop (exit 143: a stop, restart or box replaced) is no failure (jobs.ts), here as on the task's timeline.
    const failed = ["failed", "lost", "timeout", "cancelled"].includes(r.state) && !(r.state === "failed" && r.exit === 143);
    const writes = (() => {
      try {
        return rows("SELECT id, kind, tier, state, decided_by, review_code, created_at FROM records WHERE task = ? AND json_extract(requester, '$.agent') = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at LIMIT 30", r.task, r.agent, iso(r.at) ?? "", iso(r.ended) ?? "9999")
          .map((w) => ({ id: w.id, kind: w.kind, tier: w.tier, state: w.state, decided_by: w.decided_by ?? null, review_code: w.review_code ?? null, created_at: w.created_at }));
      } catch { return []; }
    })();
    return {
      identifier: r.identifier ?? null,
      cause: (wake?.cause as string | undefined) ?? null,
      caused_by: wake ? (String(factData(`wake:${wake.key}`, "wake.opened")?.author ?? "") || null) : null,
      cost_usd: typeof ended?.cost_usd === "number" ? ended.cost_usd : null,
      // A routine run that only closed or parked its task (quiet.ts, in its job.ended fact).
      quiet: ended?.quiet === true,
      error: failed ? (String(ended?.why || "") || String(r.final || r.state).split("\n")[0]!).slice(0, 300) : null,
      writes,
    };
  };
  return {
    task(ref: string) {
      // The task by its id or its identifier (which a module's tables hold): a job row has both.
      const task = (db.prepare("SELECT task FROM jobs WHERE identifier = ? LIMIT 1").get(ref) as { task: string } | undefined)?.task ?? ref;
      const jobs = jobRows("SELECT * FROM jobs WHERE task = ? ORDER BY at DESC LIMIT 20", task).map(job);
      const recs = records.list(["review", "owner", "approved", "claimed", "done", "failed", "rejected", "stale", "cancelled", "unknown"], 100, { task });
      // The task's status as the wake scan last saw it (wake_tasks): the one thing of the task itself a module reads here.
      let status: string | null = null;
      try { status = (db.prepare("SELECT status FROM wake_tasks WHERE task = ?").get(task) as { status: string | null } | undefined)?.status ?? null; } catch { /* ignore: the wake inbox is off */ }
      // `+state` and `+type`: the task's own index, not the state or type index, which scans every record or fact of that kind.
      // What the task's work made, whole (outside the lists' limits): its PRs, the files its landed writes changed (as recorded at
      // filing, or for a record filed before that, what its card's diff names: a long diff was cut for storage, so partial) and
      // its last job's final message (the agent's words: untrusted).
      const prs = new Map<string, { repo: string; number: number; title: string }>();
      for (const r of rows("SELECT data FROM facts WHERE task = ? AND +type = 'pr.opened' ORDER BY seq", task)) {
        const d = JSON.parse(r.data) as { repo?: unknown; number?: unknown; title?: unknown };
        if (typeof d.repo === "string" && Number.isInteger(d.number)) prs.set(`${d.repo}#${d.number}`, { repo: d.repo, number: d.number as number, title: String(d.title ?? "") });
      }
      const paths = new Set<string>();
      for (const r of rows("SELECT paths, CASE WHEN paths IS NULL THEN card END AS card FROM records WHERE task = ? AND +state = 'done' AND (paths IS NOT NULL OR card LIKE '%diff --git%')", task)) {
        try {
          if (r.paths) for (const p of JSON.parse(r.paths) as string[]) paths.add(p.slice(p.indexOf(":") + 1));
          else for (const m of String(JSON.parse(r.card)?.details ?? "").matchAll(/^diff --git a\/(\S+) b\//gm)) paths.add(m[1]!);
        } catch { /* ignore: a malformed row names no paths */ }
      }
      const final = (rows("SELECT final FROM jobs WHERE task = ? AND final != '' ORDER BY at DESC LIMIT 1", task)[0]?.final as string | undefined) ?? "";
      return {
        status, busy: jobs.some((j) => j.state === "running"), jobs, prs: [...prs.values()], paths: [...paths], final,
        records: recs.map((r) => ({ id: r.id, kind: r.kind, state: r.state, ok: r.outcome?.ok ?? null, args: r.args ?? null, outcome_text: r.outcome?.text ?? null, decided_at: r.decided_at ?? null, updated_at: r.updated_at, created_at: r.created_at })),
      };
    },
    agent(id: string, o: { shown?: boolean; since?: number; brief?: boolean } = {}) {
      // The last 50; `shown` (the Activity tab) leaves quiet routine runs out before the limit, so they never crowd out a failure.
      // `since` (a `from` instant, ms) asks instead for every job that started at or after it, uncut: a caller that has to decide
      // what an agent did in a window needs all of its rows, so an absent task is a task it never ran, not one past the cut.
      // `brief` skips the per-job timeline (three reads each), for that caller: it needs the task and how the run went, no more.
      // An uncut read can be every job of a long-lived agent, so it selects those columns alone: a prompt, progress or final is
      // never read, let alone the thousands of them a `SELECT *` would materialize before they are dropped.
      const from = o.since === undefined ? undefined : [o.since];
      // `exit`, a step count and whether the engine acted travel with the brief rows: the caller's failure counts need
      // `killed_before_start`, derived from those. They are scalar columns and JSON expressions, never the whole progress.
      const shown = jobRows(`SELECT ${o.brief ? `${JOB_COLS}, exit, ${STEP_COUNT}, ${ACTED}` : "*"} FROM jobs j WHERE agent = ?${o.shown ? " AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.subject = 'job:' || j.id AND f.type = 'job.ended' AND json_extract(f.data, '$.quiet') = 1)" : ""}${from ? " AND at >= ?" : ""} ORDER BY at DESC${from ? "" : " LIMIT 50"}`, ...(from ? [id, o.since!] : [id]));
      if (o.brief) return { jobs: shown.map((r) => job(r)) };
      return { jobs: shown.map((r) => {
        const why = JSON.parse(r.why || "{}"), progress = JSON.parse(r.progress || "{}");
        return { ...job(r), timed_out: why.timedOut === true, has_final: Boolean(r.final), routine: r.routine ?? null, ...timeline(r) };
      }) };
    },
    since(from: string, to = new Date().toISOString()) {
      // The stored times are UTC ISO strings compared as text: both bounds are put in that form first (records and spend alike).
      const utc = (t: string) => (Number.isNaN(Date.parse(t)) ? t : new Date(t).toISOString());
      from = utc(from);
      to = utc(to);
      const recs = records.since(from).map((r) => ({ id: r.id, kind: r.kind, state: r.state, tier: r.tier, requester: r.requester?.key || r.requester?.module || null, task: r.task, identifier: r.identifier ?? null, decided_by: r.decided_by ?? null, outcome_ok: r.outcome?.ok ?? null, judged: judged(r), outcome_text: r.outcome?.text ?? null, created_at: r.created_at, decided_at: r.decided_at ?? null }));
      // Days are the owner's (midnight in their timezone), placed from each call's own `at` in 15-minute UTC buckets (every zone's
      // day edge is a bucket edge), so history before the owner's day was adopted is placed on it too, never on its old UTC day.
      const quarter = "substr(at, 1, 14) || CASE WHEN substr(at, 15, 2) < '15' THEN '00' WHEN substr(at, 15, 2) < '30' THEN '15' WHEN substr(at, 15, 2) < '45' THEN '30' ELSE '45' END";
      const dayOf = (b: string) => ownerDay(Date.parse(`${b}:00Z`), timezone());
      const fold = <R extends Record<string, any>>(rs: R[], keys: string[], sums: string[]) => {
        const m = new Map<string, Record<string, any>>();
        for (const { b, ...r } of rs) {
          const day = dayOf(b), k = [day, ...keys.map((x) => r[x])].join("\u0000"), o = m.get(k);
          if (!o) m.set(k, { ...r, day });
          else for (const f of sums) o[f] += r[f];
        }
        return [...m.values()];
      };
      const usage = fold(rows(`SELECT agent_id AS agent, ${quarter} AS b, COALESCE(SUM(CASE WHEN ${SETTLED} THEN cost_usd END), 0) AS cost_usd, COUNT(*) AS calls, COUNT(CASE WHEN ${SETTLED} THEN 1 END) AS priced FROM calls WHERE at >= ? AND at < ? GROUP BY agent_id, b`, from, to), ["agent"], ["cost_usd", "calls", "priced"]);
      // What the spend was on, per day: the five costliest components and subjects (a check run's `code-review:<run>`, a task) of each day,
      // so a spike names its cause (the Fleet Steward's spend check reads them with the totals above).
      const top = (col: string) => {
        const byDay = fold(rows(`SELECT ${quarter} AS b, ${col} AS name, SUM(cost_usd) AS cost_usd, COUNT(*) AS calls FROM calls WHERE at >= ? AND at < ? AND ${SETTLED} AND ${col} IS NOT NULL GROUP BY b, ${col}`, from, to), ["name"], ["cost_usd", "calls"]);
        const days = [...new Set(byDay.map((r) => r.day as string))].sort();
        return days.flatMap((d) => byDay.filter((r) => r.day === d).sort((x, y) => y.cost_usd - x.cost_usd).slice(0, 5));
      };
      return { records: recs, usage, spend_components: top("component"), spend_subjects: top("task_subject") };
    },
    /**
     * An owner's day's confirmed charges on the tasks `module` filed under a source starting with `prefix` (task_filers: the ledger keys
     * an agent's calls by task id, never by source), by the call's own `at`, so a closed task counts and a task that spends past
     * midnight counts on the day it spent.
     */
    spendTasks(module: string, prefix: string, day: string) {
      const tz = timezone(), start = dayStart(day, tz), from = new Date(start).toISOString(), to = new Date(dayStart(addDays(day, 1), tz)).toISOString();
      const by_task = rows(`SELECT f.source AS source, c.issue_id AS task, SUM(c.cost_usd) AS cost_usd FROM calls c JOIN task_filers f ON f.task = c.issue_id
        WHERE f.filer = ? AND substr(f.source, 1, ?) = ? AND c.issue_id IS NOT NULL AND c.agent_id IS NOT NULL AND c.at >= ? AND c.at < ? AND ${SETTLED}
        GROUP BY f.source, c.issue_id ORDER BY f.source`, `module:${module}`, prefix.length, prefix, from, to)
        .map((r) => ({ task: String(r.task), source: String(r.source), cost_usd: Number(r.cost_usd) }));
      return { day, from, by_task };
    },
    /**
     * The board's Sessions (GET /v1/work?sessions=1, or ?session=<task>): a session task's newest job, read-only. `lease` is the
     * launcher's lease while a job runs (the board never shows it); `state` is starting (admitted), running (the gateway billed a
     * call in the last two minutes), waiting (alive, idle: no tokens), stopped (done or cancelled) or error (failed, lost, timeout).
     * `enabled` is false when no agent has the session profile (the module isn't installed).
     */
    sessions(task?: string) {
      const ids = sessionAgents();
      if (!ids.length) return { enabled: false, sessions: [] };
      const got = rows(`SELECT task, state, at, ended, box, progress, final FROM jobs WHERE agent IN (${ids.map(() => "?").join(",")})${task ? " AND task = ?" : ""} ORDER BY at`, ...ids, ...(task ? [task] : []));
      const byTask = new Map<string, Record<string, any>[]>();
      for (const r of got) byTask.set(r.task, [...(byTask.get(r.task) ?? []), r]);
      const now = Date.now();
      // One aggregate for every listed task (calls_issue), not one per row.
      const billing = new Map(byTask.size ? rows(`SELECT issue_id, MAX(at) AS last, SUM(cost_usd) AS cost FROM calls WHERE issue_id IN (${[...byTask.keys()].map(() => "?").join(",")}) GROUP BY issue_id`, ...byTask.keys()).map((r) => [r.issue_id as string, r]) : []);
      const sessions = [...byTask].map(([id, jobs]) => {
        const last = jobs.at(-1)!;
        const progress = JSON.parse(last.progress || "{}") as { said?: string; steps?: { at: string; text: string }[] };
        const step = progress.steps?.at(-1);
        const billed = billing.get(id);
        const live = last.state === "running";
        const state = last.state === "admitted" ? "starting" : live ? (billed?.last && now - Date.parse(billed.last) < 120_000 ? "running" : "waiting") : last.state === "done" || last.state === "cancelled" ? "stopped" : "error";
        const box = last.box ? (JSON.parse(last.box) as { lease?: string }) : {};
        return {
          task: id, state, lease: live ? (box.lease ?? null) : null,
          error: state === "error" ? String(last.final || last.state).split("\n")[0]!.slice(0, 300) : null,
          started_at: iso(jobs[0]!.at)!, ended_at: live || last.state === "admitted" ? null : iso(last.ended),
          last_activity: step ? { at: step.at, text: step.text } : progress.said ? { at: iso(last.at)!, text: progress.said } : null,
          cost_usd: Number(billed?.cost ?? 0),
        };
      });
      return { enabled: true, sessions: sessions.sort((a, b) => b.started_at.localeCompare(a.started_at)) };
    },
    generations: (page: { cursor?: number; tails?: number; limit?: number } = {}) => fleetGenerations(generationsFile, page),
    pauses: async () => ({ pauses: await pauses() }),
    /**
     * The cards that reached the owner (Tier 2: filed at the owner, or put to them later; never his own settings save, which
     * he decided as he saved it), by when they reached them (the
     * reviewer's escalation or a hold, else the filing), newest first, `limit` a page from after record `after`.
     */
    ownerCards(after: string | undefined, limit: number) {
      // Put to the owner later: the reviewer's escalation, or a hold (autonomy tightened after an approval). Else the filing.
      const reached = "COALESCE((SELECT f.at FROM facts f WHERE f.subject = 'record:' || r.id AND ((f.type = 'record.decided' AND f.version = 'reviewer:owner') OR f.type = 'record.held') ORDER BY f.seq DESC LIMIT 1), r.created_at)";
      const cte = `WITH c AS (SELECT r.id, r.kind, r.state, r.task, r.identifier, r.requester, json_extract(r.card, '$.sentence') AS sentence, json_extract(r.card, '$.reason') AS reason, r.decided_by, r.created_at, r.decided_at, ${reached} AS reached FROM records r WHERE r.tier = 2 AND COALESCE(r.via, '') != 'save')`;
      const keyset = after ? " WHERE (reached, id) < ((SELECT reached FROM c WHERE id = ?), ?)" : "";
      const got = rows(`${cte} SELECT * FROM c${keyset} ORDER BY reached DESC, id DESC LIMIT ?`, ...(after ? [after, after] : []), limit + 1);
      const cards = got.slice(0, limit).map((r) => {
        const who = JSON.parse(r.requester || "{}") as { key?: string; module?: string; name?: string };
        return { id: r.id, kind: r.kind, state: r.state, task: r.task, identifier: r.identifier ?? null, requester: who.key || who.module || who.name || null, sentence: r.sentence ?? null, reason: r.reason ?? null, decided_by: r.decided_by ?? null, reached_owner_at: r.reached, created_at: r.created_at, decided_at: r.decided_at ?? null };
      });
      return { cards, next: got.length > limit ? cards.at(-1)!.id : null };
    },
    /** One write record (an approval card) by id, for a reader that only has the id a report cited; null for none. */
    record(id: string) {
      const r = records.get(id);
      if (!r) return null;
      // `identifier_pending`: no identifier yet, and none has been read while the record is live (a claimed record an upgrade is
      // about to fill in): a reader must wait for it rather than take the absence as the task's. Settled (`false`) means the
      // control plane answered, or the record ended and no lookup the kernel will still perform can change it.
      const live = ["review", "owner", "approved", "claimed"].includes(r.state);
      return { id: r.id, kind: r.kind, state: r.state, task: r.task, identifier: r.identifier ?? null, identifier_pending: live && !r.identifier && !r.identifier_checked, ok: r.outcome?.ok ?? null, outcome_text: r.outcome?.text ?? null, decided_at: r.decided_at ?? null, updated_at: r.updated_at, created_at: r.created_at };
    },
    job(id: string) {
      const r = jobRows("SELECT * FROM jobs WHERE id = ?", id)[0];
      if (!r) return null;
      const why = JSON.parse(r.why || "{}"), progress = JSON.parse(r.progress || "{}");
      return {
        ...job(r), exit: r.exit ?? null, timed_out: why.timedOut === true, cancelled: why.cancelled === true,
        usage: r.usage ? (JSON.parse(r.usage) as { input: number; cached: number; output: number }) : null,
        progress: { said: progress.said ?? null, plan: progress.plan ?? [], steps: progress.steps ?? [], ...(progress.expired ? { expired: true, step_count: progress.stepCount ?? 0 } : {}) }, final: r.final || null,
      };
    },
    activity() {
      // Only the columns each list uses (a job's final, progress and usage can be large); job() reads JOB_COLS.
      const running = jobRows(`SELECT ${JOB_COLS}, exit, ${STEP_COUNT}, ${ACTED} FROM jobs WHERE state = 'running' ORDER BY at DESC LIMIT 50`).map(job);
      // The board reads its last-run column, finished sessions and failure counts from these: each carries the first line of how it failed.
      const recent = jobRows(`SELECT ${JOB_COLS}, exit, ${STEP_COUNT}, ${ACTED}, ${FINAL_HEAD} FROM jobs WHERE state NOT IN ('admitted', 'running') ORDER BY ended DESC LIMIT 200`).map((r) => ({ ...job(r), error: r.state === "failed" || r.state === "lost" || r.state === "timeout" ? String(r.final || r.state).split("\n")[0]!.slice(0, 200) : null }));
      const latest = new Map<string, string>();
      for (const r of rows("SELECT task, state FROM jobs ORDER BY at DESC LIMIT 1000")) if (!latest.has(r.task)) latest.set(r.task, r.state);
      // Per agent, for the board's Agents page: work that can start now (a due open wake or an admitted job), the agents whose last 3
      // ended jobs all failed or were lost (with the latest one's first error line), and the waits an agent parked for later (an open
      // wake not yet due: its count, earliest `until` and cause).
      const now = Date.now();
      const queued = rows("SELECT agent, COUNT(*) AS n FROM (SELECT agent FROM wakes WHERE state = 'open' AND (until IS NULL OR until <= ?) UNION ALL SELECT agent FROM jobs WHERE state = 'admitted') GROUP BY agent", now).map((r) => ({ agent: r.agent, n: r.n }));
      const parkedRows = rows("SELECT agent, cause, until FROM wakes WHERE state = 'open' AND until > ? ORDER BY until", now);
      const parked = [...new Set(parkedRows.map((r) => r.agent as string))].map((agent) => {
        const mine = parkedRows.filter((r) => r.agent === agent);
        return { agent, n: mine.length, until: iso(mine[0]!.until)!, cause: String(mine[0]!.cause ?? "").replace(/^wait:\s*/, "").slice(0, 160) };
      });
      const ends = new Map<string, Record<string, any>[]>();
      // A run is no evidence either way when it is really a kill, like a SIGTERM stop in the Steward's check: a machinery kill the kernel
      // recorded (exit 137 or the box's OOM), or — for a row written before that field — a 137 kill before the agent acted. Each leaves the
      // window rather than resetting it, so it neither fills a failing slot nor hides a real failure behind it, and the last 3 real outcomes decide.
      for (const r of jobRows(`SELECT agent, state, exit, why, ${STEP_COUNT}, ${ACTED}, ${FINAL_HEAD} FROM jobs WHERE state NOT IN ('admitted', 'running') ORDER BY ended DESC LIMIT 2000`)) {
        if (!machineryKill({ state: r.state, exit: r.exit, killed_before_start: r.state === "failed" && (r.exit ?? null) === 137 && (r.acted ?? 0) === 0, machinery: machineryOfRow(r) })) ends.set(r.agent, [...(ends.get(r.agent) ?? []), r].slice(0, 3));
      }
      const failing = [...ends].filter(([, l]) => l.length === 3 && l.every((r) => r.state === "failed" || r.state === "lost")).map(([agent, l]) => ({ agent, error: String(l[0]!.final || l[0]!.state).split("\n")[0]!.slice(0, 200) }));
      // Dispatch health (the Fleet Steward's stall check): the wakes a dispatch pass can take now, by claim's own rule (wakes.ts
      // claimPass): open and due, or a claim whose lease expired with no job, of an agent a joined dispatcher runs, and the one
      // starter per task (a task's later wakes wait for the job the first one brings). A wake of an agent with a live job is not
      // counted: max_parallel holds that queue, which is not a stall. `last_pass` is dispatch's newest `dispatch.pass` fact.
      const t = now;
      const live = new Set(rows("SELECT DISTINCT agent FROM jobs WHERE state IN ('admitted', 'running')").map((r) => r.agent as string));
      // A task with a live job takes no second starter, whichever agent its due wake names (a reassigned task's wake waits for
      // the job already running). Claim still takes a comment onto that live job, and a session agent's own wake for it, so those
      // count; a comment older than the live job's claim is one claim settles `done`, so it does not. An agent's own live job
      // means its queue is held, not stalled: claim skips that too.
      // When the wake that started each live job was claimed (a comment's age is read against it). A database without the wakes
      // table (or an older one without `claimed_at`) falls back to the job's own start, which only over-counts a comment.
      const claimedAt = (() => {
        try { return new Map(rows("SELECT job, claimed_at FROM wakes WHERE job IS NOT NULL AND claimed_at IS NOT NULL").map((r) => [String(r.job), r.claimed_at as number])); } catch { return new Map<string, number>(); }
      })();
      const liveTasks = new Map(rows("SELECT DISTINCT id, task, agent, profile, at FROM jobs WHERE state IN ('admitted', 'running')").map((r) => [r.task as string, { task: r.task as string, agent: r.agent as string, profile: r.profile as string | null, at: claimedAt.get(String(r.id)) ?? (r.at as number) }]));
      const heldTasks = leasedTasks(db, t);
      const seenTasks = new Set<string>();
      const got = startableWakes(db, t)
        .filter((r) => {
          const running = liveTasks.get(r.task);
          // The wake claim would take for the task's live job: a comment not older than its claim, or a session's own wake.
          const joins = Boolean(running) && ((r.cause === "comment" && r.at >= running!.at) || (running!.profile === "session" && running!.agent === r.agent));
          return dispatched(r.agent) && !live.has(r.agent) && (!running || joins) && !heldTasks.has(r.task) && (!seenTasks.has(r.task) && (seenTasks.add(r.task), true));
        })
        .map((r) => ({ ...r, hold: reasonOf(r.key, r.at) }));
      const oldest = got.reduce((a: Record<string, any> | undefined, r) => (a && a.at <= r.at ? a : r), undefined);
      // The oldest unheld wake is what a stall is timed from: a capped or paused agent's queue can sit for hours without it. Only
      // the holds that intentionally park work suppress the alert (an agent's max_parallel, the spend cap, a paused provider);
      // a refusal admission records for a broken launcher or no computer is exactly the silence a stall page is for.
      const oldestUnheld = got.filter((r) => !HOLDING.has(r.hold ?? "")).reduce((a: Record<string, any> | undefined, r) => (a && a.at <= r.at ? a : r), undefined);
      // Why each of those wakes waits: admission's newest `job.held` on its subject (admission.ts), counted together by reason.
      // Only a fact at or after the wake's own `at` attaches, so one from an earlier episode (the key reopened later) never does.
      // A wake with no fact was not admitted. A `claimed` row is one a dispatcher took and never admitted (`lease` expired, no
      // job.held): it was claimed, so its absence of a reason is its own label, apart from one no pass ever took.
      const reasons = (() => {
        const groups = new Map<string, { reason: string | null; claimed: boolean; count: number; oldest: number }>();
        for (const x of got) {
          const claimed = x.hold === null && Boolean(x.claimed);
          const g = groups.get(`${x.hold ?? ""}|${claimed}`) ?? { reason: x.hold, claimed, count: 0, oldest: x.at };
          if (x.at < g.oldest) g.oldest = x.at;
          g.count += 1;
          groups.set(`${x.hold ?? ""}|${claimed}`, g);
        }
        return [...groups.values()].sort((a, b) => a.oldest - b.oldest).map((g) => ({ reason: g.reason, count: g.count, oldest_at: iso(g.oldest), ...(g.claimed ? { claimed: true } : {}) }));
      })();
      // The newest dispatch pass (dispatch's `dispatch.pass` fact): how long it took, how much it took, and the startable wakes
      // it left (another starter on the task: a task's later wakes; an agent no dispatcher runs).
      // Only the real dispatcher's: any module may declare a fact type, and the actor is the kernel's stamp of who wrote it.
      const pass = one("SELECT at, data FROM facts WHERE type = 'dispatch.pass' AND actor = 'module:dispatch' ORDER BY at DESC, seq DESC LIMIT 1");
      const last_pass = pass ? { at: pass.at as string, ...(JSON.parse(pass.data) as Record<string, unknown>) } : null;
      const waiting = { count: got.length, oldest_at: got.length ? iso(oldest!.at) : null, oldest_cause: (oldest?.cause as string | undefined) ?? null, oldest_unheld_at: iso(oldestUnheld?.at), reasons, last_pass };
      const last_started_at = iso(rows("SELECT MAX(at) AS at FROM jobs WHERE state != 'admitted' AND pid > 0")[0]?.at);
      return { running, capacity: capacity(), recent, latest: [...latest].slice(0, 200).map(([task, state]) => ({ task, state })), queued, parked, failing, waiting, last_started_at };
    },
    metrics(now = Date.now()) {
      // Counted in SQL over the integer columns alone: no job row is materialised per scrape. A duration is a job that has ended (ms).
      // A session job is deadline-free (jobs.ts) and lives until it is stopped, so its age is no sign of trouble: it is counted in
      // the session gauge alone, never in the oldest-job series the JobOverlong alert reads.
      const bucket = BUCKETS.filter((b) => b !== Infinity).map((b, i) => `COALESCE(SUM(d <= ${b * 1000}), 0) AS b${i}`).join(", ");
      const m = rows(`SELECT COALESCE(SUM(state = 'running'), 0) AS running,
        MIN(CASE WHEN state = 'running' AND (profile IS NULL OR profile != 'session') THEN at END) AS first,
        MIN(CASE WHEN state = 'running' AND profile = 'session' THEN at END) AS session_first,
        COUNT(d) AS n, COALESCE(SUM(d), 0) AS ms, ${bucket}
        FROM (SELECT state, at, profile, CASE WHEN state != 'running' AND ended AND at AND ended >= at THEN ended - at END AS d FROM jobs)`)[0]!;
      const out: string[] = [];
      const gauge = (name: string, help: string, v: number) => out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${v}`);
      gauge("aidenhq_kernel_jobs_running", "Jobs the kernel runs for its own agents, running now.", m.running);
      gauge("aidenhq_kernel_jobs_oldest_seconds", "How long the oldest running kernel-owned job has run.", Math.round(Math.max(0, m.first == null ? 0 : (now - m.first) / 1000)));
      gauge("aidenhq_kernel_session_oldest_seconds", "How long the oldest running session job has run.", Math.round(Math.max(0, m.session_first == null ? 0 : (now - m.session_first) / 1000)));
      out.push("# HELP aidenhq_kernel_jobs_duration_seconds Kernel-owned job runs, start to end, over every job on record.", "# TYPE aidenhq_kernel_jobs_duration_seconds histogram");
      BUCKETS.forEach((b, i) => out.push(`aidenhq_kernel_jobs_duration_seconds_bucket{le="${b === Infinity ? "+Inf" : b}"} ${b === Infinity ? m.n : m[`b${i}`]}`));
      out.push(`aidenhq_kernel_jobs_duration_seconds_sum ${Math.round(m.ms / 1000)}`, `aidenhq_kernel_jobs_duration_seconds_count ${m.n}`);
      return out.join("\n") + "\n";
    },
  };
}
export type Work = ReturnType<typeof createWork>;
