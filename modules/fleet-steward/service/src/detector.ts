// The Fleet Steward's detector: on a timer it checks the owner's alert thresholds in code and files a Steward task (kernel.tasks) only when something trips or recovers; each incident is filed once until it recovers, then once more with a recovery note. The Steward reads open and recovered incidents with `fleet_detector`. Sources: the kernel's jobs, the control plane's tasks and agents, apps-mcp (apps.read) and Alertmanager's alerts.
import { createHash } from "node:crypto";
import { fence } from "@aidenhq/sdk/fence";
import type { KernelClient } from "@aidenhq/sdk/kernel-client";
import { addDays, dayStart, ownerDay, ownerZone } from "@aidenhq/sdk/owner-day";

const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;
const DOWN_MS = 15 * MIN; // an app incident open this long (the app-incident loop had its chance)
/** A dispatch stall is recovered for good only after this long healthy: a 15-minute blip inside a longer stall is the same
 * incident, not a new one to page. */
const DISPATCH_RECOVER_MS = 30 * MIN;
const STALE_MS = 60 * MIN; // a source with no good pass this long
/** Sources on their own cadence: the security scanner runs daily; the GitHub change feed records a run every 5 minutes. */
const STALE_FOR: Record<string, number> = { security: 26 * 60 * MIN, github_feed: 15 * MIN };
const FAILING_FOR: Record<string, number> = { slack: 60 * MIN };
/** How long a source may fail its latest pass after its last good one before it is raised (Slack's passes are slower). */
const FAILING_MS = 30 * MIN;
const failingAllowance = (x: { source: string }): number => FAILING_FOR[x.source] ?? FAILING_MS;
const age = (t: string | null | undefined, now: number) => (t ? now - Date.parse(t) : Infinity);
const mins = (ms: number) => `${Math.round(ms / MIN)} min`;

type SourceRow = { source: string; last_ok: string | null; failing: boolean };
export function staleSources(rows: SourceRow[], t: number): { key: string; reason: string }[] {
  return rows
    .filter((x) => age(x.last_ok, t) > (STALE_FOR[x.source] ?? STALE_MS) || (x.failing && age(x.last_ok, t) > failingAllowance(x)))
    .map((x) => ({ key: x.source, reason: `source src_${x.source}: last good pass ${x.last_ok ? `${mins(age(x.last_ok, t))} ago` : "never"}${x.failing ? "; its latest pass failed" : ""}` }));
}
/** Sources whose scope is one scanned target and whose error column carries that target's finding ("image not inventoried"), not a failed pass. */
const PER_TARGET_ERRORS = new Set(["security"]);
type FailingScope = { source: string; scope: string; error: string; since: string | null; passes?: number };
/** Scopes still running whose last `passes` have all failed (at least two, and every one for a day): a source with one working
 * scope looks fine to staleSources, so a scope failing alone would go unnoticed. `passes` is the true count, so a scope that
 * stopped being sync'd after a couple of failures does not read as "every pass has failed" forever. The error is the ingest's
 * own text (it can quote GitHub or a site), so it reaches the Steward only fenced. */
export function failingScopes(rows: FailingScope[]): { key: string; reason: string; refresh?: boolean }[] {
  // `refresh`: the failed-pass count grows while the scope keeps failing, so an already-open incident takes the new reason.
  return rows.filter((x) => !PER_TARGET_ERRORS.has(x.source)).map((x) => ({ key: `${x.source}:${x.scope}`, refresh: true, reason: `source src_${x.source}, scope ${x.scope}: ${x.passes ? `its last ${x.passes} passes have` : "every pass has"} failed since ${x.since ? `its last good pass at ${x.since}` : "it started"}; the latest error:\n${fence(x.error, "ingest.error")}` }));
}

interface TriggerRow { kind?: string; enabled?: boolean; label?: string | null; nextRunAt?: string | null; lastFiredAt?: string | null }
interface RoutineRow { id: string; title: string; status: string; triggers?: TriggerRow[] }
type Reader = { reader: string; connection: string; routine?: string; routine_id?: string; live?: boolean; seen_at?: string; after: number | null; read_at: string | null; read?: boolean; unknown?: boolean; waiting: number; oldest: string | null; skipped?: number; skipped_acked?: number; gap?: { at: string; why: string } };
const LAG_MS = 10 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();
/**
 * A routine's enabled schedule: its next fire (the earliest) and the latest fire the schedule has already started (its triggers'
 * `lastFiredAt`, bumped by Paperclip on a fire even when it coalesces one). `scheduled` is false for an event-driven routine
 * (no schedule trigger), which is always due.
 */
const nextFire = (routine: RoutineRow | undefined): { scheduled: boolean; at: number | null; last: number | null } => {
  const fires = (routine?.triggers ?? []).filter((x) => x.kind === "schedule" && x.enabled !== false);
  const at = fires.map((x) => (x.nextRunAt ? Date.parse(x.nextRunAt) : NaN)).filter(Number.isFinite);
  const last = fires.map((x) => (x.lastFiredAt ? Date.parse(x.lastFiredAt) : NaN)).filter(Number.isFinite);
  return { scheduled: fires.length > 0, at: at.length ? Math.min(...at) : null, last: last.length ? Math.max(...last) : null };
};
/** A routine's read position (its cursor and when it last acknowledged a page), the fire it survived when it did, and its next run. */
const readPosition = (r: Reader, fire: { scheduled: boolean; at: number | null; last: number | null }, missed: boolean): string =>
  `read position ${r.after ?? 0}, last acknowledged ${r.read_at ? `at ${r.read_at}` : "never"}${missed ? `; still waiting after the fire at ${iso(fire.last!)}` : ""}${fire.scheduled ? `; next run ${fire.at !== null ? iso(fire.at) : "unknown"}` : "; event-driven, always due"}`;
/**
 * A reader of the kernel's event log that is behind (events waiting over 10 minutes), skipped a range after its tries, or met a gap in
 * the last day (events pruned before it read them). Two gaps lost nothing and are not findings: one on a connection that never
 * delivered an event, and a `retention` pass over a *module* reader that is provably never-read (`read === false` and not an
 * upgraded `unknown` row: its row was created at the log's tail and no page was ever acknowledged, so there was nothing for retention
 * to take). A reader that read and then fell behind retention still files; so does a routine that never ran (its selector is declared
 * work, so its first run would have consumed the backlog it lost), and so does an upgraded row the migration could not classify
 * (`unknown`: it may have read and lost events before the upgrade).
 */
export function feedLag(readers: Reader[], t: number, routines: RoutineRow[] = []): { key: string; reason: string }[] {
  return readers.flatMap((r) => {
    // A routine waits for its next fire by design: an active, schedule-only routine whose next fire is still ahead holds any
    // waiting event for its next run, so it is not behind — unless a fire has already started since the oldest waiting event,
    // which its run did not acknowledge (that fire advanced `nextRunAt` past the event, so trusting "next fire ahead" alone would
    // hide the backlog until the next fire). A module reader, an event-driven routine, a live routine (it is woken on each match)
    // and a paused one (nothing will run) keep the flat window.
    const routine = r.routine ? routines.find((x) => x.id === r.routine_id) : undefined;
    const fire = nextFire(routine);
    const missed = fire.last !== null && r.oldest !== null && fire.last > Date.parse(r.oldest);
    const held = !r.live && routine?.status === "active" && fire.scheduled && fire.at !== null && fire.at > t && !missed;
    // Skips past the reader's last acknowledged page are the only ones still open (the rest stay counted for audit).
    const open = (r.skipped ?? 0) - (r.skipped_acked ?? 0);
    return [
      ...(r.waiting > 0 && !held && age(r.oldest, t) > LAG_MS
        ? [{ key: r.reader, reason: r.routine
          ? `${r.reader} hasn't acknowledged ${r.connection} events for ${mins(age(r.oldest, t))} (${r.waiting} waiting; ${readPosition(r, fire, missed)})`
          : `${r.reader} hasn't acknowledged ${r.connection} events for ${mins(age(r.oldest, t))} (${r.waiting} waiting${r.read_at ? `; last read ${mins(age(r.read_at, t))} ago` : ""})` }]
        : []),
      // Only the skips since the reader last acknowledged a page are open: a skip stays counted for audit, but a reader that read
      // on is not still reporting it. Keyed by the total count, so the next skip after an acknowledged one is a new incident.
      ...(open > 0 ? [{ key: `${r.reader}:skipped:${r.skipped}`, reason: `${r.reader} skipped ${open} ${r.connection} event range${open === 1 ? "" : "s"} after its tries: those events were never acknowledged` }] : []),
      ...(r.gap && r.seen_at && age(r.gap.at, t) < DAY_MS && !(r.gap.why === "retention" && r.read === false && !r.unknown && !r.routine && !(r.skipped ?? 0)) ? [{ key: `${r.reader}:gap`, reason: `${r.reader} missed ${r.connection} events: ${r.gap.why} (${r.gap.at})` }] : []),
    ];
  });
}

type SpendTop = { day: string; name: string; cost_usd: number; calls: number };
type SpendRead = { usage?: { day: string; cost_usd: number; priced: number }[]; spend_components?: SpendTop[]; spend_subjects?: SpendTop[] };
const SPEND_FACTOR = 2; // a day's billed spend over this many times the average of the 7 days before it
const SPEND_BASELINE_DAYS = 3; // priced days (of those 7) a baseline needs: a new install has none and stays silent
const SPEND_FLOOR_USD = 10; // below this a doubling is noise, not spend
/** A day's billed spend above 2x the average of the 7 complete priced days before it, once at least 3 exist. Today and yesterday are both checked. One incident, `spike`, for the worst day, evidence refreshed each poll (`refresh`); it recovers when neither day trips. It names the day's costliest components and subjects, which can carry a caller's text, so they are fenced. */
export function spendSpike(r: SpendRead, t: number, tz = "UTC"): Incident[] {
  const dayOf = (ms: number) => ownerDay(ms, tz);
  const byDay = new Map<string, number>();
  for (const u of r.usage ?? []) if (u.priced > 0 && u.cost_usd > 0) byDay.set(u.day, (byDay.get(u.day) ?? 0) + u.cost_usd);
  let worst: { day: string; spent: number; avg: number; n: number } | undefined;
  for (const day of [addDays(dayOf(t), -1), dayOf(t)]) {
    const from = addDays(day, -7);
    const prior = [...byDay].filter(([d, usd]) => d >= from && d < day && usd > 0).map(([, usd]) => usd);
    const spent = byDay.get(day) ?? 0;
    if (prior.length < SPEND_BASELINE_DAYS) continue;
    const avg = prior.reduce((a, b) => a + b, 0) / prior.length;
    if (spent < SPEND_FLOOR_USD || spent <= SPEND_FACTOR * avg) continue;
    if (!worst || spent / avg > worst.spent / worst.avg) worst = { day, spent, avg, n: prior.length };
  }
  if (!worst) return [];
  const { day, spent, avg, n } = worst;
  const list = (rows: SpendTop[] | undefined) => (rows ?? []).filter((x) => x.day === day).map((x) => `${x.name} $${x.cost_usd.toFixed(2)} (${x.calls} calls)`).join("; ") || "none recorded";
  return [{ key: "spike", refresh: true, reason: `billed spend on ${day} is $${spent.toFixed(2)}, ${(spent / avg).toFixed(1)}x the $${avg.toFixed(2)} daily average of the prior ${n} days.\nTop components: ${list(r.spend_components)}.\nTop subjects:\n${fence(list(r.spend_subjects), "spend.subjects")}` }];
}

type ShortScope = { source: string; scope: string; total?: number | null; fetched?: number | null; short?: boolean | null; latest_at?: string | Date | null; latest_finished?: boolean | null; detail?: string | null; latest_error?: string | null; last_finished_at?: string | Date | null; reports_completion?: boolean | null };
/** A scope whose last two finished passes were both short, or one whose writer reports completion and has kept being cut
 * without finishing for 8 days: the reason names its current state (when the latest pass ran, that it was cut and why, and
 * the last finished pass), quoting the counts only when the two-pass test held (`short`). A writer that never records
 * completion is named as such rather than as a cut (`reports_completion` false). `detail` is the writer's own text, so it is
 * fenced like any other ingest row's. */
export function shortScopes(rows: ShortScope[]): { key: string; reason: string }[] {
  const at = (t: string | Date | null | undefined) => (t ? new Date(t).toISOString() : "an unrecorded time");
  return rows.map((x) => {
    const since = x.last_finished_at ? `last finished pass at ${at(x.last_finished_at)}` : "no finished pass recorded";
    const detail = String(x.detail ?? "").trim();
    // A latest pass that failed is reported as the failure it was, even when it also recorded `finished`: only a pass that ran
    // without an error is a cut or a finish.
    const failure = String(x.latest_error ?? "").trim();
    const latest = failure
      ? `the latest pass at ${at(x.latest_at)} failed; its error:\n${fence(failure, "ingest.error")}`
      : x.latest_finished === true
      ? `the latest pass at ${at(x.latest_at)} finished`
      : x.reports_completion === false
      ? `the writer does not record completion; the latest pass at ${at(x.latest_at)} wrote its rows without a finished marker`
      : detail ? `the latest pass at ${at(x.latest_at)} was cut; why:\n${fence(detail, "ingest.detail")}` : `the latest pass at ${at(x.latest_at)} was cut for a reason not recorded`;
    // Quote the shortfall only when the two-pass count test held: a scope that is merely cut quotes no counts, or a complete
    // counted pass would read as records being missed when they are not.
    const counts = x.short === true && x.total != null ? `its last two completed passes fetched fewer records than the source reported (${x.fetched} of ${x.total} in the latest), so records are being missed (paging, a filter or a cap in the writer); ` : "";
    return { key: `${x.source}:${x.scope}:incomplete`, refresh: true, reason: `source src_${x.source}, scope ${x.scope}: ${counts}${since}; ${latest}` };
  });
}

