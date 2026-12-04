// Recurring tasks: the owner's schedules are Paperclip routines. A task that repeats has one routine, "Repeats: <task>", with one cron
// trigger per line of its schedule, in the owner's timezone; Paperclip fires it and the Researcher does the run (skill recurring-reports). The board keeps only
// which routine belongs to which task, and the schedule the owner wrote (to show it again), made through the kernel's control plane.
import type { Logger } from "pino";
import { z } from "zod";
import { BadRequest } from "./board.js";
import type { Issue, Label, Paperclip, Routine } from "./paperclip.js";
import type { Recurring, Store } from "./store.js";
import type { TimeFormat } from "./clock.js";
import { legacyCron } from "./legacy-cadence.js";
import { DEFAULT_TIME, describeCron, isRefusal, parseSchedule, refusalText, scheduleSpec, type ScheduleSpec } from "@aidenhq/sdk/schedule";

export const RECURRING_LABEL = "recurring";
/** Title prefix of a board-made routine: setup (scripts/retire-agents.ts) leaves routines with it alone. */
export const ROUTINE_PREFIX = "Repeats: ";
const TRIGGER_LABEL = "repeats";
const CLOSED = new Set(["done", "cancelled"]);
const REPO = /^(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

/**
 * The structured schedule's shape (kernel/sdk/src/schedule.ts validates its values). Strict: a misspelled field is a 400 naming
 * the accepted shape, never silently dropped and replaced by the instance's zone.
 */
const SCHEDULE_SPEC = z.object({ every: z.string().optional(), between: z.tuple([z.string(), z.string()]).optional(), days: z.array(z.string()).optional(), at: z.string().optional(), crons: z.array(z.string()).optional(), timezone: z.string().optional() }).strict();

export const RecurringSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("set"),
      /** When it runs: the structured schedule the agent read from the owner's words (kernel/sdk/src/schedule.ts). */
      schedule: SCHEDULE_SPEC,
      /**
       * Display only: the phrase the owner typed in the drawer, kept so a saved repeat still reads in plain words instead of a cron
       * line. The board stores it only when it parses to exactly the spec's crons, so it can never disagree with the triggers.
       */
      words: z.string().trim().min(1).max(200).optional(),
      /** Left out: the task keeps the repositories it has (Scheduled's Change time sends only the schedule). */
      repos: z.array(z.string().trim().regex(REPO, "repos are owner/name or GitHub URLs")).max(30).optional(),
    })
    .strict(),
  z.object({ action: z.enum(["pause", "resume", "stop", "run_now"]) }).strict(),
]);

/**
 * A recurring request from chat (Aiden's `task_create` `recurring`): `owner_words` is the id of the owner's own message that asked
 * for it (checked for ownership and authenticity, its content not parsed), and `schedule` is the structured schedule the agent read
 * from those words.
 */
export const OwnerWordsSchema = z.object({
  comment_id: z.string().min(1).max(100),
  schedule: SCHEDULE_SPEC.optional(),
}).strict();

// ------------------------------------------------------------------ schedule

/** A structured schedule as cron lines and words, with its zone; or a 400 that names the accepted shape and two examples. */
export function scheduleOf(spec: ScheduleSpec, fmt: TimeFormat): { crons: string[]; words: string; english: string; timezone?: string } {
  const p = scheduleSpec(spec, fmt);
  if (isRefusal(p)) throw new BadRequest(refusalText(p));
  return p;
}

/**
 * A stored schedule in words: a row stored before the structured spec holds plain English (or a cron line) and still reads;
 * one the parser no longer reads shows as its stored cron.
 */
const wordsOf = (schedule: string, fmt: TimeFormat) => {
  const p = parseSchedule(schedule, fmt, { defaultTime: DEFAULT_TIME });
  return isRefusal(p) ? describeCron(schedule, fmt) : p.words;
};

/** One trigger per cron line: the label `repeats` when there is one (a trigger made before schedules had several), else `repeats#<n>`. */
const triggersOf = (crons: string[]) => crons.map((cron, i) => ({ cron, label: crons.length === 1 ? TRIGGER_LABEL : `${TRIGGER_LABEL}#${i + 1}` }));

/**
 * Make a routine's schedule triggers exactly these cron lines: one per line, found by label (made when missing, saved when another cron
 * or zone or disabled), and any other enabled schedule trigger disabled (Paperclip has no trigger delete). A routine's own status (paused)
 * is not touched, so a paused repeat stays paused. `save` re-saves every trigger even when unchanged: that moves its next run to the next
 * tick from now (resume).
 */
async function reconcile(pc: Paperclip, routineId: string, crons: string[], tz: string, save = false): Promise<void> {
  const have = (await pc.routine(routineId)).triggers?.filter((t) => t.kind === "schedule") ?? [];
  const want = triggersOf(crons);
  for (const w of want) {
    const t = have.find((x) => x.label === w.label);
    if (!t) await pc.request("POST", `/api/routines/${routineId}/triggers`, { kind: "schedule", label: w.label, cronExpression: w.cron, timezone: tz });
    else if (save || !t.enabled || t.cronExpression !== w.cron || t.timezone !== tz) await pc.request("PATCH", `/api/routine-triggers/${t.id}`, { cronExpression: w.cron, timezone: tz, enabled: true });
  }
  for (const t of have) if (t.enabled && t.id && !want.some((w) => w.label === t.label)) await pc.request("PATCH", `/api/routine-triggers/${t.id}`, { enabled: false });
}

/** Whether a repeat's record is a finished setup (its triggers made): a routine recorded before a failed reconcile is not, so a retry resumes it. */
export const readyKey = (issueId: string) => `recurring_ready:${issueId}`;

/** One edit per task at a time: a retry or a second tab waits for the first, so no half a schedule or second routine is left. */
const editing = new Map<string, Promise<unknown>>();
export function exclusive<T>(issueId: string, f: () => Promise<T>): Promise<T> {
  // ignore: a failed earlier edit doesn't block the next
  const run = (editing.get(issueId) ?? Promise.resolve()).catch(() => {}).then(f);
  // ignore: the map keeps only the tail; the caller gets the error
  const tail = run.catch(() => {});
  editing.set(issueId, tail);
  void tail.then(() => editing.get(issueId) === tail && editing.delete(issueId));
  return run;
}

// ------------------------------------------------------------------ view

export interface RecurringView {
  /** The schedule in words ("Mon–Fri at 8:00 AM"). */
  summary: string;
  /** The schedule as the owner wrote it. */
  schedule: string;
  repos: string[];
  paused: boolean;
  /** The zone the owner named for this task's triggers; null: the instance's zone. */
  zone: string | null;
  /** The earliest enabled trigger's next run; none when paused. */
  nextRunAt: string | null;
}

/** The earliest next run among a routine's enabled schedule triggers. */
const nextOf = (routine: Routine | undefined) =>
  (routine?.triggers ?? []).filter((t) => t.kind === "schedule" && t.enabled && t.nextRunAt).map((t) => t.nextRunAt!).sort()[0] ?? null;

export function recurringView(r: Recurring, routine: Routine | undefined, fmt: TimeFormat): RecurringView {
  const paused = routine?.status === "paused";
  return { summary: wordsOf(r.schedule, fmt), schedule: r.schedule, repos: r.repos, paused, zone: r.zone ?? null, nextRunAt: paused || routine?.status !== "active" ? null : nextOf(routine) };
}

// ------------------------------------------------------------------ changes

export interface Ctx {
  me: string;
  labels: Label[];
  /** The Researcher: its routine runs the task. */
  assistant: string | undefined;
}

const normalizeRepo = (s: string) => {
  const m = REPO.exec(s.trim())!;
  return `${m[1]}/${m[2]}`.toLowerCase();
};

export const withLabel = (issue: Issue, label: Label | undefined, on: boolean) => {
  const ids = issue.labelIds ?? (issue.labels ?? []).map((l) => l.id);
  if (!label) return undefined;
  const has = ids.includes(label.id);
  if (has === on) return undefined;
  return on ? [...ids, label.id] : ids.filter((id) => id !== label.id);
};

/** What a run is told: the task, the schedule and the repositories; the rest is in the Researcher's skill. */
function brief(issue: Issue, words: string, repos: string[], tz: string): string {
  return [
    `Recurring task ${issue.identifier} is due: ${words} (${tz}). Run time: {{timestamp}}.`,
    `Its instructions are that task's description.${repos.length ? ` GitHub repositories: ${repos.join(", ")}.` : ""}`,
    `Follow skill recurring-reports. Then close this task with one line saying what you did.`,
  ].join("\n");
}

const sameCrons = (a: string[], b: string[]) => a.length === b.length && a.every((c, i) => c === b[i]);

/** Make a task recurring, change its schedule, pause, resume, stop, or run it now. */
export function changeRecurring(pc: Paperclip, store: Store, ctx: Ctx, issue: Issue, input: z.infer<typeof RecurringSchema>, tz: string, fmt: TimeFormat, log: Logger): Promise<RecurringView | null> {
  return exclusive(issue.id, () => change(pc, store, ctx, issue, input, tz, fmt, log));
}