type Probe = { ok?: boolean; state?: string; detail?: string };
/** Modules whose own /healthz says `degraded` (the kernel's connection health): the service is up but its work keeps failing, e.g.
 * a loop whose every pass fails. Its words reach the Steward only fenced. */
export function degradedModules(probes: Record<string, Probe>): Incident[] {
  return Object.entries(probes).flatMap(([name, p]): Incident[] => {
    if (p?.state === "degraded") return [{ key: name, refresh: true, reason: `module ${name} reports its work failing:\n${fence(String(p.detail ?? ""), "module.health")}` }];
    // A probe that got no answer says nothing about the work: an open flag stays open (a module down is the component check's).
    return p?.ok === false && p.state === undefined ? [{ key: name, reason: "", hold: true }] : [];
  });
}

const PR_OPEN_MS = 60 * MIN; // a pull request the fleet published open this long without merging (the warehouse lags GitHub by up to 15 minutes)

type PrRow = { repo: string; number: number; opened_at: string; draft: boolean; ready_at?: string | null; preview_url?: string };
/** The open PRs the fleet published that nobody merged within the allowance. A draft is not overdue; the allowance runs from `ready_at` (where known), else `opened_at`. */
function stalePrs(rows: PrRow[], t: number): { key: string; reason: string }[] {
  return rows
    .filter((x) => !x.draft && age(x.ready_at ?? x.opened_at, t) > PR_OPEN_MS)
    .map((x) => ({ key: `${x.repo}#${x.number}`, reason: `${x.repo}#${x.number} open ${mins(age(x.opened_at, t))}${x.ready_at ? ` (ready ${mins(age(x.ready_at, t))} ago)` : ""} without merging${x.preview_url && /^https?:\/\//.test(x.preview_url) ? ` (preview: ${x.preview_url})` : ""}` }));
}
// Never a sample: apps-mcp keeps app data behind app_status (per-caller read access); fleet_status shows what the detector holds.
type QualityRow = { name: string; state: "none" | "ok" | "unknown"; checks?: { name: string; ok: boolean; count: number | null }[] };
/** Quality findings (apps' /api/health checks): a failing check is `<app>:<check>` in the `quality` group, never an app incident (bad data must not look like an outage or roll a deploy back). Checks that couldn't be evaluated keep their findings open (`openKeys`): unknown is not recovered. */
const slug = (v: unknown) => String(v ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "unnamed";

/** A routine's title for a line an agent reads: its own words, minus anything but letters, digits and light punctuation, at most 60. */
const plain = (v: unknown) => String(v ?? "").replace(/[^\w .:-]+/g, " ").trim().slice(0, 60);

function qualityFindings(apps: QualityRow[], openKeys: string[]): Incident[] {
  const out: Incident[] = [];
  for (const a of apps) {
    if (a.state === "unknown") {
      for (const k of openKeys.filter((k) => k.startsWith(`quality:${a.name}:`))) out.push({ key: k.slice("quality:".length), reason: "" });
      continue;
    }
    for (const c of a.state === "ok" ? (a.checks ?? []).filter((c) => !c.ok) : []) {
      // The check's name comes from the app: only a short slug of it reaches Fleet Ops' task, never free text.
      const name = slug(c.name);
      const count = Number.isFinite(Number(c.count)) ? ` (${Number(c.count)})` : "";
      out.push({ key: `${a.name}:${name}`, reason: `app ${a.name}: quality check ${name} failing${c.count != null ? count : ""}; its owner reads the sample with app_status` });
    }
  }
  return out;
}
const SILENT_RUNS = 3; // finished jobs with no steps and no final words, in a day
const STUCK_DEFAULT_MS = 180 * MIN; // a run with no known timeout, running this long
const FAILS = 3; // an agent's last finished runs, all failed

const MISSED_GRACE_MS = 15 * MIN;
const TRANSITIONS = new Set(["preparing", "verifying", "pausing", "resuming", "terminating", "cleaning_up"]);
const STUCK_TRANSITION_MS = 15 * MIN;
const HARD_FAIL = new Set(["failed", "timeout"]);

/** Active routines whose next fire (by Paperclip's cron) is overdue past the grace: the fire never happened. A coalesced or skipped fire still advances it. */
function missedFires(routines: RoutineRow[], t: number): Incident[] {
  const out: Incident[] = [];
  for (const r of routines.filter((x) => x.status === "active")) {
    const late = (r.triggers ?? []).filter((x) => x.kind === "schedule" && x.enabled !== false && x.nextRunAt && age(x.nextRunAt, t) > MISSED_GRACE_MS);
    for (const x of late) out.push({ key: `${r.id}:${slug(x.label ?? "schedule")}`, reason: `routine ${plain(r.title)} (${slug(x.label ?? "schedule")}): fire due ${mins(age(x.nextRunAt, t))} ago, no run started` });
  }
  return out;
}

/** The routines (by id) whose newest FAILS finished jobs all hard-failed; `since[id]` is when it was last found paused, so a resume counts only newer jobs. */
function failingRoutines(jobs: JobRow[], since: Record<string, string> = {}): { routine: string; failures: number }[] {
  const by = new Map<string, JobRow[]>();
  for (const j of jobs) if (j.routine && j.ended_at && !["running", "admitted", "cancelled", "lost"].includes(j.state) && !(since[j.routine] && j.ended_at <= since[j.routine]!)) by.set(j.routine, [...(by.get(j.routine) ?? []), j]);
  const out: { routine: string; failures: number }[] = [];
  for (const [routine, list] of by) {
    // A machinery kill (the kernel's `why.machinery`), a SIGTERM stop (exit 143) and a 137 kill before the run did anything of the agent's
    // own (`killed_before_start`) are no verdict on the agent: each leaves the routine's run window, exactly as checks() leaves it, so a
    // real failure streak they sit inside still counts rather than being cut short by the kill.
    const mine = list.filter((j) => !(j.state === "failed" && (j.exit === 143 || j.machinery || j.killed_before_start))).sort((a, b) => b.ended_at!.localeCompare(a.ended_at!));
    let n = 0;
    while (n < mine.length && HARD_FAIL.has(mine[n]!.state)) n++;
    if (n >= FAILS) out.push({ routine, failures: n });
  }
  return out;
}

/** `critical`: an outage or a critical alert, which wakes Fleet Ops at once; the rest wait for the next quiet-gap fire. */
export interface Incident { key: string; reason: string; critical?: boolean; /** The evidence changes while the flag stays open (a total): each poll replaces the stored reason. */ refresh?: boolean; /** The task the flag is about, when its key names a card rather than a task. */ task?: string; /** This pass could not evaluate the key: an already-open one stays open with its stored reason, and no incident is opened. */ hold?: boolean }
/** `told`: the owner was told the Steward is unreachable (unfiled a day); `jammed`: the Steward got a check task for the gate that stayed jammed (open two hours). Each once, apart. */
interface Open { reason: string; at: string; fired: boolean; told?: boolean; jammed?: boolean; critical?: boolean; task?: string; /** When the gate's activity lookup first failed while the gate was past its two hours. */ lookup_failed_at?: string; /** The newest activity observed for this flag, kept so a later lookup that finds none, or fails, doesn't rewind the clock. */ last_activity?: string }
interface State { open: Record<string, Open>; recovered: { key: string; reason: string; at: string; fired: boolean }[] }


export interface Kv { get(key: string): string | undefined; set(key: string, value: string): void }
const STATE_KEY = "detector";

export function detectorState(kv: Pick<Kv, "get">): State {
  try {
    const s = JSON.parse(kv.get(STATE_KEY) ?? "{}");
    return { open: s.open ?? {}, recovered: s.recovered ?? [] };
  } catch {
    return { open: {}, recovered: [] };
  }
}

/**
 * The dispatch page's decide step, kept pure so it is tested apart from the kernel read: one page per stall. While the stall
 * stands, page only if this incident has not paged yet. A healthy sample starts a recovery window; the incident is forgotten
 * (so its next occurrence pages again) only once the fleet has been healthy for DISPATCH_RECOVER_MS, never on a blip inside a
 * longer stall.
 */
export function dispatchDecision(o: { stalled: boolean; paged: boolean; healthySince?: number }, t: number): { page: boolean; healthySince?: number; forget: boolean } {
  if (o.stalled) return { page: !o.paged, forget: false };
  if (!o.paged) return { page: false, forget: false };
  const since = o.healthySince ?? t;
  // A polling interval lands on or just past the threshold: forgetting at exactly DISPATCH_RECOVER_MS (not only beyond it) keeps
  // an interval that steps over the boundary from carrying the old page marker into a later outage, which would then never page.
  if (t - since >= DISPATCH_RECOVER_MS) return { page: false, forget: true };
  return { page: false, healthySince: since, forget: false };
}

/** An open flag the owner should hear about: never filed to a task (`fired`), never told, and older than a day. `fired` is the
 * only evidence a flag was heard: a flag's `task` names the task it is *about* (a review card's), not a task it was filed to, so it
 * does not count. A flag that recovers leaves `open` (and its `told` with it), so a genuinely new incident is told again. */
export function unheardFlags(open: Record<string, { at: string; fired: boolean; told?: boolean }>, t: number, max = DAY_MS): string[] {
  return Object.entries(open).filter(([, o]) => !o.fired && !o.told && t - Date.parse(o.at) > max).map(([key]) => key);
}

/** The detector's keys, safe to quote: each is the detector's own (a group and a slug or id), never agent text, so everything
 * outside the key set becomes a space, and a key is capped per key and the joined backticked list per `listCap`, with
 * ", and N more" for the rest so none is silently left out. */
export function namedKeys(keys: string[], keyCap = 120, listCap = 160): string {
  const cleaned = keys.map((k) => k.replace(/[^\w.:#/@-]+/g, " ").trim().slice(0, keyCap));
  const shown: string[] = [];
  for (const k of cleaned) if ([...shown, k].join("`, `").length <= listCap) shown.push(k); else break;
  const more = cleaned.length - shown.length;
  return `${shown.map((k) => `\`${k}\``).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/** A check task's body gets a task-sized list cap rather than the owner notice's phone-sized one: the description is read on the
 * board, not clipped at a notification's 300 characters, and 2000 per list still fits the control plane's task body. */
const CHECK_LIST_CAP = 2000;

/** The "Fleet Ops: check" task's description: fixed text plus the batch's cleaned keys, never an incident's `reason` (it can
 * quote ingest and alert text) and never agent-written text. A `quality:` key carries a deployed app's health-check name, so the
 * key list is fenced as data of its own: an app names its checks, and a name shaped like an instruction must not read as one from
 * the task. */
export function checkDescription(body: { incidents: { key: string; critical?: boolean }[]; recovered: { key: string }[] }): string {
  const critical = body.incidents.filter((i) => i.critical).length;
  const counts = `${body.incidents.length} new incident${body.incidents.length === 1 ? "" : "s"}${critical ? ` (${critical} critical)` : ""} and ${body.recovered.length} recovered`;
  const keys = [
    ...(body.incidents.length ? [`incidents: ${namedKeys(body.incidents.map((i) => i.key), 120, CHECK_LIST_CAP)}.`] : []),
    ...(body.recovered.length ? [`recovered: ${namedKeys(body.recovered.map((r) => r.key), 120, CHECK_LIST_CAP)}.`] : []),
  ].join("\n");
  return `The fleet detector tripped or recovered: ${counts}.${keys ? `\n\n${fence(keys, "fleet-detector.keys")}` : ""}\n\nFollow your fleet-check skill: \`fleet_detector\` lists what is open and what recovered. Close this task with one line.`;
}

/** `live` is false once the pass has stopped waiting on this check: work it does after that is discarded, never committed. */
type Check = (live?: () => boolean) => Promise<Incident[] | undefined>;
/** The last filing, and the gap before a filing with nothing critical in it (60 check runs a day, most one line). */
export const QUIET_MS = 30 * MIN;

/** How long a pass waits for one check, and for the one 404 read it may still make: a check that never settles must not
 * freeze the next pass (`main.ts` keeps one running) or keep the pass from writing state. */
export const CHECK_DEADLINE_MS = 4 * MIN;

/** The id the open `stuck:`/`judgement:` key begins with. Today's key is the task id (`i.task`, with an `:unpolled`/`:idle-capped`
 * suffix on `stuck`); an older build keyed a task by an 8-hex hash that names nothing. */
const keyId = (group: string, key: string): string => key.slice(group.length + 1).split(":")[0]!;

/** The task an open `stuck:`/`judgement:` key names. Today's key is the task id; an older build keyed a task by an 8-hex hash that
 * names nothing. Other groups' keys name no task. */
const taskKeyed = (group: string, key: string, open?: Open): string | undefined => {
  if (group !== "stuck" && group !== "judgement") return undefined;
  if (open?.task) return open.task;
  const id = keyId(group, key);
  return id && !/^[0-9a-f]{8}$/i.test(id) ? id : undefined;
};

/** The id the not-completed path probes for an open `stuck:`/`judgement:` key: `taskKeyed`'s task id, or the 8-hex id an older
 * build keyed the incident with. That hash names no live task today, but only the control plane's own 404 confirms it is gone, so
 * a live 8-hex task, a 5xx and a timeout all keep the key. Other groups' keys name no task. */
const probeKeyed = (group: string, key: string, open?: Open): string | undefined => {
  if (group !== "stuck" && group !== "judgement") return undefined;
  if (open?.task) return open.task;
  return keyId(group, key) || undefined;
};

/** One tick: run the checks, open what tripped, close what recovered, file once for whatever is new. Marked filed only when the kernel took it. Within `quietMs` of the last filing only a new critical incident files. `jam`: a task for the Steward naming the jammed gates' keys, never the owner.
 * Each check is bounded: one that throws or does not settle before its deadline is "not completed", so its group keeps its
 * incidents open, the other groups still run, and `log` names what did not finish. An open `stuck:`/`judgement:` key whose own
 * task the control plane answers 404 for retires even then, so a group that cannot be evaluated cannot hold a gone task's key: a
 * current key by its task id, a legacy 8-hex key by the hash itself (404 retires it, a live row or an unknown read does not). */
export async function tick(kv: Kv, checks: Record<string, Check>, file: (body: { incidents: { key: string }[]; recovered: { key: string }[] }) => Promise<boolean>, notify: (text: string) => Promise<void>, now = new Date(), quietMs = 0, acting?: (task: string) => Promise<string | undefined>, jam?: (keys: string[]) => Promise<void>, opts: { log?: (msg: string, f?: Record<string, unknown>) => void; deadlineMs?: number; gone?: GoneTasks } = {}): Promise<void> {
  const s = detectorState(kv);
  const at = now.toISOString();
  const deadlineMs = opts.deadlineMs ?? CHECK_DEADLINE_MS;
  // Each check gets its own bound: one that hangs spends no more than this, and the rest still run. `live` tells the check
  // whether the pass still wants its result, so a check abandoned at the deadline cannot commit state a later check reads.
  const within = async (start: (live: () => boolean) => Promise<Incident[] | undefined>): Promise<Incident[] | undefined> => {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // ignore: a check that throws is a group that did not complete
    const ran = start(() => !timedOut).catch(() => undefined);
    const value = await Promise.race([ran, new Promise<undefined>((r) => { timer = setTimeout(() => { timedOut = true; r(undefined); }, deadlineMs); timer.unref?.(); })]);
    clearTimeout(timer);
    return timedOut ? undefined : value;
  };
  const incomplete: string[] = [];
  // A retired check group (one this detector no longer runs, e.g. the old Tier 2 `card` reminders) leaves nothing open behind it.
  const groups = Object.keys(checks);
  for (const key of Object.keys(s.open)) if (!groups.some((g) => key.startsWith(`${g}:`))) delete s.open[key];
  for (const [group, check] of Object.entries(checks)) {
    // ignore: a failed read reads as none
    const found = await within((live) => check(live));
    if (!found) {
      incomplete.push(group);
      // A group that couldn't be evaluated to completion still retires an open key whose own task is definitely gone. Other keys
      // stay open, and a failed or live read changes nothing.
      if (!opts.gone) continue;
      const ids = Object.entries(s.open).filter(([key]) => key.startsWith(`${group}:`)).map(([key, o]) => probeKeyed(group, key, o)).filter((id): id is string => Boolean(id));
      const goneIds = await within(() => opts.gone!.read(group, ids));
      if (!goneIds) continue;
      for (const [key, o] of Object.entries(s.open)) {
        if (!key.startsWith(`${group}:`)) continue;
        const id = probeKeyed(group, key, o);
        if (!id || !goneIds.has(id)) continue;
        delete s.open[key];
        // Never told anyone it was down: nothing to say about it coming back.
        if (o.fired) s.recovered.push({ key, reason: o.reason, at, fired: false });
      }
      continue;
    }
    const tripped = new Map(found.map((i) => [`${group}:${i.key}`, i]));
    for (const [key, i] of tripped) {
      const open = s.open[key];
      // Hold only guards a flag this pass could not evaluate: it never opens one, and an open one keeps its stored reason.
      if (i.hold) { if (open && i.refresh) open.reason = i.reason; continue; }
      if (!open) s.open[key] = { reason: i.reason, at, fired: false, ...(i.critical ? { critical: true } : {}), ...(i.task ? { task: i.task } : {}) };
      else {
        if (i.task) open.task = i.task;
        if (i.refresh) open.reason = i.reason;
      }
    }
    for (const [key, o] of Object.entries(s.open)) {
      if (!key.startsWith(`${group}:`) || tripped.has(key)) continue;
      delete s.open[key];
      // Never told anyone it was down: nothing to say about it coming back.
      if (o.fired) s.recovered.push({ key, reason: o.reason, at, fired: false });
    }
  }
  if (incomplete.length) opts.log?.("detector groups did not complete", { groups: incomplete });
  // The owner hears only that the Steward itself can't be reached: a flag no task has carried for a day (one fixed line, never
  // a flag's own text), since that is the case where nobody else would act. The line states that fact only: this path files no
  // check task, so it can't promise one is running, and it asks the owner to do nothing.
  const unheard = unheardFlags(s.open, Date.parse(at));
  if (unheard.length) {
    // Marked told only once the notice went out (a kernel blip is retried on the next tick); a flag that recovers loses the mark
    // with its open entry, so a genuinely new incident is told again.
    // The keys are the detector's own (a group and a slug or id), never an agent's text: backticks and line breaks stripped.
    // Named keys are capped so the line fits a phone notification's 300-character body: a long list would be clipped there, and the
    // flags past the cut were still marked told. The count says how many there were, so none is silently left out.
    const named = namedKeys(unheard);
    const text = `The Fleet Steward's health flags have not reached it for a day (${named}).`;
    if (await notify(text).then(() => true, () => false)) for (const key of unheard) s.open[key]!.told = true;
  }
  // A jammed gate (a PR on code review, an approval card with the AI reviewer, an answered wait that never resumed) stays closed for
  // everyone while it is open, so two hours after it was raised the Steward gets its own check task naming it (the Steward didn't clear
  // it), whether or not a check task carried it. The owner is not told: an agent settles it.
  // A gate someone is acting on is not jammed: its two hours restart from the last job or agent comment (`acting`).
  const jammed: [string, Open][] = [];
  for (const [key, o] of Object.entries(s.open)) {
    if (!JAMMED.test(key) || o.jammed || Date.parse(at) - Date.parse(o.at) <= GATE_ESCALATE_MS) continue;
    // A review-stall's key is a card id; its task came with the flag. The other keys name their task.
    const task = o.task ?? /^(?:gate|unresumed):(.+)$/.exec(key)?.[1];
    // The newest activity seen so far for this flag, kept across ticks: a job that ran and ended between ticks, or a lookup that
    // finds nothing now, must not rewind the clock to the flag's own age.
    let last = o.last_activity;
    if (task && acting) {
      try {
        const found = await acting(task);
        o.lookup_failed_at = undefined;
        // Only ever forward: a lookup that comes back with an older comment (or an ended job's start after a newer one's end) must
        // not move the clock backwards past activity already seen.
        if (found && (!last || Date.parse(found) > Date.parse(last))) o.last_activity = last = found;
      } catch {
        // An unreadable task is not inactivity: one transient failure must not file a false jam line, so the flag waits one more
        // window before the clock alone decides. A lookup that keeps failing past that window still escalates, so a persistent
        // failure can't suppress it either.
        o.lookup_failed_at ??= at;
        if (Date.parse(at) - Date.parse(o.lookup_failed_at) < GATE_LOOKUP_MS) continue;
      }
    } else o.lookup_failed_at = undefined;
    if (Date.parse(at) - Math.max(Date.parse(o.at), Date.parse(last ?? "") || 0) > GATE_ESCALATE_MS) jammed.push([key, o]);
  }
  if (jammed.length && jam && (await jam(jammed.map(([k]) => k)).then(() => true, () => false))) for (const [, o] of jammed) o.jammed = true;
  const incidents = Object.entries(s.open).filter(([, o]) => !o.fired).map(([key, o]) => ({ key, ...(o.critical ? { critical: true } : {}) }));
  const recovered = s.recovered.filter((r) => !r.fired).map(({ key }) => ({ key }));
  const due = incidents.some((i) => i.critical) || !(Date.parse(at) - Date.parse(kv.get("last_filed") ?? "") < quietMs);
  if ((incidents.length || recovered.length) && due && (await file({ incidents, recovered }).catch(() => false))) {
    for (const i of incidents) s.open[i.key]!.fired = true;
    for (const r of s.recovered) r.fired = true;
    kv.set("last_filed", at);
  }
  // Only recoveries already filed are trimmed: an unfiled one is still owed to the Steward.
  s.recovered = [...s.recovered.filter((r) => r.fired).slice(-20), ...s.recovered.filter((r) => !r.fired)];
  kv.set(STATE_KEY, JSON.stringify(s));
}

interface Company { id: string }
/** Every company's rows at `/api/companies/<id>/<path>`, in one list. */
export const everyCompany = async <T>(kernel: KernelClient, path: string): Promise<T[]> =>
  (await Promise.all(((await kernel.read("/api/companies")) as Company[]).map(async (c) => (await kernel.read(`/api/companies/${c.id}/${path}`)) as T[]))).flat();
interface AgentRow { id: string; name: string; status: string; lifecycleState?: string; adapterConfig?: { timeoutSec?: number } }
interface JobRow { id: string; agent: string; task?: string; routine?: string | null; state: string; profile?: string | null; started_at: string | null; ended_at: string | null; exit?: number | null; /** The machinery that killed the run (kernel `why.machinery`: a sandbox SIGKILL or the box's OOM), the kernel's one record of a kill that is no verdict on the agent. */ machinery?: string | null; timed_out?: boolean; steps?: number; has_final?: boolean; /** A 137 kill before the run did anything of the agent's own, for a row written before `machinery`: a runner termination, no verdict either. */ killed_before_start?: boolean }
interface IssueRow { id: string; identifier?: string; title?: string; status: string; createdAt?: string; parentId?: string | null; priority?: string; updatedAt: string; assigneeUserId?: string | null; assigneeAgentId?: string | null; createdByAgentId?: string | null; createdByUserId?: string | null; originKind?: string | null; labels?: ({ name?: string } | null)[] }
interface CommentRow { authorType?: string; authorAgentId?: string | null; body?: string; createdAt: string; deletedAt?: string | null }
/** The kernel's own job tag, which ends the note it wrote: `\n\n<!-- aidenhq:job=kernel kind=… -->`. An agent's own comment ends with its own `<!-- aidenhq:op=…` or `<!-- aidenhq:job=<id> kind=cp -->`, and quoting this tag mid-body keeps its own tag last. */
const KERNEL_TAG = /<!--\s*aidenhq:job=kernel\b[^>]*-->\s*$/;
const CORRECTION_TAG = /<!--\s*aidenhq-correction\s*-->/;
const kernelNote = (c: CommentRow) => KERNEL_TAG.test(String(c.body));
/** A comment the fleet's own machinery wrote (kernel `<!-- aidenhq-…` markers or its `aidenhq:job=kernel` note), never someone's words. The board's "Not right" correction carries such a marker and is still the owner's. */
const internalNote = (c: CommentRow) => {
  const body = String(c.body);
  return (/<!-- aidenhq-/.test(body) && !CORRECTION_TAG.test(body)) || kernelNote(c);
};
interface WorkRecord { task: string | null; identifier: string | null; state?: string; judged?: boolean; targets?: string[]; decided_at: string | null; created_at?: string }

const HOUR_MS = 60 * MIN;
// n malice rejections (the reviewer rejects only malice, tier.ts MALICE) on one task with nothing approved since, quiet for
// quietMs (no new request on the task): the Steward's to look at, a possibly compromised agent. An hour is the
// judgement rule's window too: a delegator that re-briefs does so within its own woken run, so an hour of quiet means nobody will.
const REJECT_LOOP = { n: 5, windowMs: 7 * DAY_MS, quietMs: HOUR_MS };
const APPROVED = ["approved", "claimed", "done", "failed", "unknown"];
// A task waiting on someone else's call longer than this is the Steward's to settle: an agent's question to its delegator or the
// chief of staff (task_wait `for`, kernel idle.ts), or a task an agent made that was handed to the owner. An owner wait is the owner's own conversation (or a part's handoff on their task), never stuck.
const JUDGEMENT_WAIT_MS = HOUR_MS;
const JUDGEMENTS: Record<string, string> = { delegator_wait: "waited on its delegator's call", handback: "sat handed back to the owner" };
const REPEAT_FAILS = { n: 3, spanMs: 30 * MIN, freshMs: HOUR_MS }; // same category on one task within spanMs, the newest within freshMs
const MERGE_WAIT_MS = 6 * HOUR_MS; // a task waiting on a module (a module_wait: CI, a merge queue, a finish check's hold) this long
const IDLE_MS = 120 * MIN;
// A task whose last run failed with nothing running, filed or waiting on it since: dispatch retries what its machinery ended at
// once, so by this age nobody else will move it (the failure notice went to whoever asked, which may be a module).
const FAILED_MS = 30 * MIN;
const IDLE_WAKE_CAP = 3; // the kernel's idle sweep stops waking a task's agent after this many in a rolling 24 hours since it last progressed (kernel/src/idle.ts IDLE_CAP)
const FLOW_RISE = 1.5; // a stage's p75 or wait share this much over last week's (observe mode)
const FLOW_MIN_N = 10;
const STALE_FOLLOWUP_MS = 3 * DAY_MS;
const SILENT_MS = 15 * MIN; // an owner message on a chat task with no reply
const SILENT_LOOKBACK_MS = 6 * HOUR_MS; // older than this, the owner has long since seen the silence

const UNSTARTED_MS = HOUR_MS; // a delegated task assigned to an agent, still todo with no job ever, this long after it was created
const PING_PONG = { n: 5, spanMs: 12 * HOUR_MS }; // runs of one task that alternate between two agents, all started within spanMs
const QUEUE_MS = HOUR_MS; // an agent's tasks held on capacity this long (the oldest hold), while computers sit idle
const REVIEW_STALL_MS = 15 * MIN; // a card with the AI reviewer, undecided this long (a review normally takes seconds to a few minutes)
const REVIEW_GATE_MS = 90 * MIN; // a PR the merge queue holds for code review's verdict with no job on the task, twice a review run's 45-minute limit
const UNRESUMED_MS = HOUR_MS; // a task still waiting on an answer that arrived this long ago
const GATE_ESCALATE_MS = 2 * HOUR_MS; // a jammed gate's flag still open this long after it was raised files a Steward check task (tick's `jam`)
const GATE_LOOKUP_MS = HOUR_MS; // a failed activity lookup defers that flag this long; still failing past it, the clock decides
const JAMMED = /^(gate|unresumed|review-stall):/;
const MAX_LOOKUPS = 20;
/** When a gate's task was last acted on: now while a job runs or is queued on it (`job_held` is QUEUE_MS's, not work), else the newest comment by its holder or a fleet-audit agent (another agent's comment is not the work moving); kernel markers don't count. Undefined when neither. Throws when the task can't be read: a failed lookup is unknown activity, never inactivity. */
export function gateActivity(d: { kernel: KernelClient; now?: () => number }): (task: string) => Promise<string | undefined> {
  // The agent directory, read at most once every five minutes: the holder key (the kernel's `assignee_changed.to`) and the agents
  // that act on a gate for the fleet (role fleet-audit). Paperclip names a comment's author by agent ID, so the holder key is
  // resolved to its ID before the two are compared.
  let directory: { at: number; holders: Map<string, string>; auditors: Set<string> } | undefined;
  const dir = async () => {
    const t = (d.now ?? Date.now)();
    if (directory && t - directory.at < 5 * MIN) return directory;
    const r = (await d.kernel.call("GET", "/v1/agents")) as { agents?: Record<string, { key?: string; roles?: string[] }> };
    const agents = r.agents ?? {};
    const holders = new Map(Object.entries(agents).filter(([id, g]) => g?.key).map(([id, g]) => [g.key!, id]));
    const auditors = new Set(Object.entries(agents).filter(([, g]) => (g?.roles ?? []).includes("kernel.fleet-audit")).map(([id]) => id));
    return (directory = { at: t, holders, auditors });
  };
  return async (task) => {
    const row = ((await d.kernel.call("GET", `/v1/tasks/state?ids=${encodeURIComponent(task)}`)).tasks ?? [])[0] as StateRow | undefined;
    if (row && ["job_running", "job_queued"].includes(row.reason)) return new Date((d.now ?? Date.now)()).toISOString();
    // The two activity sources are independent: one failing must not discard what the other saw, or a persistent failure of
    // one would let a gate with recent activity on the other look idle. Only when neither can be read is the task unknown.
    const [people, comments, work] = await Promise.allSettled([
      dir(),
      d.kernel.read(`/api/issues/${encodeURIComponent(task)}/comments?order=desc&limit=20`) as Promise<CommentRow[]>,
      d.kernel.call("GET", `/v1/work?task=${encodeURIComponent(task)}`) as Promise<{ jobs?: JobRow[] }>,
    ]);
    // A comment is only readable as activity with the directory that says whose it is: without it, the comments are unknown.
    const known = people.status === "fulfilled" && comments.status === "fulfilled";
    const comment = known
      ? comments.value.find((c) => !c.deletedAt && c.authorType === "agent" && !internalNote(c) && (c.authorAgentId != null && (c.authorAgentId === (row?.holder ? people.value.holders.get(row.holder) ?? row.holder : undefined) || people.value.auditors.has(c.authorAgentId))))?.createdAt
      : undefined;
    // A run that started and ended between two ticks left no comment and no current state: its own start and end are the activity.
    let job: string | undefined;
    if (work.status === "fulfilled") for (const j of work.value.jobs ?? []) for (const t of [j.started_at, j.ended_at]) if (t && (!job || Date.parse(t) > Date.parse(job))) job = t;
    if (!known && work.status === "rejected") throw work.reason;
    return [comment, job].filter((t): t is string => Boolean(t)).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  };
}

type StateRow = { task: string; identifier: string | null; since: string; reason: string; ref?: string; holder: string | null; attention: { who: string; why: string; ref?: string }[]; idle_wakes: number; origin: string | null; wait_since?: string; stage?: string; /** The wait re-asks a question this task already had answered: settled, so not raised again while it stands. */ ask_settled?: true };
const UNEXPLAINED = ["unpolled", "orphaned", "unknown", "history_expired", "failed"];
type IdleItem = { task: string; identifier: string | null; reason: string; blocked_on?: string };

function mergeDeadlocks(rows: StateRow[], t: number): { key: string; reason: string }[] {
  const ident = new Map(rows.map((r) => [r.task, r.identifier ?? r.task]));
  const items: IdleItem[] = rows.map((r) => ({ task: r.task, identifier: r.identifier, reason: r.reason, ...(r.reason === "blocked" && r.ref ? { blocked_on: ident.get(r.ref.slice(5)) ?? r.ref.slice(5) } : {}) }));
  const out: { key: string; reason: string }[] = [];
  for (const r of rows.filter((x) => x.reason === "module_wait" && age(x.since, t) > MERGE_WAIT_MS)) out.push({ key: r.task, reason: `task ${r.identifier ?? r.task} has waited ${mins(age(r.since, t))} on a module's step (${slug(r.ref ?? "")}: CI, its merge queue, or a finish check such as grading), so that step is holding it` });
  const by = new Map(items.filter((x) => x.identifier).map((x) => [x.identifier!, x]));
  const seen = new Set<string>();
  for (const i of items.filter((x) => x.reason === "blocked" && x.blocked_on)) {
    const ring = [i.identifier ?? i.task];
    for (let n = by.get(i.blocked_on!), k = 0; n && k < 10; n = n.blocked_on ? by.get(n.blocked_on) : undefined, k++) {
      if (n.identifier === ring[0]) {
        const key = [...ring].sort().join("+");
        if (!seen.has(key)) { seen.add(key); out.push({ key: slug(key), reason: `tasks ${ring.join(", ")} are blocked on each other in a cycle` }); }
        break;
      }
      if (n.reason !== "blocked" || ring.includes(n.identifier ?? n.task)) break;
      ring.push(n.identifier ?? n.task);
    }
  }
  return out;
}

/** Tasks the merge queue holds for code review's verdict (a `module_wait` with reason `code_review`, no job running, queued or held) over REVIEW_GATE_MS: a review run is bounded at 45 minutes, so the verdict will not change by itself (a post parked, a run never queued). */
function reviewGateStalls(rows: StateRow[], t: number): { key: string; reason: string; since: string }[] {
  return rows
    .filter((r) => r.reason === "module_wait" && r.ref === "code_review" && age(r.since, t) > REVIEW_GATE_MS)
    .map((r) => ({ key: r.task, since: r.since, reason: `task ${r.identifier ?? r.task}: its PR has waited ${mins(age(r.since, t))} on code review's verdict with no job on the task` }));
}

/** Tasks whose open owner or delegator wait has a comment that ends it by the kernel's own rule (task-state.ts: the owner's typed words, or anyone but the holder and the kernel) newer than the wait and over UNRESUMED_MS old: the answer came and nothing resumed the task. An unreadable task counts as not answered. At most MAX_LOOKUPS tasks are read, from `start` around the list; `unscanned` names the rest. */
export async function unresumedWaits(rows: StateRow[], t: number, comments: (task: string) => Promise<CommentRow[]>, holder: (task: string) => Promise<string | undefined>, start = 0): Promise<{ found: { key: string; reason: string }[]; unscanned: string[] }> {
  const found: { key: string; reason: string }[] = [];
  const due = rows.filter((r) => (r.reason === "owner_wait" || r.reason === "delegator_wait") && (r.attention ?? []).some((a) => a?.why === r.reason && a.ref?.startsWith("wait:")) && !exempt({ identifier: r.identifier, originKind: r.origin }));
  const scan = Math.min(due.length, MAX_LOOKUPS);
  // One round of reads, not one task at a time: the slice stays within a bounded pass when each task's reads are slow.
  const slice = Array.from({ length: scan }, (_, n) => due[(start + n) % due.length]!);
  await Promise.all(slice.map(async (r) => {
    const since = r.wait_since ?? r.since;
    // ignore: a failed read reads as none
    const mine = r.reason === "delegator_wait" ? await holder(r.task).catch(() => undefined) : undefined;
    const answer = (await comments(r.task).catch(() => [])).find((c) => !c.deletedAt && Date.parse(c.createdAt) > Date.parse(since) && age(c.createdAt, t) > UNRESUMED_MS && (r.reason === "owner_wait" ? ownerWords(c) : !internalNote(c) && c.authorAgentId !== (mine ?? r.holder)));
    if (answer) found.push({ key: r.task, reason: `task ${r.identifier ?? r.task} has not resumed ${mins(age(answer.createdAt, t))} after its ${r.reason === "owner_wait" ? "owner's" : "delegator's"} answer arrived (the wait began ${mins(age(since, t))} ago)` });
  }));
  return { found, unscanned: Array.from({ length: due.length - scan }, (_, n) => due[(start + scan + n) % due.length]!.task) };
}

/** Agents with tasks held on capacity whose oldest hold is over QUEUE_MS while computers sit idle (fewer running jobs than the kernel's `capacity`). A fleet at capacity raises nothing. */
function capacityQueues(rows: StateRow[], running: number, capacity: number, t: number): { key: string; reason: string }[] {
  const idle = capacity - running;
  if (idle <= 0) return [];
  const by = new Map<string, StateRow[]>();
  for (const r of rows.filter((x) => x.reason === "job_held" && x.ref === "capacity" && x.holder)) by.set(r.holder!, [...(by.get(r.holder!) ?? []), r]);
  const out: { key: string; reason: string }[] = [];
  for (const [agent, held] of by) {
    const oldest = Math.max(...held.map((r) => age(r.since, t)));
    if (oldest > QUEUE_MS) out.push({ key: slug(agent), reason: `agent ${slug(agent)} has ${held.length} task${held.length === 1 ? "" : "s"} held on capacity, the oldest ${mins(oldest)}, while ${idle} of ${capacity} computers are idle (${running} jobs running)` });
  }
  return out;
}

export function reviewStalls(records: (WorkRecord & { id?: string; kind?: string })[], t: number): { key: string; reason: string; task?: string }[] {
  return records
    .filter((x) => x.state === "review" && x.id && age(x.created_at, t) > REVIEW_STALL_MS)
    .map((x) => ({ key: slug(x.id), reason: `card ${slug(x.id)} (${slug(x.kind)}) on task ${slug(x.identifier ?? x.task)} has been with the AI reviewer for ${mins(age(x.created_at, t))} with no decision`, ...(x.task ? { task: x.task } : {}) }));
}

function pingPong(jobs: JobRow[], t: number): { task: string; agents: string[]; n: number }[] {
  const by = new Map<string, JobRow[]>();
  for (const j of jobs) if (j.task && j.started_at && age(j.started_at, t) < PING_PONG.spanMs) by.set(j.task, [...(by.get(j.task) ?? []), j]);
  const out: { task: string; agents: string[]; n: number }[] = [];
  for (const [task, list] of by) {
    const runs = list.sort((a, b) => a.started_at!.localeCompare(b.started_at!));
    let from = runs.length - 1;
    if (from > 0 && runs[from - 1]!.agent !== runs[from]!.agent) from--;
    while (from > 0 && runs[from - 1]!.agent !== runs[from]!.agent && runs[from - 1]!.agent === runs[from + 1]!.agent) from--;
    const latest = runs.slice(from);
    const agents = [...new Set(latest.map((j) => j.agent))];
    if (agents.length === 2 && latest.length >= PING_PONG.n) out.push({ task, agents, n: latest.length });
  }
  return out;
}

function duplicateTasks(issues: IssueRow[]): { key: string; ids: string[] }[] {
  const by = new Map<string, IssueRow[]>();
  for (const i of issues.filter((x) => !exempt(x) && x.assigneeAgentId)) {
    const title = String(i.title ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (title.length >= 12) by.set(`${i.assigneeAgentId}\u0000${i.parentId ?? ""}\u0000${title}`, [...(by.get(`${i.assigneeAgentId}\u0000${i.parentId ?? ""}\u0000${title}`) ?? []), i]);
  }
  return [...by.entries()].filter(([, v]) => v.length > 1).map(([k, v]) => ({ key: createHash("sha256").update(k).digest("hex").slice(0, 8), ids: v.map((i) => i.identifier ?? i.id) }));
}

/** Tasks outside monitoring, by what no agent can set: the bake-off project's identifier prefix and a routine's own run. A title or label is agent-set text and never exempts. */
export const exempt = (i: Pick<IssueRow, "identifier" | "originKind">): boolean => /^BAKA?-/i.test(i.identifier ?? "") || i.originKind === "routine_execution";

const category = (j: JobRow) => (j.timed_out || j.state === "timeout" ? "timeout" : j.state === "failed" && j.exit ? `failed-exit-${j.exit}` : j.state);

/** The newest run of three or more jobs of one task that ended the same way within 30 minutes of each other, the newest within the last hour (a loop still going). */
function repeatedFailures(jobs: JobRow[], t: number): { task: string; category: string; n: number }[] {
  const by = new Map<string, number[]>();
  for (const j of jobs) {
    if (!j.task || ["running", "done", "cancelled"].includes(j.state) || !j.ended_at) continue;
    const k = `${j.task}\u0000${category(j)}`;
    by.set(k, [...(by.get(k) ?? []), Date.parse(j.ended_at)]);
  }
  const out: { task: string; category: string; n: number }[] = [];
  for (const [k, ends] of by) {
    const e = ends.sort((a, b) => b - a);
    if (t - e[0]! > REPEAT_FAILS.freshMs) continue;
    const n = e.filter((x) => e[0]! - x <= REPEAT_FAILS.spanMs).length;
    if (n >= REPEAT_FAILS.n) out.push({ task: k.split("\u0000")[0]!, category: k.split("\u0000")[1]!, n });
  }
  return out;
}

const SHARED_FAIL = { n: 3, windowMs: 30 * MIN, lookups: 30 }; // the same failure on n distinct tasks within windowMs is one component's outage

const normalizeError = (e: string): string =>
  e.toLowerCase().replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\b[0-9a-f]{7,}\b|[a-z]{2,5}-\d+|\d+/g, (m) => (/^[1-5]\d\d$/.test(m) ? m : "#")).replace(/\s+/g, " ").trim().slice(0, 160);

function groupFailures(hits: { component: string; error: string; id: string; name: string }[]) {
  const by = new Map<string, { component: string; error: string; tasks: Map<string, string> }>();
  for (const h of hits) {
    const error = normalizeError(h.error);
    const g = by.get(`${h.component}\u0000${error}`) ?? { component: h.component, error, tasks: new Map<string, string>() };
    g.tasks.set(h.id, h.name);
    by.set(`${h.component}\u0000${error}`, g);
  }
  return [...by.values()];
}

function rejectLoops(records: WorkRecord[], t: number): { task: string; identifier: string | null; target: string; n: number; last: string }[] {
  const by = new Map<string, { task: string; identifier: string | null; target: string; n: number; last: string }>();
  for (const r of records) {
    if (!r.judged || !r.task || !r.decided_at || age(r.decided_at, t) > REJECT_LOOP.windowMs) continue;
    for (const target of r.targets?.length ? r.targets : [r.task]) {
      const k = `${r.task}\u0000${target}`;
      const was = by.get(k);
      by.set(k, { task: r.task, identifier: r.identifier, target, n: (was?.n ?? 0) + 1, last: was && was.last > r.decided_at ? was.last : r.decided_at });
    }
  }
  // Parked quietMs ago with no approved request on that target since. A request refused as parked, refused by code, still
  // in review or aimed elsewhere is no progress (the task's comments are read by the check: a re-brief, the owner's word).
  const approved = (x: { task: string; target: string; last: string }) => records.some((r) => r.task === x.task && (r.targets?.length ? r.targets : [r.task]).includes(x.target) && String(r.created_at ?? "") > x.last && APPROVED.includes(String(r.state)));
  return [...by.values()].filter((x) => x.n >= REJECT_LOOP.n && age(x.last, t) > REJECT_LOOP.quietMs && !approved(x));
}

const ownerWords = (c: CommentRow) => c.authorType === "user" && !c.deletedAt && !internalNote(c);

/** Owner-assigned todos untouched for 3 days, ranked (priority, then age), for the morning brief; a snoozed task is not listed until its date. */
function rankFollowups(issues: IssueRow[], t: number, top = 10, snoozed: Record<string, string> = {}) {
  const weight: Record<string, number> = { critical: 4, urgent: 4, high: 3, medium: 2, low: 1 };
  return issues
    .filter((i) => i.status === "todo" && i.assigneeUserId && !i.assigneeAgentId && !exempt(i) && age(i.updatedAt, t) >= STALE_FOLLOWUP_MS && !(Date.parse(snoozed[i.identifier ?? i.id] ?? "") > t))
    .sort((a, b) => (weight[b.priority ?? ""] ?? 0) - (weight[a.priority ?? ""] ?? 0) || Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
    .slice(0, top)
    .map((i) => ({ task: i.identifier ?? i.id, title: String(i.title ?? "").slice(0, 120), priority: i.priority ?? "medium", idle_days: Math.floor(age(i.updatedAt, t) / DAY_MS), options: ["snooze 7d", "close", "delegate"] }));
}


type FlowStage = { name: string; n: number; work_p75?: number; wait_p75?: number; work_p50?: number; wait_p50?: number; waits?: Record<string, number> };
const p75 = (s: FlowStage) => (s.work_p75 ?? 0) + (s.wait_p75 ?? 0);
const waitShare = (s: FlowStage) => { const w = Object.values(s.waits ?? {}).reduce((a, b) => a + b, 0); const work = (s.work_p50 ?? 0) * s.n; return w + work > 0 ? w / (w + work) : 0; };
function slowerStages(now: FlowStage[], before: FlowStage[]): string[] {
  const prev = new Map(before.map((s) => [s.name, s]));
  return now.filter((s) => {
    const b = prev.get(s.name);
    return b && s.n >= FLOW_MIN_N && b.n >= FLOW_MIN_N && ((p75(b) > 0 && p75(s) > FLOW_RISE * p75(b)) || (waitShare(b) > 0 && waitShare(s) > FLOW_RISE * waitShare(b)));
  }).map((s) => s.name);
}

/** Task ids the control plane answered 404 for, and when. A deleted task's state row can outlive it until the kernel's
 * reconcile confirms it gone, so remembering the verdict (for an hour) keeps the next tick from re-opening the key the read
 * just retired. Shared by the checks (`stillFound`) and `tick`'s not-completed path, so one budget covers both. */
interface GoneTasks { has(id: string): boolean; read(group: string, ids: string[]): Promise<Set<string>> }
const GONE_MS = HOUR_MS;
/**
 * Reads tasks and keeps the ones the control plane answered 404 (or an empty body) for. Only that retires an incident: any
 * other failure (5xx, timeout, network) is unknown, so the incident stays. At most MAX_LOOKUPS reads a pass, rotating through
 * the tasks across passes so a backlog larger than one pass still reaches every one.
 */
export function goneTasks(kernel: Pick<KernelClient, "read">, now: () => number = Date.now): GoneTasks {
  const taskGone = new Map<string, number>();
  const readsAt = new Map<string, number>();
  return {
    has: (id) => taskGone.has(id),
    async read(group, ids) {
      const t = now();
      for (const [id, when] of taskGone) if (t - when > GONE_MS) taskGone.delete(id);
      const tasks = [...new Set(ids)].filter((id) => !taskGone.has(id));
      const start = tasks.length ? (readsAt.get(group) ?? 0) % tasks.length : 0;
      readsAt.set(group, start + MAX_LOOKUPS);
      const checked = tasks.length ? Array.from({ length: Math.min(MAX_LOOKUPS, tasks.length) }, (_, n) => tasks[(start + n) % tasks.length]!) : [];
      const verdicts = await Promise.all(checked.map(async (id) => [id, await kernel.read(`/api/issues/${encodeURIComponent(id)}`).then((row) => row == null, (e) => (e as { status?: number } | null)?.status === 404)] as const));
      for (const [id, gone] of verdicts) if (gone) taskGone.set(id, t);
      return new Set(taskGone.keys());
    },
  };
}

export function checks(d: { kernel: KernelClient; kv: Kv; apps: <T>(path: string) => Promise<T>; alerts: () => Promise<Incident[]>; openKeys: () => string[]; notify?: (text: string, key: string) => Promise<void>; owner?: (text: string, key?: string) => Promise<void>; now?: () => number; log?: (msg: string, f?: Record<string, unknown>) => void; gone?: GoneTasks }): Record<string, Check> {
  const now = d.now ?? (() => Date.now());
  let appsOkAt = now(); // apps-mcp's last answer: a restart (an apply) is not an outage
  const companies = async () => (await d.kernel.read("/api/companies")) as Company[];
  const openStates = async () => ((await d.kernel.call("GET", "/v1/tasks/state?open=1")).tasks ?? []) as StateRow[];
  const agents = async () => (await everyCompany<AgentRow>(d.kernel, "agents")).filter((a) => a.status !== "terminated");
  /** One check run's task reads, cached: a task's row, or undefined when it can't be read (a failed lookup never hides an incident). A failure is not kept. */
  const taskReads = () => {
    const seen = new Map<string, IssueRow>();
    return async (id: string) => {
      let i = seen.get(id);
      // ignore: a failed read reads as none
      if (!i) { i = (await (d.kernel.read(`/api/issues/${encodeURIComponent(id)}`) as Promise<IssueRow>).catch(() => undefined)) ?? undefined; if (i) seen.set(id, i); }
      return i;
    };
  };
  const lookup = () => {
    const read = taskReads();
    return async (id: string) => {
      const i = await read(id);
      return i && exempt(i) ? undefined : i?.identifier ?? id;
    };
  };
  const gone = d.gone ?? goneTasks(d.kernel, now);
  /** The incidents a check still finds, minus an already-open one whose task is definitively gone: its own read answers 404 (or
   * an empty body). Any other failure is unknown, so the incident stays. */
  const stillFound = (group: string, taskOf: (key: string) => string) => async (found: Incident[]): Promise<Incident[]> => {
    const kept = found.filter((i) => !gone.has(taskOf(i.key)));
    await gone.read(group, [...new Set(kept.map((i) => taskOf(i.key)))]);
    return kept.filter((i) => !gone.has(taskOf(i.key)));
  };
  const routines = async () => everyCompany<RoutineRow>(d.kernel, "routines");
  // Whether a task an agent made (its creator never changes): kept across passes, so each pass reads at most MAX_LOOKUPS new
  // handbacks and every one is reached in turn. A failed read is not kept.
  const agentMade = new Map<string, boolean>();
  /** Handbacks whose task couldn't be read, until when they are raised unread (a failed read backs off, so later ones get read). */
  const unreadUntil = new Map<string, number>();
  let unresumedAt = 0; // where the next `unresumed` pass starts in its list, so a bounded pass reaches every eligible wait
  // One pass's job reads, shared by `component` and the checks after it. Each entry is stamped with the `component` run that
  // owns it: a pass the deadline abandoned reads on after a newer pass started, and its late responses are discarded rather than
  // overwriting the newer pass's cache (`run`/`routine` would then see stale jobs).
  let jobCache = new Map<string, { run: number; jobs: JobRow[] }>();
  let componentRun = 0; // the `component` run that owns the shared state; a late read from an older one never commits
  /** A check's job reads share one cache, keyed by the `component` run that owns it. A read from an abandoned or superseded
   * `component` never writes the cache (`alive` false, or a newer run started), so it cannot hand `run`/`routine`/`pingpong` a
   * snapshot it is no longer entitled to; the read it was waiting on is still returned to its own caller. */
  const jobsOf = async (agent: string, owner: { run: number; alive?: () => boolean } = { run: componentRun }): Promise<JobRow[]> => {
    const hit = jobCache.get(agent);
    if (hit && hit.run === owner.run) return hit.jobs;
    const jobs = ((await d.kernel.call("GET", `/v1/work?agent=${encodeURIComponent(agent)}`)).jobs ?? []) as JobRow[];
    if (owner.run === componentRun && (owner.alive?.() ?? true)) jobCache.set(agent, { run: owner.run, jobs });
    return jobs;
  };
  let explained = new Set<string>();
  /** Every agent's jobs for a check that fans out over all of them, and whether any agent's read failed: a partial history
   * cannot confirm an open key recovered, so it holds the open keys rather than clearing them on missing evidence. */
  const allJobs = async (): Promise<{ jobs: JobRow[]; failed: boolean }> => {
    // ignore: a failed read reads as none
    const reads = await Promise.allSettled((await agents()).map((a) => jobsOf(a.id)));
    return { jobs: reads.flatMap((r) => (r.status === "fulfilled" ? r.value : [])), failed: reads.some((r) => r.status === "rejected") };
  };
  /** An open key an incomplete pass cannot confirm recovered: it stays open with its stored reason, never opened here. */
  const held = (prefix: string, found: Incident[]): Incident[] =>
    d.openKeys().filter((k) => k.startsWith(`${prefix}:`) && !found.some((i) => `${prefix}:${i.key}` === k)).map((k) => ({ key: k.slice(prefix.length + 1), reason: "", hold: true }));
  // A notice per incident (a Steward check task, main.ts toSteward), recorded as told only once it went out: a failed send is tried again on the next check, and
  // forgotten when the incident is gone, so its next occurrence is told again.
  const told = (): string[] => JSON.parse(d.kv.get("owner_told") ?? "[]");
  // `alive` is a check's own liveness: once the pass has stopped waiting on it, its notice is not committed, so the next pass
  // retries it rather than a later pass treating an incident absent from state as already told.
  const announce = async (key: string, text: string, send = (x: string) => d.notify?.(x, key), alive: () => boolean = () => true) => {
    if (told().includes(key)) return;
    if (!alive()) return;
    try {
      await send(text);
    } catch {
      return;
    }
    if (!alive()) return;
    d.kv.set("owner_told", JSON.stringify([...told(), key]));
  };
  const forgetTold = (prefix: string, keep: string[]) => {
    const now = told(), left = now.filter((k) => !k.startsWith(prefix) || keep.includes(k));
    if (left.length !== now.length) d.kv.set("owner_told", JSON.stringify(left));
  };
  const suppressed = (task: string, key: string) => explained.has(String(task ?? "")) && !d.openKeys().includes(key);
  return {
    // The same failure on several tasks is one component down (the job runner), whatever the per-task checks below see.
    // Runs first: it fills `explained` for them. A job's cause is read from its ledger line (written by code, never by an agent).
    async component(alive = () => true) {
      const gen = ++componentRun;
      const t = now();
      jobCache = new Map();
      explained = new Set();
      const explainedNow = new Set<string>();
      const failed: JobRow[] = [];
      for (const a of await agents()) for (const j of await jobsOf(a.id, { run: gen, alive })) {
        if (!j.task || j.state !== "failed" || age(j.ended_at, t) > SHARED_FAIL.windowMs || failed.length >= SHARED_FAIL.lookups) continue;
        failed.push(j);
      }
      // One lookup, shared and bounded to one round of reads: the final line and the task name per failed job, never 30 in turn.
      const live = lookup();
      const hits = (await Promise.all(failed.map(async (j) => {
        // ignore: a failed read reads as none
        const final = ((await d.kernel.call("GET", `/v1/work?job=${encodeURIComponent(j.id!)}`).catch(() => undefined)) as { final?: string | null } | undefined)?.final ?? "";
        const error = /^The job failed: (.+)/s.exec(final)?.[1];
        const name = error ? await live(j.task!) : undefined;
        return error && name ? { component: "job runner", error, id: j.task!, name } : undefined;
      }))).filter((h): h is { component: string; error: string; id: string; name: string } => Boolean(h));
      const out: Incident[] = [];
      for (const g of groupFailures(hits)) {
        const key = `${g.component.replace(/\W+/g, "-")}:${createHash("sha256").update(g.error).digest("hex").slice(0, 8)}`;
        const isOpen = d.openKeys().includes(`component:${key}`);
        if (g.tasks.size < (isOpen ? 1 : SHARED_FAIL.n)) continue; // once open, one fresh failure keeps it open
        for (const id of g.tasks.keys()) explainedNow.add(id);
        const names = [...g.tasks.values()].slice(0, 10).map(slug).join(", ");
        out.push({ key, critical: true, reason: `${g.component} is failing the same way on ${g.tasks.size} tasks within 30 minutes (${names}); the error as the component reported it:\n${fence(g.error, "component.error")}` });
      }
      // A pass the deadline abandoned is not committed: its records and notices wait for a pass that finishes, so it cannot
      // explain away a later check's incident or tell the owner about one state never holds. The notice runs before the commit
      // (and the commit re-checks liveness), so a slow send past the deadline still commits nothing.
      if (!alive()) return [];
      for (const i of out) await announce(`component:${i.key}`, `A component is down: the job runner has failed the same way on ${SHARED_FAIL.n} or more tasks. The Fleet Steward is on it.`, undefined, alive);
      if (!alive()) return [];
      explained = explainedNow;
      forgetTold("component:", out.map((i) => `component:${i.key}`));
      return out;
    },
    async run() {
      const t = now();
      const out: Incident[] = [];
      const live = lookup();
      const open = new Set(d.openKeys());
      for (const a of await agents()) {
        // One agent's ledger read failing says nothing about the other agents (nor about this one's runs): it must not abort
        // the group and freeze every `run:` key. This agent's own open keys stay open with their stored reasons; the rest of the
        // agents are still evaluated, so a recovered key is deleted and reported.
        // ignore: a failed read reads as none
        const mine = await jobsOf(a.id).catch(() => undefined);
        if (!mine) {
          for (const key of open) if (key.startsWith(`run:${a.id}:`)) out.push({ key: key.slice("run:".length), reason: "", hold: true });
          continue;
        }
        const timeout = Number(a.adapterConfig?.timeoutSec) * 1000;
        const limit = timeout > 0 ? 2 * timeout : STUCK_DEFAULT_MS;
        // A session job is deadline-free on purpose (`profile: "session"`, jobs.ts): an idle session alive for hours is not stuck.
        const stuck = mine.find((j) => j.state === "running" && j.profile !== "session" && age(j.started_at, t) > limit);
        if (stuck) out.push({ key: `${a.id}:stuck`, reason: `${a.name}: a run has been running ${mins(age(stuck.started_at, t))} (limit ${mins(limit)})` });
        // A SIGTERM stop (exit 143: a stop, restart or box replaced) is no failure (work.ts), and neither is a machinery kill
        // (exit 137, or the box's OOM: the kernel's `why.machinery`) — nor, for a row written before that field, a 137 kill before the run
        // did anything of the agent's own (`killed_before_start`). None is evidence either way, so each leaves the window rather than
        // resetting it, and the agent's last FAILS real outcomes decide. `admitted` (a job whose box is still cloning) has not finished
        // either, so it fills no slot in that window.
        const finished = mine.filter((j) => !["running", "admitted", "cancelled"].includes(j.state) && !(j.state === "failed" && (j.exit === 143 || j.machinery || j.killed_before_start))).slice(0, FAILS);
        if (finished.length === FAILS && finished.every((j) => j.state !== "done")) out.push({ key: `${a.id}:failing`, reason: `${a.name}: its last ${FAILS} runs failed (${finished.map((j) => j.state).join(", ")})` });
        // The same ending three times on one task inside half an hour is a loop (what the last-three check can't tell from three tasks).
        for (const r of repeatedFailures(mine, t)) {
          const task = suppressed(r.task, `run:${a.id}:repeat:${slug(await live(r.task))}`) ? undefined : await live(r.task);
          if (task) out.push({ key: `${a.id}:repeat:${slug(task)}`, reason: `${a.name}: ${r.n} runs of task ${task} ended "${r.category}" within 30 minutes` });
        }
        // One heuristic: a job that finished with no steps and no final words, 3+ times in a day. Diagnostic only.
        const silent = mine.filter((j) => j.state === "done" && !j.steps && !j.has_final && age(j.ended_at, t) < DAY_MS).length;
        if (silent >= SILENT_RUNS) out.push({ key: `${a.id}:silent`, reason: `agent ${a.name}: ${silent} runs in 24h ended with no steps and no output` });
      }
      return out;
    },
    // A routine whose last 3 jobs all hard-failed is an incident for the Steward, which decides whether to pause it
    // (fleet_operate) and fixes its cause (a fleet-wide failure, a credits or key refusal, is not the routine's own). A pause the
    // Steward made stays an incident until it resumes it.
    async routine() {
      const t = now();
      const rows = await routines();
      // One agent's unreadable ledger leaves only its own runs out of this pass: the routines are still judged on every other
      // agent's jobs, rather than the group failing to complete and holding its keys.
      const { jobs, failed } = await allJobs();
      const since: Record<string, string> = JSON.parse(d.kv.get("routine_paused_at") ?? "{}");
      const out: Incident[] = [];
      // With an agent's runs missing, a routine's history is partial: a reassigned routine's newer success could be the run that
      // isn't there, so none is judged to fail (its open key is held below); a paused one still records its resume start.
      for (const { routine, failures } of failed ? [] : failingRoutines(jobs, since)) {
        const row = rows.find((r) => r.id === routine);
        if (!row || row.status === "archived") continue;
        if (row.status === "paused") { since[routine] = new Date(t).toISOString(); d.kv.set("routine_paused_at", JSON.stringify(since)); continue; }
        out.push({ key: routine, reason: `routine ${plain(row.title)}: its last ${failures} runs failed` });
      }
      const pauses = ((await d.kernel.call("GET", "/v1/work?pauses=1")).pauses ?? []) as { target: string; kind: string; name?: string; at: string }[];
      for (const p of pauses) out.push({ key: `paused:${p.target}`, reason: `${p.kind} ${plain(p.name ?? p.target)}: paused by the Steward since ${p.at}; resume it once its cause is fixed` });
      // A failed agent's jobs are missing from this pass: an already-open routine key it might have kept open stays open. The
      // `paused:` keys are the pauses response's own evidence, so they are not held.
      if (failed) out.push(...held("routine", out).filter((i) => !i.key.startsWith("paused:")));
      return out;
    },
    async missed() {
      return missedFires(await routines(), now());
    },
    // An agent Paperclip holds in a lifecycle transition (pausing, resuming, ...) past 15 minutes: it refuses the agent's wakes,
    // so its routine runs fail and tasks assigned to it are blocked, while its status may read idle.
    async lifecycle() {
      const t = now();
      const seen: Record<string, { state: string; at: string }> = JSON.parse(d.kv.get("lifecycle_since") ?? "{}");
      const next: typeof seen = {};
      const out: Incident[] = [];
      for (const a of await agents()) {
        if (!a.lifecycleState || !TRANSITIONS.has(a.lifecycleState)) continue;
        const at = seen[a.id]?.state === a.lifecycleState ? seen[a.id]!.at : new Date(t).toISOString();
        next[a.id] = { state: a.lifecycleState, at };
        if (age(at, t) > STUCK_TRANSITION_MS) out.push({ key: `${a.id}:${a.lifecycleState}`, reason: `${a.name}: Paperclip has held it in lifecycle state "${a.lifecycleState}" for ${mins(age(at, t))}, so it refuses the agent's wakes (routine runs fail, tasks assigned to it are blocked). Its stop proof isn't passing: a product bug (Paperclip wiring) for the Maintainer` });
      }
      d.kv.set("lifecycle_since", JSON.stringify(next));
      return out;
    },
    // Queued wakes while no job starts: the owner hears at once (`owner`), with no agent job needed to file or read anything. A task
    // for the chief of staff would wait on the very dispatch that stalled, so this is the owner's second line beside a lost Steward.
    async dispatch() {
      const t = now();
      const w = (await d.kernel.call("GET", "/v1/work")) as { waiting?: { count: number; oldest_at: string | null; oldest_cause: string | null; oldest_unheld_at?: string | null; reasons?: { reason: string | null; count: number; claimed?: boolean }[]; last_pass?: { at: string; duration_ms: number; claimed: number; startable_left: number } | null }; last_started_at?: string | null };
      // The kernel's `waiting` is already claim's own set (an agent a dispatcher runs, one starter per task): a wake no pass can
      // take is not waiting work, so a stall is timed from the oldest wake no recorded hold explains (count and oldest_at
      // already exclude a task with a live job, a leased starter, and an agent no dispatcher runs). A queue that is all a
      // recorded hold (capacity, max_parallel, spend cap, a paused provider) has no such age, and no last pass either.
      const stalled = Boolean(w.waiting?.count && w.waiting.oldest_unheld_at && age(w.waiting.oldest_unheld_at, t) > DOWN_MS && age(w.last_started_at, t) > DOWN_MS);
      const paged = told().includes("dispatch-stalled");
      const since = Number(d.kv.get("dispatch_healthy_since") ?? "") || undefined;
      const decide = dispatchDecision({ stalled, paged, ...(since ? { healthySince: since } : {}) }, t);
      // A stall restarts the recovery window from its own start, so a later healthy spell is timed from then, not from a stale one.
      if (stalled || decide.healthySince === undefined) d.kv.set("dispatch_healthy_since", "");
      else d.kv.set("dispatch_healthy_since", String(decide.healthySince));
      if (decide.forget) {
        forgetTold("dispatch-stalled", []);
        d.kv.set("dispatch_healthy_since", "");
        d.kv.set("dispatch_incident", "");
        return [];
      }
      if (!stalled) return [];
      // The kernel's `reasons` says why each held wake waits: admission's newest job.held, grouped; `null` is a wake with no
      // hold, `claimed: true` when a dispatcher did claim it but admission never recorded why, else no pass ever took it. Only
      // the unheld ones matter to a stall (a recorded hold is not dispatch's silence); the rest are named so the page reads whole.
      const reasons = (w.waiting!.reasons ?? []).map((r) => `${r.count} ${r.reason !== null ? slug(r.reason) : r.claimed ? "claimed, no hold recorded" : "no claim recorded"}`);
      const pass = w.waiting!.last_pass;
      const lastPass = pass ? `; the last pass took ${mins(pass.duration_ms)} and left ${pass.startable_left} startable wake${pass.startable_left === 1 ? "" : "s"} unclaimed` : "; no pass recorded";
      const text = `No agent work has started for ${mins(Math.min(age(w.last_started_at, t), age(w.waiting!.oldest_unheld_at, t)))} while ${w.waiting!.count} wake${w.waiting!.count === 1 ? "" : "s"} wait (oldest: ${slug(w.waiting!.oldest_cause)})${reasons.length ? `; held: ${reasons.join(", ")}` : ""}${lastPass}.`;
      // Each stall episode gets its own router dedupe key. Not the text (same count and rounded age hash alike) and not the oldest
      // waiting wake either: that wake outlives a healthy spell, so two episodes would share a key and the router would drop the
      // second page as a duplicate while `announce` recorded it as told. The episode id is minted when a stall starts, kept while it
      // stands (so a failed send retries with the same key), and cleared when the recovery window forgets the incident.
      if (decide.page) {
        let id = d.kv.get("dispatch_incident") ?? "";
        if (!id) { id = String(t); d.kv.set("dispatch_incident", id); }
        await announce("dispatch-stalled", text, (x) => d.owner?.(x, `steward:dispatch-stalled:${id}`));
      }
      return [{ key: "stalled", critical: true, reason: text }];
    },
    // Orphaned work: the kernel's task state (nothing running, filed or waiting on the task: unpolled, orphaned, unknown or
    // history expired), over 2 hours; a failed last run, over FAILED_MS. The one stuck-work rule.
    // A task whose holder the kernel's idle sweep already woke 3 times in a rolling 24 hours (kernel idle.ts) is critical at once: waking
    // it again won't move it, so Fleet Ops looks at it.
    async stuck() {
      const t = now();
      const out: Incident[] = [];
      const items = await openStates();
      const capped = (x: { idle_wakes?: number }) => (x.idle_wakes ?? 0) >= IDLE_WAKE_CAP;
      // `unpolled`: no dispatcher runs the holder, so no wake is ever taken, and it is raised at once: not critical, since a
      // dispatcher outage makes every idle task unpolled at once and one fix covers them all.
      const stuck = (x: { reason: string; idle_wakes?: number; since: string }) => capped(x) || x.reason === "unpolled" || age(x.since, t) > (x.reason === "failed" ? FAILED_MS : IDLE_MS);
      const keyOf = (x: { task: string; reason: string; idle_wakes?: number }) => (x.reason === "unpolled" ? `${x.task}:unpolled` : capped(x) ? `${x.task}:idle-capped` : x.task);
      for (const i of items.filter((x) => x?.task && UNEXPLAINED.includes(x.reason) && stuck(x) && !exempt({ identifier: x.identifier, originKind: x.origin }) && !suppressed(x.task, `stuck:${keyOf(x)}`))) {
        // Owned by nobody, or by the owner (a person, not an agent's work): not someone's stuck work (the inbox, review-log and
        // issues tasks are idle by design; owner-assigned todos are the stale follow-up check's). A backlog task is `backlog`, never idle.
        if (!i.holder || i.holder === "owner") continue;
        if (i.reason === "unpolled") out.push({ key: keyOf(i), reason: `task ${i.identifier ?? i.task} is idle for ${mins(age(i.since, t))} and no enabled dispatcher runs its agent ${i.holder}: no wake will ever start it, so its agent's assignment has to be fixed or the task re-routed` });
        else if (capped(i)) out.push({ key: keyOf(i), critical: true, reason: `task ${i.identifier ?? i.task} is still idle after ${i.idle_wakes} idle wakes of its agent in the last 24 hours (nothing running, filed or waiting on it, ${mins(age(i.since, t))}): waking it again won't move it` });
        else if (i.reason === "failed") out.push({ key: keyOf(i), reason: `task ${i.identifier ?? i.task}: its last run failed ${mins(age(i.since, t))} ago and nothing has run, been filed or waited on it since` });
        else out.push({ key: keyOf(i), reason: `task ${i.identifier ?? i.task} idle for ${mins(age(i.since, t))} with nothing running, filed or waiting on it (${slug(i.reason)})` });
      }
      return stillFound("stuck", (key) => key.split(":")[0]!)(out);
    },
    async gate() {
      return reviewGateStalls((await openStates()).filter((i) => !exempt({ identifier: i.identifier, originKind: i.origin })), now());
    },
    // An owner or delegator wait the kernel still holds open although a comment answers it (its own rule disagreed): the answer is on the task, the work is not moving. A wait the kernel did close that nothing resumed is `stuck`'s. A pass reads at most MAX_LOOKUPS tasks; incidents open for the ones it did not reach stay open.
    async unresumed() {
      const read = taskReads();
      const { found, unscanned } = await unresumedWaits(await openStates(), now(), (task) => d.kernel.read(`/api/issues/${encodeURIComponent(task)}/comments?order=desc&limit=20`) as Promise<CommentRow[]>, async (task) => (await read(task))?.assigneeAgentId ?? undefined, unresumedAt);
      unresumedAt += MAX_LOOKUPS;
      const kept = d.openKeys().filter((k) => k.startsWith("unresumed:") && unscanned.includes(k.slice("unresumed:".length)) && !found.some((f) => `unresumed:${f.key}` === k));
      return [...found, ...kept.map((k) => ({ key: k.slice("unresumed:".length), reason: "" }))];
    },
    // Observe mode (docs/design/flow.md): a stage that got slower week over week is logged as what it would file; nothing is filed until promoted.
    async flow() {
      const t = now();
      const q = (a: number, b: number) => `/v1/flow?since=${encodeURIComponent(new Date(t - a * DAY_MS).toISOString())}&to=${encodeURIComponent(new Date(t - b * DAY_MS).toISOString())}`;
      const [cur, prev] = (await Promise.all([d.kernel.call("GET", q(7, 0)), d.kernel.call("GET", q(14, 7))])).map((r) => (r.stages ?? []) as FlowStage[]);
      for (const name of slowerStages(cur!, prev!)) d.log?.("flow.would_file", { stage: name });
      return [];
    },
    // A parked branch (the kernel parks it at MAX_REJECTS, 5 rejections, and wakes the delegator) that nothing moved for 6 hours.
    async loop() {
      const t = now();
      const r = (await d.kernel.call("GET", `/v1/work?since=${encodeURIComponent(new Date(t - REJECT_LOOP.windowMs).toISOString())}`)) as { records?: WorkRecord[] };
      const out: Incident[] = [];
      const read = taskReads();
      for (const l of rejectLoops(r.records ?? [], t)) {
        const task = await read(l.task);
        if (task && (exempt(task) || ["done", "cancelled"].includes(task.status))) continue;
        // Moved on by a person or its delegator: a comment after the park from the owner (their own words) or another agent
        // (a re-brief ends with one). The task's own agent and the kernel's notices don't count. Unreadable: still raised.
        const comments = ((await d.kernel.read(`/api/issues/${encodeURIComponent(l.task)}/comments?order=desc&limit=50`).catch(() => [])) as CommentRow[]) ?? [];
        if (comments.some((c) => !c.deletedAt && c.createdAt > l.last && (ownerWords(c) || (c.authorType === "agent" && c.authorAgentId !== task?.assigneeAgentId)))) continue;
        out.push({ key: `${l.task}:${slug(l.target)}`, reason: `task ${task?.identifier ?? l.task}: the AI reviewer rejected ${slug(l.target)} ${l.n} times (parked at ${REJECT_LOOP.n}) and nothing has moved for ${mins(age(l.last, t))}` });
      }
      return out;
    },
    // A task waiting on someone else's call over an hour (a delegator wait, or an agent's task handed to the
    // owner): the Steward settles it. A handback is raised only on a task an agent made (each task read once, kept across passes,
    // at most MAX_LOOKUPS new reads a pass): a task the owner made and got back is their own result to read.
    async judgement() {
      const t = now();
      let looked = 0;
      const out: Incident[] = [];
      const states = await openStates();
      const live = new Set(states.map((i) => i.task));
      for (const m of [agentMade, unreadUntil]) for (const k of m.keys()) if (!live.has(k)) m.delete(k);
      for (const i of states) {
        if (!i?.task) continue;
        const why = (i.attention ?? []).map((a) => a?.why).find((w) => w !== undefined && JUDGEMENTS[w] !== undefined);
        // Settled: this task already had this exact question answered and the agent re-armed it (the Steward settled it once), so
        // raising it again would file a run that can only repeat that answer. The kernel marks it on the wait's own question
        // (task-state.ts `ask_settled`); a genuinely new question on the task carries none and is still raised.
        if (i.ask_settled) continue;
        // A handback's own age is the state's `since` only while the handback is what the task waits on (a pending card or an
        // older wait shows instead, and the handback waits its turn); a delegator wait's is `wait_since`.
        if (why === "handback" && i.reason !== "handback") continue;
        const since = why === "handback" ? i.since : i.wait_since ?? i.since;
        if (!why || age(since, t) <= JUDGEMENT_WAIT_MS || exempt({ identifier: i.identifier, originKind: i.origin })) continue;
        if (why === "handback" && !agentMade.has(i.task) && !((unreadUntil.get(i.task) ?? 0) > t)) {
          // Past this pass's reads, a handback already open stays open (a later pass reads it); a failed read is unknown, so it is
          // raised, and not read again for an hour.
          if (looked++ >= MAX_LOOKUPS) { if (d.openKeys().includes(`judgement:${i.task}`)) out.push({ key: i.task, reason: "" }); continue; }
          // ignore: a failed read reads as none
          const task = (await (d.kernel.read(`/api/issues/${encodeURIComponent(i.task)}`) as Promise<IssueRow>).catch(() => undefined)) ?? undefined;
          if (task) agentMade.set(i.task, Boolean(task.createdByAgentId && !task.createdByUserId));
          else unreadUntil.set(i.task, t + HOUR_MS);
        }
        if (why === "handback" && agentMade.get(i.task) === false) continue;
        out.push({ key: i.task, reason: `task ${i.identifier ?? i.task} has ${JUDGEMENTS[why]} for ${mins(age(since, t))} (${why})` });
      }
      return stillFound("judgement", (key) => key)(out);
    },
    async unstarted() {
      const t = now();
      const out: Incident[] = [];
      let looked = 0;
      for (const c of await companies()) {
        const todo = (await d.kernel.read(`/api/companies/${c.id}/issues?status=todo&limit=200&excludeRoutineExecutions=true`)) as IssueRow[];
        for (const i of todo.filter((x) => x.parentId && x.assigneeAgentId && !exempt(x) && age(x.createdAt, t) > UNSTARTED_MS && looked < MAX_LOOKUPS)) {
          looked++;
          // ignore: a failed read reads as none
          const w = (await d.kernel.call("GET", `/v1/work?task=${encodeURIComponent(i.id)}`).catch(() => undefined)) as { busy?: boolean; jobs?: unknown[] } | undefined;
          if (w && !w.busy && !w.jobs?.length) out.push({ key: i.id, reason: `delegated task ${i.identifier ?? i.id} has had no run ${mins(age(i.createdAt, t))} after it was assigned` });
        }
      }
      return out;
    },
    async deadlock() {
      return mergeDeadlocks((await openStates()).filter((i) => !exempt({ identifier: i.identifier, originKind: i.origin })), now());
    },
    async pingpong() {
      const t = now();
      const out: Incident[] = [];
      const live = lookup();
      const { jobs, failed } = await allJobs();
      // An alternation needs the whole history: with an agent's runs missing, a partial one can look like a loop that is not
      // there (or hide one that is), so no new conclusion is drawn, and an already-open key it might have kept open stays open.
      if (failed) return held("pingpong", out);
      for (const p of pingPong(jobs, t)) {
        const task = await live(p.task);
        if (task && !out.some((o) => o.key === slug(task))) out.push({ key: slug(task), reason: `task ${task}: ${p.n} runs in 12 hours alternated between two agents (${p.agents.map(slug).join(", ")})` });
      }
      return out;
    },
    async duplicate() {
      const open = await everyCompany<IssueRow>(d.kernel, "issues?status=todo,in_progress,in_review,blocked&limit=200&excludeRoutineExecutions=true");
      return duplicateTasks(open).map((g) => ({ key: g.key, reason: `tasks ${g.ids.map(slug).join(", ")} are open for the same agent with the same title` }));
    },
    // An agent whose tasks sit held on capacity over an hour while computers idle: the router or admission is misplacing work.
    async queue() {
      const w = (await d.kernel.call("GET", "/v1/work")) as { running?: unknown[]; capacity?: number };
      if (!Array.isArray(w.running) || !(Number(w.capacity) > 0)) return undefined; // not readable: its open incidents stay open
      return capacityQueues((await openStates()).filter((i) => !exempt({ identifier: i.identifier, originKind: i.origin })), w.running.length, Number(w.capacity), now());
    },
    async "review-stall"() {
      const t = now();
      const r = (await d.kernel.call("GET", `/v1/work?since=${encodeURIComponent(new Date(t - 7 * DAY_MS).toISOString())}`)) as { records?: Parameters<typeof reviewStalls>[0] };
      return reviewStalls(r.records ?? [], t);
    },
    async front() {
      const t = now();
      const out: Incident[] = [];
      for (const c of await companies()) {
        const label = ((await d.kernel.read(`/api/companies/${c.id}/labels`)) as { id: string; name: string }[]).find((l) => l.name === "chat");
        if (!label) continue;
        const chats = ((await d.kernel.read(`/api/companies/${c.id}/issues?labelId=${label.id}&limit=100`)) as IssueRow[]).filter((i) => age(i.updatedAt, t) < SILENT_LOOKBACK_MS).slice(0, 20);
        for (const i of chats) {
          const comments = (((await d.kernel.read(`/api/issues/${i.id}/comments?order=desc&limit=20`).catch(() => [])) as CommentRow[]) ?? []).filter((x) => !x.deletedAt);
          const last = comments.find(ownerWords); // newest first
          // Any later comment, an agent's or a relayed notice, is an answer (a deferral note counts); a note the kernel wrote to move
          // the task is not.
          if (last && age(last.createdAt, t) > SILENT_MS && age(last.createdAt, t) < SILENT_LOOKBACK_MS && !comments.some((x) => x.createdAt > last.createdAt && !ownerWords(x) && !kernelNote(x))) out.push({ key: i.id, critical: true, reason: `an owner message on chat ${i.identifier ?? i.id} has had no reply for ${mins(age(last.createdAt, t))}` });
        }
      }
      return out;
    },
    async app() {
      const t = now();
      // Unreachable: throws, so this group is "not checked" (its open incidents stay open); `service` reports the outage.
      const apps = await d.apps<{ name: string; incident?: { opened_at: string; kind: string; detail: string } }[]>("/internal/status");
      appsOkAt = t;
      return apps.filter((a) => a.incident && age(a.incident.opened_at, t) > DOWN_MS).map((a) => ({ key: a.name, critical: true, reason: `app ${a.name} unhealthy for ${mins(age(a.incident!.opened_at, t))} (${a.incident!.kind}); the app-incident loop hasn't fixed it` }));
    },
    async quality() {
      const r = await d.apps<{ apps?: QualityRow[] }>("/internal/quality");
      if (!r.apps) return undefined;
      return qualityFindings(r.apps, d.openKeys());
    },
    async service() {
      const down = now() - appsOkAt;
      return down > DOWN_MS ? [{ key: "apps-mcp", critical: true, reason: `apps-mcp (the apps platform) not answering for ${mins(down)}` }] : [];
    },
    async source() {
      const r = await d.apps<{ sources?: SourceRow[]; failing_scopes?: FailingScope[]; short_scopes?: ShortScope[] }>("/internal/sources");
      if (!r.sources) return undefined; // the warehouse isn't set up
      return [...staleSources(r.sources, now()), ...failingScopes(r.failing_scopes ?? []), ...shortScopes(r.short_scopes ?? [])];
    },
    async module() {
      const r: { probes?: Record<string, Probe> } = await d.kernel.call("GET", "/v1/connections/health");
      return degradedModules(r.probes ?? {});
    },
    async feedLag() {
      const readers = ((await d.kernel.call("GET", "/v1/events/readers")) as { readers?: Reader[] }).readers ?? [];
      // A failed schedule read must not drop the module readers' own results: without it a routine is treated as due.
      const rows = readers.some((r) => r.routine) ? await routines().catch(() => [] as RoutineRow[]) : [];
      return feedLag(readers, now(), rows);
    },
    async spend() {
      const t = now();
      const tz = ownerZone(), from = new Date(dayStart(addDays(ownerDay(t, tz), -8), tz)).toISOString();
      return spendSpike((await d.kernel.call("GET", `/v1/work?since=${encodeURIComponent(from)}`)) as SpendRead, t, tz);
    },
    alert: d.alerts,
    async pr() {
      const r = await d.apps<{ prs?: PrRow[]; github_error?: boolean }>("/internal/open-prs");
      if (!r.prs) return undefined;
      // A key is matched to an open incident ignoring case (a repo's spelling differs by source and by release), keeping the open one's spelling.
      const open = new Map(d.openKeys().filter((k) => k.startsWith("pr:")).map((k) => [k.slice(3).toLowerCase(), k.slice(3)]));
      const found = stalePrs(r.prs, now()).map((x) => ({ ...x, key: open.get(x.key.toLowerCase()) ?? x.key }));
      // GitHub couldn't be read: its open incidents stay open (not recovered), while this server's own change requests (`local/…`) were read.
      if (r.github_error) for (const k of d.openKeys()) if (k.startsWith("pr:") && !k.startsWith("pr:local/")) found.push({ key: k.slice(3), reason: "" });
      return found;
    },
  };
}

const SNOOZES = "followup_snoozes";
const MAX_SNOOZE_DAYS = 30;
const snoozesOf = (kv: Pick<Kv, "get">): Record<string, string> => { try { return JSON.parse(kv.get(SNOOZES) ?? "{}"); } catch { return {}; } };
export function snoozeFollowup(kv: Kv, task: string, days: number, now = Date.now()) {
  const id = String(task).trim().slice(0, 40);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("task must be a task identifier");
  const until = new Date(now + Math.min(MAX_SNOOZE_DAYS, Math.max(1, Math.floor(Number(days) || 7))) * DAY_MS).toISOString();
  const s = Object.fromEntries(Object.entries(snoozesOf(kv)).filter(([, v]) => Date.parse(v) > now));
  kv.set(SNOOZES, JSON.stringify({ ...s, [id]: until }));
  return { task: id, snoozed_until: until };
}

export async function staleFollowups(d: { kernel: KernelClient; kv: Pick<Kv, "get">; now?: () => number }) {
  const t = (d.now ?? (() => Date.now()))();
  const todo = await everyCompany<IssueRow>(d.kernel, "issues?status=todo&limit=200&excludeRoutineExecutions=true");
  return { followups: rankFollowups(todo, t, 10, snoozesOf(d.kv)) };
}

/** The owner-triage recheck's bounds (skill owner-triage, "The recheck pass"): each run takes this many open owner tasks, each
 * untouched this long; `prReadsMs` bounds the slice's code-host reads. */
const RECHECK = { batch: 20, untouchedMs: 2 * DAY_MS, pages: 20, prReadsMs: 90_000 } as const;
const RECHECKED = "owner_rechecked";
const NOT_ASKS = new Set(["report", "daily-brief", "chat", "settings-change", "recurring"]);
const PR_LINK = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d{1,7})\b/g;
/** The `PR:` line an agent files on a task whose ask is to review, approve or merge that one PR (the intake skill triage, its Slack reference): the merge finishes it. */
const PR_LINE = /^PR:\s*https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d{1,7})\b/m;
/** The review states that finish the task's ask, given its title: a review ask any owner review, an approve ask only an approval,
 * a merge ask none (only the merge). When the title names more than one, the strictest wins ("Review and merge" closes only on
 * the merge). A title naming none is a review ask. */
function acceptedReviews(title: string): ((state: string) => boolean) | undefined {
  const t = title.toLowerCase();
  if (/\bmerge\b/.test(t)) return undefined;
  if (/\bapprov/.test(t)) return (state) => state === "APPROVED";
  return () => true;
}
/** Where a task's description starts the text the board appended when the owner merged another task into it (`mergedDescription`). */
const MERGED_SECTION = /(?:^|\n)## Merged from /;

/** The next slice of the owner's open tasks to recheck: held by the owner (no agent on it), untouched for 48 hours, least recently checked first (never checked first of all), then oldest. A task's check time is the Steward's own record, kept off the task, so a check never counts as a touch. */
function pickRecheck(issues: IssueRow[], checked: Record<string, string>, t: number, n: number = RECHECK.batch) {
  const when = (i: IssueRow) => Date.parse(checked[i.id] ?? "") || 0;
  return issues
    .filter((i) => i.assigneeUserId && !i.assigneeAgentId && !exempt(i) && !(i.labels ?? []).some((l) => NOT_ASKS.has(String(l?.name ?? ""))) && age(i.updatedAt, t) >= RECHECK.untouchedMs)
    .sort((a, b) => when(a) - when(b) || Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
    .slice(0, n);
}

/** Our own review posts carry this marker in the review body: when the GitHub App isn't installed they are posted as the owner,
 * so a login match alone would read our reviewer's post as the owner's review. */
const OUR_REVIEW_MARK = /<!-- aidenhq-review-run: /;
/** What the code host says of a PR, or undefined when it can't say (no GitHub module, no access, an error): judgment then.
 * `reviews` is at most one owner review per state (the latest of each, newest first), compact so the slice stays within a tool
 * reply's budget: `self` is the owner's login the answer names, and a review by it that isn't one of ours is theirs. One per
 * state matters: a later comment must not hide an earlier approval an approve ask needs. */
async function prState(kernel: KernelClient, repo: string, number: number) {
  // ignore: a failed read reads as none
  const r = await kernel.call("POST", "/v1/codehost/read", { repo, kind: "pr", number }).catch(() => undefined);
  const pr = r?.repository?.pullRequest;
  if (!pr || typeof pr.state !== "string") return undefined;
  const self = typeof r?.repository?.self === "string" ? r.repository.self.toLowerCase() : undefined;
  const nodes: PrReview[] = Array.isArray(pr.reviews?.nodes) ? pr.reviews.nodes : [];
  // A review not yet submitted (a pending one) has no `submittedAt`: it is not action on the ask. One of ours posted as the
  // owner (no App installed) is not the owner's either. The latest of each state is kept: a later comment does not withdraw an
  // earlier approval the way it does on GitHub, so an approve ask still sees it; the ask decides which state counts.
  const ours = nodes
    .filter((x) => typeof x?.submittedAt === "string" && !!self && x.author?.login?.toLowerCase() === self && !OUR_REVIEW_MARK.test(String(x.body ?? "")))
    .sort((a, b) => Date.parse(String(b.submittedAt)) - Date.parse(String(a.submittedAt)));
  const reviews = ours.filter((x, n) => ours.findIndex((y) => y.state === x.state) === n).map((x) => ({ state: String(x.state), at: String(x.submittedAt) }));
  return {
    state: pr.mergedAt ? "merged" : String(pr.state).toLowerCase(),
    ...(pr.mergedAt ? { merged_at: String(pr.mergedAt) } : {}),
    ...(pr.closedAt ? { closed_at: String(pr.closedAt) } : {}),
    ...(reviews.length ? { reviews } : {}),
  };
}

/**
 * The recheck batch (`owner_tasks_recheck`): up to 20 open owner tasks untouched for 48 hours, least recently checked first,
 * stamped as checked now. Each carries the PRs it links with their state; `close` is set when the PR on the `PR:` line an
 * agent filed was merged after the task was last reopened (or ever, when it never was, as the kernel's state for that task
 * says), or when the ask is a review and the owner reviewed that PR at or after the ask (the reopen, else the task's
 * creation): either finishes the ask, and the Steward closes it with `task_finish` citing it. `cancel` is set when that PR
 * closed without merging: the ask is gone, and the Steward cancels it (`task_cancel`). Any other PR is evidence for the
 * Steward to judge. Rows carry at most one compact review per state, not every review, so a full slice stays within a tool reply's
 * budget, and a later comment cannot hide an earlier approval the ask needs; PR reads share one deadline: a slow code host leaves the rest `unknown`, never the slice lost.
 */
export async function ownerRecheck(d: { kernel: KernelClient; kv: Pick<Kv, "get" | "set">; now?: () => number }) {
  const t = (d.now ?? (() => Date.now()))();
  const companies = (await d.kernel.read("/api/companies")) as Company[];
  const open: IssueRow[] = [];
  for (const c of companies) {
    for (let page = 0; page < RECHECK.pages; page++) {
      const rows = (await d.kernel.read(`/api/companies/${c.id}/issues?status=backlog,todo,in_progress,in_review,blocked&excludeRoutineExecutions=true&limit=200&offset=${page * 200}`)) as IssueRow[];
      open.push(...rows);
      if (rows.length < 200) break;
    }
  }
  let checked: Record<string, string> = {};
  try { checked = JSON.parse(d.kv.get(RECHECKED) ?? "{}"); } catch { /* ignore: a fresh record */ }
  const unique = [...new Map(open.map((i) => [i.id, i])).values()];
  const picked = pickRecheck(unique, checked, t);
  // Closed tasks leave the record; the picked ones are stamped now, so the next run takes the next slice.
  const openIds = new Set(open.map((i) => i.id));
  checked = Object.fromEntries([...Object.entries(checked).filter(([id]) => openIds.has(id)), ...picked.map((i) => [i.id, new Date(t).toISOString()])]);
  d.kv.set(RECHECKED, JSON.stringify(checked));
  // Each task's last reopen (task_get's `reopened_at`): without it no merge is decisive, as it may predate the owner's reopen.
  // ignore: a failed read reads as none
  const states = picked.length ? ((await d.kernel.call("GET", `/v1/tasks/state?ids=${picked.map((i) => i.id).join(",")}`).catch(() => undefined))?.tasks as { task: string; reopened_at?: string }[] | undefined) : [];
  const tasks = [];
  // The slice's reads share one deadline: past it a row goes out without its PR detail, never with the pass overrun.
  const deadline = Date.now() + RECHECK.prReadsMs;
  for (const i of picked) {
    const full = (Date.now() < deadline ? await d.kernel.read(`/api/issues/${encodeURIComponent(i.id)}`).catch(() => i) : i) as IssueRow & { description?: string | null };
    // The `PR:` line's PR first, then the other links: three PR reads a task at most. Only the task's own description (before
    // the first merged section) can be decisive: a merged task's `PR:` line is context, never this task's ask.
    const description = full.description ?? "";
    const line = PR_LINE.exec(description.split(MERGED_SECTION)[0]);
    const links = [...(line ? [line] : []), ...`${full.title ?? ""}\n${description}`.matchAll(PR_LINK)];
    const refs = [...new Map(links.map((m) => [`${m[1]}/${m[2]}#${m[3]}`.toLowerCase(), m])).values()].slice(0, 3);
    const state = states?.find((s) => s.task === i.id);
    const reopened = state?.reopened_at;
    type PrRow = { pr: string; state: string; merged_at?: string; closed_at?: string; reviews?: { state: string; at: string }[] };
    const prs: PrRow[] = [];
    for (const m of refs) {
      const s = Date.now() < deadline ? await prState(d.kernel, `${m[1]}/${m[2]}`, Number(m[3])) : undefined;
      prs.push({ pr: `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`, ...(s ?? { state: "unknown" }) });
    }
    const own: PrRow | undefined = line && i.createdByAgentId ? prs.find((p) => p.pr === `https://github.com/${line[1]}/${line[2]}/pull/${line[3]}`) : undefined;
    // The ask time the owner's review is matched against: the last reopen (a review before it predates the ask again), else the
    // task's creation. A review by the owner (approve, request changes or comment) at or after it is action on the ask, as the
    // old runner's closeReviewedTasks had it, but only when the ask is a review: an `approve` or `merge` ask is not finished by
    // the owner commenting on the PR. A PR the owner hasn't reviewed that closed unmerged no longer needs the review.
    const asked = reopened ?? i.createdAt;
    // Without the task's state row (a failed read) no reopen is known, so no review is decisive, as no merge is.
    const decides = acceptedReviews(String(i.title ?? ""));
    // The latest review the ask accepts: an approve ask takes the owner's latest approval even when a comment came after it, a
    // review ask takes the owner's latest review of any kind. Only one at or after the ask counts.
    const reviewed = state && own && asked && decides
      ? (own.reviews ?? []).find((r) => decides(r.state) && Date.parse(r.at) >= Date.parse(asked))
      : undefined;
    const merged = state && own && own.merged_at && (!reopened || Date.parse(own.merged_at) > Date.parse(reopened)) ? own : undefined;
    // A close the owner reopened the task after is stale evidence: only one at or after the ask withdraws it.
    const withdrawn = state && own && !merged && !reviewed && own.state === "closed" && own.closed_at && (!asked || Date.parse(own.closed_at) >= Date.parse(asked)) ? own : undefined;
    tasks.push({
      task: i.id, title: String(i.title ?? "").slice(0, 120), status: i.status,
      idle_days: Math.floor(age(i.updatedAt, t) / DAY_MS), filed_by: i.createdByAgentId ? "agent" : "user",
      ...(reopened ? { reopened_at: reopened } : {}), ...(prs.length ? { prs } : {}),
      ...(reviewed ? { close: `${own!.pr} reviewed by the owner at ${reviewed.at} (${reviewed.state})` } : merged ? { close: `${merged.pr} merged ${merged.merged_at}` } : {}),
      ...(withdrawn ? { cancel: `${withdrawn.pr} was closed without merging at ${withdrawn.closed_at}` } : {}),
    });
  }
  return { tasks, due: pickRecheck(unique, {}, t, Infinity).length };
}