export async function change(pc: Paperclip, store: Store, ctx: Ctx, issue: Issue, input: z.infer<typeof RecurringSchema>, tz: string, fmt: TimeFormat, log: Logger): Promise<RecurringView | null> {
  const existing = store.recurring(issue.id);
  const label = ctx.labels.find((l) => l.name === RECURRING_LABEL);
  if (input.action === "set") {
    if (CLOSED.has(issue.status)) throw new BadRequest("this task is closed; reopen it first");
    if (issue.assigneeUserId !== ctx.me || issue.assigneeAgentId) throw new BadRequest("only your own tasks can be recurring (assign it to yourself first)");
    if (!ctx.assistant) throw new BadRequest("there is no Researcher to run it");
    const { crons, words, english, timezone } = scheduleOf(input.schedule, fmt);
    // The owner named the zone for this task's triggers, so it wins over the instance's default. An edit that leaves it out keeps the
    // repeat's own zone (changing "8am" to "9am" must not move a New York repeat onto the instance's Dubai clock).
    const zone = timezone ?? existing?.zone ?? tz;
    const keptZone = timezone ?? existing?.zone;
    // Stored as the phrase that reads back to these crons, so the drawer shows it and the owner can edit it again. The same crons keep
    // the words already stored: saving only the repositories, or a schedule the drawer sent back unchanged, must not turn a readable
    // phrase into a cron line. A cron-only spec's canonical English is the raw line (a repeat with a step, like "0 9-15/2 * * 1-5", has
    // no phrase in the parser's grammar), so the drawer sends the owner's own phrase beside it. That phrase is display only and kept
    // only when it parses to these very crons, so the words can never disagree with the triggers the board validated.
    const want = [...crons].sort().join("|");
    const readsBack = (text: string) => {
      const p = parseSchedule(text, fmt, { defaultTime: DEFAULT_TIME });
      return isRefusal(p) || [...p.crons].sort().join("|") !== want ? null : text.trim();
    };
    const readable = (input.words !== undefined ? readsBack(input.words) : null) ?? english;
    const stored = existing && sameCrons(existing.crons, crons) ? existing.schedule : readable;
    const repos = [...new Set((input.repos ?? existing?.repos ?? []).map(normalizeRepo))];
    const description = brief(issue, scheduleOf(input.schedule, "24h").words, repos, zone);
    let routineId = existing?.routineId;
    if (routineId) {
      // The routine's own status stays (a paused repeat stays paused while its schedule changes).
      await pc.request("PATCH", `/api/routines/${routineId}`, { description, assigneeAgentId: ctx.assistant });
      await reconcile(pc, routineId, crons, zone);
    } else {
      const created = await pc.request<Routine>("POST", `/api/companies/${pc.companyId}/routines`, {
        title: `${ROUTINE_PREFIX}${issue.identifier}`,
        description,
        assigneeAgentId: ctx.assistant,
        priority: issue.priority,
        status: "active",
        // One run at a time per task; a tick Paperclip lost still fires on the next one.
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "enqueue_missed_with_cap",
        variables: [],
        env: null,
      });
      routineId = created.id;
      // Recorded before the triggers: a routine the board can't archive stays known, so a retry of "set" finishes it instead of making a second.
      store.setRecurring(issue.id, { routineId, schedule: stored, crons, repos, ...(keptZone ? { zone: keptZone } : {}) });
      try {
        await reconcile(pc, routineId, crons, zone);
      } catch (err) {
        await pc.request("PATCH", `/api/routines/${routineId}`, { status: "archived" }).then(() => store.stopRecurring(issue.id), () => {});
        throw err;
      }
    }
    // The triggers are what make the repeat; only now is the record a finished setup.
    store.setRecurring(issue.id, { routineId, schedule: stored, crons, repos, ...(keptZone ? { zone: keptZone } : {}) });
    store.setMeta(readyKey(issue.id), "1");
    store.unschedule(issue.id);
    const labelIds = withLabel(issue, label, true);
    if (labelIds) await pc.updateIssue(issue.id, { labelIds });
    if (!label) log.warn("label \"recurring\" missing in Paperclip (run scripts/paperclip-setup.ts)");
    log.info({ issue: issue.identifier, schedule: words, crons, repos: repos.length }, "recurring task set");
    return recurringView(store.recurring(issue.id)!, await pc.routine(routineId), fmt);
  }
  if (!existing) throw new BadRequest("this task isn't recurring");
  const routineId = existing.routineId;
  if (input.action === "stop") {
    // Paperclip has no routine delete: an archived routine never fires again.
    await pc.request("PATCH", `/api/routines/${routineId}`, { status: "archived" });
    store.stopRecurring(issue.id);
    store.delMeta(readyKey(issue.id));
    store.move(issue.id, "triage", "top");
    const labelIds = withLabel(issue, label, false);
    if (labelIds) await pc.updateIssue(issue.id, { labelIds });
    log.info({ issue: issue.identifier }, "recurring task stopped");
    return null;
  }
  if (input.action === "pause") await pc.request("PATCH", `/api/routines/${routineId}`, { status: "paused" });
  if (input.action === "resume") {
    await pc.request("PATCH", `/api/routines/${routineId}`, { status: "active" });
    // Saving every trigger again moves its next run to the next tick from now, so a long pause doesn't replay every tick it missed.
    // The routine's own zone is kept: a schedule the owner gave a zone keeps it, not the instance's.
    await reconcile(pc, routineId, existing.crons, existing.zone ?? tz, true);
  }
  if (input.action === "run_now") {
    if (CLOSED.has(issue.status)) throw new BadRequest("this task is closed; reopen it first");
    if ((await pc.routine(routineId)).status === "paused") throw new BadRequest("this recurring task is paused; resume it first");
    await pc.request("POST", `/api/routines/${routineId}/run`, { source: "api" });
  }
  log.info({ issue: issue.identifier, action: input.action }, "recurring task changed");
  return recurringView(existing, await pc.routine(routineId), fmt);
}

// ------------------------------------------------------------------ lifecycle

/**
 * A repeating task that is closed, reassigned away from the owner or deleted stops repeating: its routine is archived and the board
 * forgets it. The one place that enforces it (main.ts runs it on a timer), whichever way the task changed.
 */
export async function reapRecurring(pc: Paperclip, store: Store, log: Logger): Promise<void> {
  const rows = [...store.allRecurring()];
  if (!rows.length) return;
  const me = await pc.me();
  for (const [issueId, r] of rows) {
    const issue = await pc.issue(issueId).catch((err: { status?: number }) => (err.status === 404 ? null : Promise.reject(err)));
    if (issue && !CLOSED.has(issue.status) && issue.assigneeUserId === me && !issue.assigneeAgentId) continue;
    await pc.request("PATCH", `/api/routines/${r.routineId}`, { status: "archived" });
    store.stopRecurring(issueId);
    log.info({ issue: issue?.identifier ?? issueId, status: issue?.status ?? "deleted" }, "recurring task ended with its task");
  }
}

// ------------------------------------------------------------------ one-time conversion

/**
 * Schedules from before routines (the board's own scheduler kept them in `recurring`): each becomes a routine through the same
 * path as "set", then the old tables go. A rule a cron line can't say is logged and dropped; a failure that may pass (Paperclip
 * unreachable) stops the conversion and the old rows stay for the next start.
 */
export async function convertLegacyRecurring(pc: Paperclip, store: Store, tz: string, log: Logger): Promise<void> {
  const rows = store.legacyRecurring();
  if (rows === undefined) return;
  if (rows.length) {
    const [me, labels, agents] = await Promise.all([pc.me(), pc.labels(), pc.agents()]);
    const ctx: Ctx = { me, labels, assistant: agents.find((a) => a.status !== "terminated" && a.metadata?.setupKey === "aidenhq:assistant")?.id };
    for (const r of rows) {
      const issue = await pc.issue(r.issueId).catch((err: { status?: number }) => (err.status === 404 ? undefined : Promise.reject(err)));
      if (!issue || CLOSED.has(issue.status)) continue;
      try {
        const month = Number(new Intl.DateTimeFormat("en-CA", { timeZone: tz, month: "numeric" }).format(new Date()));
        await changeRecurring(pc, store, ctx, issue, { action: "set", schedule: { crons: [legacyCron(r.cadence, r.time, month)] }, repos: r.repos }, tz, "24h", log);
        if (r.paused) await changeRecurring(pc, store, ctx, issue, { action: "pause" }, tz, "24h", log);
      } catch (err) {
        if (!(err instanceof BadRequest) && !String((err as Error).message).includes("can't be a schedule")) throw err;
        log.error({ issue: issue.identifier, err: (err as Error).message }, "recurring task not converted to a routine");
      }
    }
  }
  store.dropLegacyRecurring();
  log.info({ converted: rows.length }, "recurring tasks are routines now");
}
