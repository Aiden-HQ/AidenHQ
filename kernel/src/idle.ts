// No idle agent-held task: every open task an agent holds is running, finished, blocked on something named, or waiting on something
// recorded. Both halves run on the wake inbox (wakes.ts) and the kernel's task state (task-state.ts):
// - wait(): an agent's wait on its job's task (or another open task it holds) is a `work.waiting` fact plus a wake at `until` (max 7 days;
//   24 h when it names only an event), so flow names it instead of `orphaned` and the task resumes by itself. The task's next job ends the
//   wait; a new wait replaces the last. A run a notice or another's comment started ends the wait too, so its prompt says so and it must
//   re-arm with `task_wait` before ending: a comment or a notice never keeps a wait armed. A wait `for` the owner or delegator lasts until the answer wakes the task, and its `question` goes
//   once to whoever settles it (escalate.ts). The steward raises either left too long.
// - sweep(): every few minutes, an open task an agent holds that the task state reports idle (`orphaned`, `unknown`, `history_expired`;
//   `unpolled` is skipped, its wake would never be taken) for 15 minutes gets one `idle` wake for its holder, at most 3 per rolling 24 h
//   since the task last progressed; past that the Fleet Steward raises it. A task in `in_review` is its delegator's to decide: the idle
//   stretch goes once to the delegator (escalate.ts) instead of waking the holder. An owner-held task is never swept.
// - parked waits: the pinned sweep blocks any `todo`/`in_progress`/`in_review` issue whose assignee is not invokable, so a settled wait is
//   parked in `backlog` and restored once when the wait ends (`in_progress`, or `in_review` for a review task). A restore into a scanned
//   status is re-parked at once from the task's own event; the settle tick is a backstop.
// - early ends: a wait is made due now when what its typed `on` names is recorded after it: the task closes; the PR or issue reaches a
//   terminal state; or, `until: "deployed"`, the merge is deployed (`pr.deployed`, `deploy.applied`). Also when the owner moves its task
//   to todo on the board. `on` ends only an agent's own wait; an unresolved ref or an event recorded before the wait changes nothing.
import type { Api } from "./channels.ts";
import type { DatabaseSync } from "node:sqlite";
import { inTx, iso, type Log } from "./factlog.ts";
import type { Facts } from "./facts.ts";
import type { TaskStateRead } from "./task-state-read.ts";
import { httpError as fail } from "./http.ts";
import type { Wakes } from "./wakes.ts";
import { SETTLER, type AskTo, type Escalate } from "./escalate.ts";
import { CODEHOSTS } from "./codehost.ts";
import { TTL_MS } from "./records.ts";
import type { WaitOn } from "../sdk/src/task-state-types.ts";

const IDLE_AFTER_MS = 15 * 60_000;
export const IDLE_CAP = 3;
const DAY = 864e5;
const MAX_WAIT = 7 * DAY;
/** The shortest wait: a wait is never a way to wake again at once (an idle task is woken after 15 minutes anyway). */
const MIN_WAIT = 15 * 60_000;
const ZONED = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const SWEPT = new Set(["todo", "in_progress"]);
/** The idle reasons a wake could move a task out of. `history_expired` counts: its `task.created` fact is gone and it would otherwise never heal. */
const IDLE_REASONS = new Set(["orphaned", "unknown", "unpolled", "history_expired"]);
const PARKABLE = new Set(["todo", "in_progress"]);
/** What a restore treats as invokable: Paperclip's set (agent-eligibility.ts) without `error`; narrower on purpose, parking is cheap while the wait's wake is open. */
const INVOKABLE = new Set(["active", "idle", "running"]);
/** The status an ended wait goes back to. Never `todo`: that move files a status wake, a second job beside the wait's. */
const RESUMED = "in_progress";
const CLOSED = new Set(["done", "cancelled"]);
/** `on`, the one thing an agent's wait ends on (WaitOn): a PR or issue, a commit, or a task. Anything else is a timed wait (`until`). */
const REF = /^[\w.-]{1,100}\/[\w.-]{1,100}#\d{1,7}$/;
const SHA = /^[0-9a-f]{7,40}$/;
const TASK = /^[A-Za-z0-9][\w-]{0,99}$/;
const ON_FORMS = 'on is {ref: "owner/repo#N", until: "merged" | "closed" | "deployed"}, {sha: "<7 to 40 hex>", until: "merged" | "deployed"} or {task: "<identifier>"}; wait on anything else (a card, a person) with until';
/** A hold's refusal while its target has a live job: the job would carry on and release the hold at its end. */
const HOLD_LIVE = "this task already has an admitted, running or queued job: a hold now would be released by that run's end. Hold it once the run finishes.";

const MERGE_WINDOW = 30 * DAY;

type Park = { task: string; agent: string; from_status: string };
const PARK_DDL = `CREATE TABLE IF NOT EXISTS wait_parks (task TEXT PRIMARY KEY, agent TEXT NOT NULL, from_status TEXT NOT NULL, at INTEGER NOT NULL)`;
// A Fleet Steward hold on another agent's task: its release, and a row that keeps the hold off every path that would end it early
// (an unrelated dependency closing, its own queued comments and timers) until `until` or a person releases it.
const HOLD_DDL = `CREATE TABLE IF NOT EXISTS wait_holds (task TEXT PRIMARY KEY, agent TEXT NOT NULL, until INTEGER NOT NULL, at INTEGER NOT NULL)`;
type AgentRow = { id: string; companyId?: string; status?: string; lifecycleHolds?: string[]; reportsTo?: string | null };
type ParkedIssue = { id: string; status?: string; assigneeAgentId?: string | null; assigneeUserId?: string | null; companyId?: string; activeRecoveryAction?: { id: string; cause?: string; status?: string; ownerType?: string } | null; executionState?: { status?: string; currentParticipant?: { type?: string; agentId?: string } | null } | null; monitorNextCheckAt?: string | null };
/** Whether an `in_review` issue is one the pinned sweep re-blocks (a pending agent execution-review participant). Only that shape is parked: the finish gate's own `in_review`, or one carrying its monitor, must stay. */
const reviewParkable = (i: ParkedIssue) => String(i.status) === "in_review" && i.executionState?.status === "pending" && i.executionState?.currentParticipant?.type === "agent" && Boolean(i.executionState?.currentParticipant?.agentId) && !i.monitorNextCheckAt;

export function createIdle({ db, facts, state, wakes, owner, team = () => false, escalate, product = "", now = Date.now, log = () => {} }: {
  /** kernel.db: a wait's fact, its wake and its park row are one transaction. */
  db: DatabaseSync;
  facts?: Facts; state: Pick<TaskStateRead, "read">; wakes: Pick<Wakes, "open" | "parked" | "release" | "polls" | "settleOn" | "settleEach" | "mirror">;
  owner: Api;
  escalate?: Pick<Escalate, "ask" | "record" | "delegator">;
  team?: (agent: string) => boolean;
  /** The product repository (owner/name): the only repo a deploy wait can name (generations.ts writes pr.deployed for it alone). */
  product?: string;
  now?: () => number; log?: Log;
}) {
  db.exec(PARK_DDL);
  db.exec(HOLD_DDL);
  const q = (sql: string) => db.prepare(sql);
  /** Whether a task's own wait is armed: an open `wait:` wake (the one definition of "settled wait" here). */
  const armed = (task: string) => Boolean(q("SELECT 1 FROM wakes WHERE task = ? AND state = 'open' AND (key LIKE 'wait:%' OR key LIKE 'hold:%')").get(task));
  const parkOf = (task: string) => q("SELECT task, agent, from_status FROM wait_parks WHERE task = ?").get(task) as Park | undefined;
  /** The hold recorded on a task (another agent's, by the Fleet Steward): no path but its release (or a person) ends it. */
  const holdOf = (task: string) => q("SELECT agent, until FROM wait_holds WHERE task = ?").get(task) as { agent: string; until: number } | undefined;
  /** When the task's hold was placed: a status fact older than it is what happened before the hold, not a person releasing it. */
  const heldFrom = (task: string) => (q("SELECT at FROM wait_holds WHERE task = ?").get(task) as { at: number } | undefined)?.at ?? now();
  /** Whether the task already has a job admitted or running (the jobs table), or one queued and not yet ended (its newest job fact): a hold
   * would park its status while that run carries on, and the run's end would release the hold. */
  const jobLive = (task: string) => {
    try { if (q("SELECT 1 AS x FROM jobs WHERE task = ? AND state IN ('admitted', 'running') LIMIT 1").get(task)) return true; } catch { /* ignore: no jobs table (a bare idle world) */ }
    const f = q("SELECT type FROM facts WHERE task = ? AND type IN ('job.queued', 'job.started', 'job.ended') ORDER BY seq DESC LIMIT 1").get(task) as { type?: string } | undefined; // as: a one-column row of the query above (type), or none
    return f?.type === "job.queued" || f?.type === "job.started";
  };
  const remember = (task: string, agent: string, from: string) => q("INSERT INTO wait_parks (task, agent, from_status, at) VALUES (?, ?, ?, ?) ON CONFLICT(task) DO UPDATE SET agent = excluded.agent, from_status = excluded.from_status, at = excluded.at").run(task, agent, from, now());
  const forget = (task: string) => q("DELETE FROM wait_parks WHERE task = ?").run(task);
  /** Where an adopted park goes back to: the newest status recorded before the park, skipping the park's own `to: backlog` fact. */
  const adoptedFrom = (task: string) => {
    for (const r of q("SELECT data FROM facts WHERE subject = ? AND type = 'task.status_changed' ORDER BY seq DESC").all(`task:${task}`) as { data?: string }[]) {
      let to: unknown;
      try { to = (JSON.parse(String(r.data ?? "{}")) as { to?: unknown }).to; } catch { continue; }
      if (to === "backlog") continue;
      return to === "in_review" ? "in_review" : "in_progress";
    }
    return "in_progress";
  };
  const lastStatus = (task: string) => q("SELECT json_extract(data, '$.to') AS to_, at FROM facts WHERE subject = ? AND type = 'task.status_changed' ORDER BY at DESC, seq DESC LIMIT 1").get(`task:${task}`) as { to_?: string; at: string } | undefined;
  const issue = async (task: string) => {
    const r = await owner("GET", `/api/issues/${encodeURIComponent(task)}`).catch((e: Error) => ({ status: 503, json: { error: e.message } }));
    return r.status === 404 ? null : r.status === 200 ? (r.json as ParkedIssue) : undefined;
  };
  // One task's reconcile passes never overlap, so none decides from a status another pass's PATCH is about to change.
  const lanes = new Map<string, Promise<unknown>>();
  const inLane = <T>(task: string, fn: () => Promise<T>): Promise<T> => {
    const run = (lanes.get(task) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(() => {}, () => {});
    lanes.set(task, tail);
    void tail.then(() => { if (lanes.get(task) === tail) lanes.delete(task); });
    return run;
  };
  const asks = new Map<string, Promise<void>>();
  const askTurn = (task: string): Promise<() => void> => {
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const prev = asks.get(task) ?? Promise.resolve();
    const mine = prev.then(() => gate);
    asks.set(task, mine);
    return prev.then(() => () => { release(); if (asks.get(task) === mine) asks.delete(task); });
  };
  const patch = async (id: string, body: Record<string, unknown>) => {
    const r = await owner("PATCH", `/api/issues/${encodeURIComponent(id)}`, body);
    if (r.status >= 300) throw new Error(`control plane PATCH issue → ${r.status}`);
    return r.json as ParkedIssue;
  };
  /** Whether the pinned sweep would leave this agent's work alone: invokable status, no lifecycle hold, healthy org chain. A failed read counts as not invokable. */
  // One company's agent list per pass (a status change mid-pass must not be missed: the next pass reads it again).
  let agentsFor = "", agentsIn: Map<string, AgentRow> | undefined;
  const freshAgents = () => { agentsFor = ""; agentsIn = undefined; };
  const agentsOf = async (company: string) => {
    if (agentsIn && agentsFor === company) return agentsIn;
    // ignore: an unreadable agents list reads as unknown
    const l = company ? await owner("GET", `/api/companies/${encodeURIComponent(company)}/agents`).catch(() => undefined) : undefined;
    if (l?.status !== 200 || !Array.isArray(l.json)) return undefined;
    agentsFor = company; agentsIn = new Map((l.json as AgentRow[]).map((x) => [x.id, x]));
    return agentsIn;
  };
  const invokable = async (agent: string, company: string) => {
    if (!agent) return false;
    const all = await agentsOf(company);
    const a = all?.get(agent);
    if (!a || !INVOKABLE.has(String(a.status)) || a.lifecycleHolds?.length) return false;
    const seen = new Set<string>([a.id]);
    let cur: AgentRow | undefined = a;
    while (cur?.reportsTo) {
      if (seen.has(cur.reportsTo)) return false;
      seen.add(cur.reportsTo);
      const parent: AgentRow | undefined = all!.get(cur.reportsTo);
      if (!parent || (parent.companyId ?? a.companyId) !== a.companyId) return false;
      if (parent.status === "terminated") return false;
      cur = parent;
    }
    return true;
  };
  /**
   * One task's wait and its issue, reconciled:
   * - wait armed → `todo`/`in_progress` becomes `backlog` (`in_review` only in the shape the sweep acts on, reviewParkable); the row marks it the kernel's to restore once.
   * - no wait → back to where it came from (the row), only when the holder is invokable now, else it stays parked.
   * - a `blocked` task with a stale `stranded_assigned_issue` hold → resolved, re-parked if it still waits; a hold not releasable yet keeps its row.
   * Every pass re-reads the issue, writes only the transition it named and drops the row after the write, so any interruption is recovered next pass.
   */
  async function reconcileOne(i: ParkedIssue, p: Park | undefined): Promise<"parked" | "resumed" | "resolved" | undefined> {
    const task = i.id, status = String(i.status ?? "");
    // Who holds the task now, not when it was parked (the row's agent answers when the control plane reports no assignee).
    const agent = i.assigneeAgentId || p?.agent || "";
    const company = String(i.companyId ?? "");
    // A hold (another agent's task, by the Fleet Steward) parks and, on a restore, re-parks: only its own release (its wake taken)
    // or a person moving it out of backlog ends it, never a dependency, a comment or a status another path wrote.
    const hold = holdOf(task);
    if (hold) {
      const w = q("SELECT state, until FROM wakes WHERE task = ? AND key LIKE 'hold:%' ORDER BY at DESC LIMIT 1").get(task) as { state: string; until: number | null } | undefined;
      // Its own wake is the release: claimed for a run, due, or already over (`done`, `delivered`, `dropped`) before this pass saw
      // it. So is a person moving it out of backlog after the hold went on (a status fact newer than the hold's row: a move that
      // predates it, like the unblock that landed while the hold was placed, is not). A `todo`/`in_progress` with no row at all was
      // never parked by the hold, so a later move is the board's own.
      const moved = Date.parse(lastStatus(task)?.at ?? "");
      const released = !w || w.state !== "open" || w.until === null || w.until <= now()
        || (status === "todo" || status === "in_progress") && Number.isFinite(moved) && moved > heldFrom(task);
      // Over: its row goes and this pass settles the task as any wait's end does.
      if (released) {
        q("DELETE FROM wait_holds WHERE task = ?").run(task);
        // A person's move (a `todo`/`in_progress` the board wrote under the hold) is the release: its park row and its own wake go
        // with it (an armed hold wake would park the task again next pass), and the task is left where they put it; the hold's own
        // end resumes it through the wait's close.
        if (p && (status === "todo" || status === "in_progress")) { forget(task); wakes.release(task, "a person moved the held task out of backlog"); return undefined; }
      }
      else {
        if (PARKABLE.has(status) || reviewParkable(i)) return (await park(task, agent, status === "todo" ? p?.from_status : undefined)) ? "parked" : undefined;
        if (p && status === "backlog") return "parked";
        return undefined;
      }
    }
    if (status === "blocked") {
      // A park row for a task Paperclip already blocked, or a task with no row whose wait is armed, is this loop's own work: release the hold once, then settle it. A hold on a task with neither is the board's.
      if (!p && !armed(task)) return undefined;
      // Record the retryable state before the resolve (it puts the issue in `todo`): a lost answer or failed follow-up PATCH would otherwise leave `todo` with no row and no open wait to select it.
      const from = p ? p.from_status : adoptedFrom(task);
      if (!p) remember(task, agent, from);
      if ((await resolveStale(i, agent)) !== "resolved") {
        // A hold this loop leaves keeps its row so the next pass retries it (no call until safe); a hold of another cause is the board's.
        if (i.activeRecoveryAction?.cause !== "stranded_assigned_issue") forget(task);
        // The answer was an error but the call may have landed: if the issue is no longer blocked the release is done, else it stays for the next pass.
        // ignore: an unreadable task keeps the row for the next pass
        const after = await issue(task).catch(() => undefined);
        if (!after || after.status === "blocked") return undefined;
      }
      // Re-parked while it still waits: `from` is where the wait's end must put it, not the `todo` the release left.
      if (armed(task)) { await park(task, agent, from); return "resolved"; }
      // The wait can end while the release is in flight. Restore only if the holder is invokable now (a pause meanwhile would put the task back in `in_progress` for the sweep to block); else re-park with its row, which keeps the origin.
      if (!(await invokable(agent, company))) {
        if (!(await park(task, agent, from))) remember(task, agent, from);
        return "resolved";
      }
      // The resolve lands the issue in `todo`, whose move files a status wake (a second dispatch beside the wait's), so it is moved on in this pass.
      const back = from === "in_review" ? "in_review" : RESUMED;
      const moved = await patch(task, { status: back }).then(() => true, (e: Error) => { log("task wait resume after resolve failed", { task, err: e.message }); return false; });
      if (moved) forget(task);
      return "resolved";
    }
    if (status !== "backlog") {
      if (armed(task) && (PARKABLE.has(status) || reviewParkable(i))) return (await park(task, agent, status === "todo" ? p?.from_status : undefined)) ? "parked" : undefined;
      if (p && !armed(task)) {
        // If the move's PATCH failed the row stays and the pass finishes the transition: never a row dropped over an issue left in `todo`.
        if (status === "todo") {
          if (!(await invokable(agent, company))) return undefined;
          const back = p.from_status === "in_review" ? "in_review" : RESUMED;
          const moved = await patch(task, { status: back }).then(() => true, (e: Error) => { log("task wait resume after resolve failed", { task, err: e.message }); return false; });
          // Left in todo with its row: the next pass retries the move.
          if (!moved) return undefined;
          forget(task);
          return "resumed";
        }
        forget(task);
      }
      return undefined;
    }
    if (armed(task)) {
      // A crash between the park's PATCH and its row leaves an armed task in backlog with no row: take it back so the wait's end still restores it.
      if (!p) { remember(task, agent, adoptedFrom(task)); log("task wait park adopted", { task }); }
      return undefined;
    }
    if (!p) return undefined;
    if (!(await invokable(agent, company))) return undefined;
    await patch(task, { status: p.from_status === "in_review" ? "in_review" : RESUMED });
    forget(task);
    return "resumed";
  }
  /** `todo`/`in_progress` → `backlog` while a wait is armed, row first so no crash leaves a parked issue nothing knows about. A failed park is rolled back only on proof (a read shows it not parked); an unknown outcome keeps the row. */
  async function park(task: string, agent: string, origin?: string) {
    const i = await issue(task);
    const from = String(i?.status ?? "");
    if (!i || !(PARKABLE.has(from) || reviewParkable(i))) return false;
    // `origin`: where a re-park goes back to when that is not where the issue stands (a release that left `todo`).
    remember(task, agent, origin ?? from);
    try {
      // Backlog is all Paperclip's recovery sweep needs to leave an armed wait alone; no comment, which would read as the owner's.
      await patch(task, { status: "backlog" });
    } catch (e) {
      // Keeping the row is always safe: an armed wait parks again, and a row for an unparked task is dropped by the next pass or the restore.
      // ignore: an unreadable task keeps the row for the next pass
      const after = await issue(task).catch(() => undefined);
      const landed = after ? String(after.status) === "backlog" : undefined;
      // A re-park that carries the origin (a release left `todo`) keeps its row: the next pass re-parks from that origin.
      if (landed === false && !origin) forget(task);
      log("task wait park failed", { task, err: (e as Error).message, landed: String(landed) });
      return landed === true;
    }
    log("task wait parked", { task, from: i.status, agent });
    return true;
  }
  /** A `stranded_assigned_issue` hold this loop left, released once via `recovery-actions/resolve`, only when safe (its wait is armed, or its holder invokable). Otherwise `held` (no call, row kept); a failed call is `failed` (it may have landed: read the issue first). */
  async function resolveStale(i: ParkedIssue, agent: string): Promise<"resolved" | "held" | "failed"> {
    const a = i.activeRecoveryAction;
    if (!a?.id || a.cause !== "stranded_assigned_issue") return "held";
    const rePark = armed(i.id);
    if (!rePark && !(await invokable(agent, String(i.companyId ?? "")))) return "held";
    const r = await owner("POST", `/api/issues/${encodeURIComponent(i.id)}/recovery-actions/resolve`, {
      actionId: a.id, outcome: "restored", sourceIssueStatus: "todo",
      resolutionNote: rePark
        ? "AidenHQ: a settled task_wait keeps this task out of automatic recovery; release the hold so the wait is not read as stranded work."
        : "AidenHQ: the assignee is invokable again; release the automatic-recovery hold left while it was not.",
    }).catch((e: Error) => ({ status: 502, json: { error: e.message } }));
    if (r.status >= 300) {
      log("stale recovery hold not resolved", { task: i.id, action: a.id, status: r.status, err: String(r.json?.error ?? "").slice(0, 200) });
      return "failed";
    }
    log("stale recovery hold resolved", { task: i.id, action: a.id, reparked: rePark });
    return "resolved";
  }
  type OpenWait = { key: string; task: string; agent: string; cause: string };
  /** A recorded wait (`work.waiting` on `wait:<task>`): the newest, or with `episode`, the one that wake was opened for (a task can
   * carry a hold and its assignee's own wait, and the same `until` on two is no identity). Its event and words, however it is keyed. */
  const waitFact = (task: string, episode?: string) => {
    const version = episode === undefined ? "" : `wait@${episode}`;
    const f = (episode === undefined
      ? q("SELECT seq, at, data FROM facts WHERE subject = ? AND type = 'work.waiting' ORDER BY seq DESC LIMIT 1").get(`wait:${task}`)
      : q("SELECT seq, at, data FROM facts WHERE subject = ? AND type = 'work.waiting' AND version = ? ORDER BY seq DESC LIMIT 1").get(`wait:${task}`, version)) as { seq: number; at: string; data: string } | undefined; // as: a facts row, read by the columns the fact log declares
    if (!f) return undefined;
    let data: { reason?: unknown; on?: unknown } = {};
    try { data = JSON.parse(f.data) as typeof data; } catch { /* ignore: a wait with no readable words: its time still stands */ } // as: the JSON the wait recorded
    return { seq: f.seq, at: f.at, reason: String(data.reason ?? ""), on: data.on };
  };
  const waitOf = (task: string) => {
    const w = q("SELECT key, task, agent, cause FROM wakes WHERE task = ? AND state = 'open' AND key LIKE 'wait:%' AND until IS NOT NULL ORDER BY at DESC LIMIT 1").get(task) as OpenWait | undefined;
    const f = w && waitFact(task);
    return f ? { w, ...f } : undefined;
  };
  /** Whether a recorded wait (`work.waiting` on `wait:<task>`) has no `work.resumed` yet, whether or not its wake is still open. */
  const waitingRecorded = (task: string) => {
    const last = q("SELECT type FROM facts WHERE subject = ? AND type IN ('work.waiting', 'work.resumed') ORDER BY seq DESC LIMIT 1").get(`wait:${task}`) as { type: string } | undefined;
    return last?.type === "work.waiting";
  };
  /** The wait's own wake, due now (`why` leads its cause, which dispatch shows the agent): the job it starts ends the wait. */
  const due = (w: OpenWait, why: string) => {
    const t = now();
    wakes.open({ key: `wait:${w.task}:${t}:due`, task: w.task, agent: w.agent, cause: `wait: ${why}. You waited: ${w.cause.replace(/^wait:\s*/, "")}`.slice(0, 300), at: t, replaces: `wait:${w.task}:`, author: "kernel" });
    log("task wait due", { task: w.task, why });
  };
  /** What happened to what `on` names, recorded after fact `since` (the wait's own: what the kernel learnt after it, whatever time the event carries), as one line, else undefined. A terminal state ends the wait; `until: "deployed"` keeps requiring the deploy after a merge. */
  function happened(task: string, on: WaitOn, since: number, armed: string): string | undefined {
    if ("task" in on) {
      const id = (q("SELECT task FROM task_facts_seen WHERE identifier = ? COLLATE NOCASE").get(on.task) as { task: string } | undefined)?.task ?? on.task;
      if (id === task) return undefined;
      // Any closure after the wait counts, not only the latest status: a task closed and reopened between settle passes still closed.
      const s = q("SELECT json_extract(data, '$.to') AS to_ FROM facts WHERE subject = ? AND type = 'task.status_changed' AND json_extract(data, '$.to') IN ('done', 'cancelled') AND seq > ? ORDER BY seq DESC LIMIT 1").get(`task:${id}`, since) as { to_?: string } | undefined;
      return s ? `${on.task} closed (${s.to_})` : undefined;
    }
    const deploying = on.until === "deployed";
    // Only a code host's own fact counts: any module may declare these types, so the kernel stamps the producer into the version.
    const host = `(${CODEHOSTS.map((m) => `substr(version, 1, ${m.length + 1}) = '${m}/'`).join(" OR ")})`;
    // Deploy facts are the product repo's alone, written by the kernel (generations.ts); no module may claim a deploy.
    const deployed = (subject: string) => q("SELECT subject, json_extract(data, '$.generation') AS g FROM facts WHERE type = 'pr.deployed' AND actor = 'kernel' AND seq > ? AND lower(subject) = ? ORDER BY seq LIMIT 1").get(since, subject) as { subject: string; g: unknown } | undefined;
    if ("ref" in on) {
      // GitHub shares one number space: `owner/repo#N` is a PR and an issue alike. `seq > since` and `at > armed` bound it to what the kernel
      // learnt after the wait, and to what happened after it (a delayed close from before a reopen must not end a wait armed after it);
      // the newest occurrence wins (a PR closed, reopened and merged ends at the merge).
      const r = q(`SELECT subject, type, json_extract(data, '$.state_reason') AS reason FROM facts
        WHERE seq > ? AND at > ? AND type IN ('pr.merged', 'pr.closed', 'issue.closed') AND ${host} AND lower(subject) IN (?, ?) ORDER BY at DESC, seq DESC LIMIT 1`).get(since, armed, `pr:${on.ref}`, `issue:${on.ref}`) as { subject: string; type: string; reason?: unknown } | undefined;
      // A close without a merge is a dead end whatever the wait; a merge ends a deploy wait only once it is deployed.
      if (r && !(deploying && r.type === "pr.merged")) {
        const ref = r.subject.slice(r.subject.indexOf(":") + 1);
        if (r.subject.startsWith("issue:")) return `${ref} closed (${typeof r.reason === "string" && r.reason ? r.reason : "closed"})`;
        return r.type === "pr.closed" ? `${ref} closed without merging` : `${ref} merged`;
      }
      const d = deploying ? deployed(`pr:${on.ref}`) : undefined;
      return d ? `${d.subject.slice(3)} is deployed (generation ${String(d.g)})` : undefined;
    }
    // The merge is looked for over the deploy window, not `since` (it may predate the wait), but must itself come after it (`seq > since`): an older one only links the sha to a later deploy.
    const after = new Date(now() - MERGE_WINDOW).toISOString();
    const merges = q(`SELECT subject, seq, at FROM facts WHERE type = 'pr.merged' AND at > ? AND json_extract(data, '$.sha') LIKE ? AND ${host} ORDER BY at`).all(after, `${on.sha}%`) as { subject: string; seq: number; at: string }[];
    for (const m of merges) {
      const d = deploying ? deployed(m.subject.toLowerCase()) : undefined;
      if (d) return `${on.sha} (${d.subject.slice(3)}) is deployed (generation ${String(d.g)})`;
      // Its occurrence must be after the wait too: a merge at 10:00 learnt at 10:02 (wait armed 10:01) is not the outcome.
      if (!deploying && m.seq > since && m.at > armed) return `${on.sha} (${m.subject.slice(3)}) merged`;
    }
    if (!deploying) return undefined;
    const g = q("SELECT json_extract(data, '$.generation') AS g FROM facts WHERE type = 'deploy.applied' AND version = 'good' AND seq > ? AND json_extract(data, '$.product') LIKE ? ORDER BY seq LIMIT 1").get(since, `${on.sha}%`) as { g: unknown } | undefined;
    return g ? `generation ${String(g.g)} is deployed at ${on.sha}` : undefined;
  }
  /** Each wait still to come whose `on` names something that has happened since it was recorded is made due (happened). A
   * hold ends on its event the same way: its own release wake is brought due rather than replaced, so its row still ends it. */
  function early() {
    for (const w of q("SELECT key, task, agent, cause FROM wakes WHERE state = 'open' AND (key LIKE 'wait:%' OR key LIKE 'hold:%') AND until IS NOT NULL").all() as OpenWait[]) { // as: wakes rows, read by the columns the DDL declares
      try {
        // Its own episode: wait() keys the wake `prefix:task:until:episode` and versions its fact `wait@<episode>`, so two waits that
        // name the same instant never read each other's event.
        const episode = w.key.split(":").slice(3).join(":");
        const f = waitFact(w.task, episode);
        const why = f?.reason === "agent_wait" && f.on && typeof f.on === "object" ? happened(w.task, f.on as WaitOn, f.seq, f.at) : undefined; // as: `on` was written by wait() as this shape
        if (!why) continue;
        if (!w.key.startsWith("hold:")) { due(w, why); continue; }
        const n = q("UPDATE wakes SET until = ? WHERE key = ? AND state = 'open'").run(now(), w.key);
        if (n.changes) log("task hold due", { task: w.task, why });
      } catch (e) { log("task wait early end failed", { task: w.task, err: (e as Error).message }); } // as: a thrown error
    }
  }
  /** One reconcile pass over every task with a park row or an armed wait, each in its own try. Waits whose event happened are made due first. */
  async function settle() {
    early();
    freshAgents();
    const tasks = new Set<string>([
      ...(q("SELECT DISTINCT task FROM wakes WHERE state = 'open' AND key LIKE 'wait:%'").all() as { task: string }[]).map((r) => r.task),
      ...(q("SELECT DISTINCT task FROM wakes WHERE state = 'open' AND key LIKE 'hold:%'").all() as { task: string }[]).map((r) => r.task),
      ...(q("SELECT task FROM wait_parks").all() as { task: string }[]).map((r) => r.task),
      // A hold whose park row or wake a failed write left behind is still this pass's: nothing else reads its row.
      ...(q("SELECT task FROM wait_holds").all() as { task: string }[]).map((r) => r.task),
    ]);
    const out = { parked: [] as string[], resumed: [] as string[], resolved: [] as string[] };
    for (const task of tasks) {
      try {
        // Parked with its row while its wait is armed: nothing to read. Every other state is read whole (holds live on the issue only).
        if (wakes.mirror(task)?.status === "backlog" && armed(task) && parkOf(task)) continue;
        const did = await inLane(task, async () => {
          const i = await issue(task);
          // Only a 404 or a closed task drops the row: an unread issue would strand a parked task with nothing to restore it. A
          // closed task's hold goes with it: reopened, it is the board's again, not the old hold's to keep out of a wake.
          if (i === null || (i && CLOSED.has(String(i.status)))) { forget(task); q("DELETE FROM wait_holds WHERE task = ?").run(task); return undefined; }
          if (!i) return undefined;
          return reconcileOne(i, parkOf(task));
        });
        if (did) out[did].push(task);
      } catch (e) {
        log("task wait settle failed", { task, err: (e as Error).message });
      }
    }
    if (out.parked.length || out.resumed.length || out.resolved.length) log("task wait settle", { parked: out.parked.length, resumed: out.resumed.length, resolved: out.resolved.length });
    return out;
  }
  /** `on` as sent, checked: one of the WaitOn forms, else a 400 naming them. A deploy wait names the product repo, the only one that deploys. */
  const waitOn = (v: unknown): WaitOn | undefined => {
    if (v === undefined) return undefined;
    const o = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
    const keys = Object.keys(o).sort().join(",");
    const text = (k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
    if (keys === "ref,until" && REF.test(text("ref")) && ["merged", "closed", "deployed"].includes(o.until as string)) {
      const ref = text("ref").toLowerCase();
      if (o.until === "deployed" && product && !ref.startsWith(`${product.toLowerCase()}#`)) throw fail(400, "bad_request", `only ${product} deploys: wait on ${ref} with until: merged`);
      return { ref, until: o.until as "merged" | "closed" | "deployed" };
    }
    if (keys === "sha,until" && SHA.test(text("sha").toLowerCase()) && ["merged", "deployed"].includes(o.until as string)) return { sha: text("sha").toLowerCase(), until: o.until as "merged" | "deployed" };
    if (keys === "task" && TASK.test(text("task"))) return { task: text("task") };
    throw fail(400, "bad_request", ON_FORMS);
  };
  // Waits armed before `on` was typed carry it as words nothing reads now: each is made due once, so its agent wakes and waits again typed.
  // A due wake has no future `until`, so a second start finds nothing. A wait on a connection keeps its time: Connect wakes it (connection-state.ts).
  // Only the wait connection-state.ts recorded (its `on` was "<module> connection"), not a later one on the same task.
  const connectionWait = (task: string, on: string) => { try { return Boolean(q("SELECT 1 FROM connection_waits WHERE task = ? AND module || ' connection' = ?").get(task, on)); } catch { return false; } };
  let untyped = 0;
  for (const { task } of q("SELECT DISTINCT task FROM wakes WHERE state = 'open' AND key LIKE 'wait:%' AND until IS NOT NULL").all() as { task: string }[]) {
    const x = waitOf(task);
    if (x?.reason === "agent_wait" && typeof x.on === "string" && !connectionWait(task, x.on)) { due(x.w, `you waited on "${x.on.slice(0, 120)}"; task_wait \`on\` now names a ref, a sha or a task, so wait again with it`); untyped++; }
  }
  if (untyped) log("task wait untyped made due", { n: untyped });
  const api = {
    /** The job's own task waits (or, with `task`, another open task its agent holds, or any open agent task for a fleet-settle caller): `reason`, `until` (ISO) and/or `on` (what it waits for: WaitOn); `for` owner or delegator with the `question` they answer. `asked: true` (with `for: owner`): the question already went, so it is recorded, not sent; `handoff: true` marks a wait on the owner's reply to a handoff. */
    async wait(job: { agent: string; key: string; task: string; roles?: string[] }, b: { reason?: unknown; until?: unknown; on?: unknown; task?: unknown; for?: unknown; question?: unknown; detail?: unknown; asked?: unknown; handoff?: unknown }) {
      const reason = typeof b.reason === "string" ? b.reason.trim().slice(0, 300) : "";
      // A caller still on the old schema (a module not yet recreated during an apply) sends words: a plain timer, as words always were unless parsed.
      const words = typeof b.on === "string" && b.on.trim() !== "";
      const on = words ? undefined : waitOn(b.on);
      const who = b.for === undefined ? undefined : b.for === "owner" || b.for === "delegator" ? b.for : null;
      const question = typeof b.question === "string" ? b.question.trim().slice(0, 1500) : "";
      if (!reason) throw fail(400, "bad_request", "send {reason, until?, on?, for?, question?}: why the task waits");
      if (who === null) throw fail(400, "bad_request", "for is owner or delegator");
      if (who && !question) throw fail(400, "bad_request", "a wait for the owner or the delegator sends the question it answers");
      // `detail`: the text the question is about (notify's, e.g. a draft to send), shown beside it; never without a question.
      const detail = typeof b.detail === "string" ? b.detail.trim() : "";
      if (b.detail !== undefined && (typeof b.detail !== "string" || !detail || detail.length > 2000)) throw fail(400, "bad_request", "detail is 1 to 2000 characters of text");
      if (detail && !question) throw fail(400, "bad_request", "detail goes with the question it is about");
      // `asked`: the question already went to the owner: recorded, never sent again; otherwise the chief of staff gets it (escalate.ts).
      const asked = b.asked === true;
      if (asked && (who !== "owner" || !question)) throw fail(400, "bad_request", "asked: true goes with for: owner and the question that was asked");
      // The task that waits: the job's own, a named open task its agent holds, or (the Fleet Steward) any named open agent task. A failed read is a 503 to retry, never a refusal.
      let task = job.task;
      // A hold is the Steward's wait on another agent's task (a `hold: true` wait named with `task`); its own task waits as any other.
      let hold = false;
      // Whose wake resumes it: the named task's own agent, so a hold on another agent's task ends by starting that agent's run, as an own-task hold does.
      let agent = job.agent;
      if (b.task !== undefined) {
        const r = await owner("GET", `/api/issues/${encodeURIComponent(String(b.task).slice(0, 100))}`).catch((e: Error) => { throw fail(503, "unavailable", `reading the task: ${e.message}`); });
        if (r.status !== 200 && r.status !== 404) throw fail(503, "unavailable", `reading the task: the control plane answered ${r.status}; try again`);
        const named = r.status === 200 ? (r.json as { id?: unknown; status?: unknown; assigneeAgentId?: unknown }) : undefined;
        const open = typeof named?.id === "string" && !CLOSED.has(String(named.status));
        const own = named?.id === job.task || (open && named.assigneeAgentId === job.agent);
        // The Steward's hold is on another agent's open task; a closed task is refused for everyone.
        const settlerHolds = open && (job.roles ?? []).includes(SETTLER) && typeof named!.assigneeAgentId === "string" && Boolean(named!.assigneeAgentId);
        if (!own && !settlerHolds) throw fail(409, "refused", "a wait is recorded on this job's own task, another open task assigned to you, or any open agent task when you hold the fleet-settle role");
        task = String(named!.id);
        agent = String(named!.assigneeAgentId || job.agent);
        hold = settlerHolds && task !== job.task;
      }
      // A hold is another task's wait alone. A question on it would go on a wait this call leaves unrecorded when a live job refuses it.
      if (hold && (who || question)) throw fail(400, "bad_request", "a hold is another open task's wait alone: it takes no for or question; ask on the task this run is on");
      const caller = { ...job, task, agent };
      const t = now();
      // Validate the deadline before anything is sent: a question the recipient gets must arm a wait. Its failure is held: a retry of the open question reuses that wait and its own `until`.
      const deadline = (): number => {
        let until: number;
        if (b.until !== undefined) {
          // An instant: a zone-less time would be read in the host's zone, so it carries Z or an offset.
          until = typeof b.until === "string" && ZONED.test(b.until) ? Date.parse(b.until) : NaN;
          if (!Number.isFinite(until) || until < t + MIN_WAIT) throw fail(400, "bad_request", "until is an ISO time with Z or an offset (2026-11-28T09:00Z), at least 15 minutes ahead");
          if (until > t + MAX_WAIT) throw fail(400, "bad_request", "until is at most 7 days ahead: wait again then if it still waits");
        } else if (who) until = t + MAX_WAIT;
        else if (on || words) until = t + DAY;
        else throw fail(400, "bad_request", "send until (an ISO time, at most 7 days ahead) or on (the event it waits for)");
        return until;
      };
      let until = NaN;
      let deadlineError: Error | undefined;
      try { until = deadline(); } catch (e) { deadlineError = e as Error; }
      // A hold parks the target's status, but a job already admitted, running or queued carries on: its end would release the hold, so it
      // would silently do nothing. Refuse it, and let the Steward hold only between runs.
      if (hold && !deadlineError && jobLive(task)) throw fail(409, "conflict", HOLD_LIVE);
      // One ask per task at a time, from the open-ask check through the recorded wait, so two calls can't both find no open ask and send.
      const done = await askTurn(caller.task);
      try {
        // Asked first: a question that can't be sent fails the call, never a silent wait. A handoff (task_handoff on the owner's own task) is a report, not a question: it waits on them as before.
        const r = who && escalate && b.handoff !== true ? await escalate.ask(caller.task, who, question, asked, () => { if (deadlineError) throw deadlineError; }, detail || undefined) : undefined;
        if (r?.sent === "limit") throw fail(429, "rate_limited", "You have asked the Fleet Steward or the chief of staff too many questions today: nothing was sent and this task's wait is unchanged. Decide with your handbook, brief and advisor, and note the assumption in your result.");
        // One open ask per task: a different question while one is unanswered fails the call; so does a state that can't be read.
        if (r?.sent === "open" && r.to) throw fail(409, "conflict", `This task's earlier question is still open with ${r.to}: tell that recipient to answer it, or finish the work that asks, then ask again. Nothing was sent and this task's wait is unchanged.`);
        if (r?.sent === "open") throw fail(503, "unavailable", "This task's ask state can't be read now, so nothing was sent and this task's wait is unchanged. Try again.");
        if (r?.sent === "ambiguous") throw fail(409, "conflict", "This task's earlier question is still open, but its recipient can't be told apart from the record (it was asked before the kernel recorded the exact destination), so nothing was sent: have that question answered with a comment on the task, then ask again.");
        // The chief of staff's own ask on a task the owner isn't on has no recipient left but the owner: a handback stays on the task.
        if (r?.sent === "chief") throw fail(409, "chief_decision", "A decision form on this task reaches the owner; use `task_wait` `for: delegator` or a comment on the task.");
        // A retry of the open question reuses that wait: nothing sent or recorded, and the deadline stands (the one the gate read from the row, or none).
        if (r?.sent === "same" || r?.sent === "asked-open") {
          return {
            waiting: true, ...(r.until ? { until: r.until } : {}), to: r.to as AskTo, asked: true,
            ...(r.sent === "asked-open" ? { note: `The owner already has this question, and this task's earlier question is still open with ${r.to as AskTo}: both replies land on the task and wake you.` } : {}),
          };
        }
        if (deadlineError) throw deadlineError;
        // A hold is the wait it places: on another agent's task it would replace the task's own wait and resume it before what that
        // wait names, so the task's own wait (or an earlier hold) stands. A named-task wait that is not a hold (a decision asked
        // about another task) keeps its old behaviour and is replaced.
        if (hold) {
          const held = q("SELECT key FROM wakes WHERE task = ? AND state IN ('open', 'claimed') AND job IS NULL AND key LIKE 'wait:%' AND cause NOT LIKE 'hold:%' LIMIT 1").get(caller.task) as { key: string } | undefined;
          if (held) throw fail(409, "conflict", "this task already waits on its own release; its holder's wait stands, so nothing was held: release it (task_route, or its comment) before placing a hold");
        }
        const to = r?.to ?? (who === "owner" ? "owner" : "delegator");
        // A marker only for a question the kernel actually asked, or it could later block a real question as "still open".
        const askedOf = r && (r.sent === "asked" || r.sent === "recorded") ? (r.to as AskTo) : undefined;
        // The wait's fact and its wake in one transaction: a wait that can't be recorded fails the call (the agent tries again).
        inTx(db, "task_wait", () => {
          // A job may have been admitted while this call awaited the ask turn or a question: a hold must not land over it, or its run's end
          // releases it. The read is synchronous with the writes, so no admission can slip between them.
          if (hold && jobLive(task)) throw fail(409, "conflict", HOLD_LIVE);
          if (askedOf) escalate!.record(caller.task, askedOf, t);
          // A wait the kernel didn't ask leaves no ask for the gate: an earlier marker would pair with this wait's question and hold the task.
          else if (escalate && who) db.prepare("DELETE FROM escalations WHERE key = ?").run(`ask:${caller.task}`);
          // A replacement can arrive in the same millisecond: give its fact and wake their own id (the suffix also makes the wake replace the old one) or both drop as duplicates.
          let n = 0;
          while (facts && !facts.record({ type: "work.waiting", subject: `wait:${caller.task}`, version: `wait@${t}${n ? `:${n}` : ""}`, at: iso(t), actor: `agent:${caller.key}`, task: caller.task, data: { reason: who ? (to === "owner" ? "owner_wait" : "delegator_wait") : "agent_wait", note: reason, until: iso(until), ...(r?.agent && to !== "owner" ? { agent: r.agent } : {}), ...(on ? { on } : {}), ...(question ? { question } : {}), ...(detail ? { detail } : {}), ...(b.handoff === true ? { handoff: true } : {}) } })) n++;
          // The episode is in the wake key too, or two replacements with the same `until` collapse into one. A hold's row is kept
          // out of the `wait:` prefix: it is the one wake nothing else (a comment, a dependency, a re-park) may replace.
          const key = `${hold ? "hold" : "wait"}:${caller.task}:${until}:${t}${n ? `:${n}` : ""}`;
          wakes.open({ key, task: caller.task, agent: caller.agent, cause: `${hold ? "hold" : "wait"}: ${reason}`.slice(0, 200), at: until, ...(hold ? {} : { replaces: `wait:${caller.task}:` }), author: `agent:${caller.key}` });
          // A hold parks another agent's task: its queued wakes would otherwise start a job that ends the hold before the release it
          // names. A wake that falls after the release (a timed reminder) is kept, since it cannot end the hold early.
          if (hold) {
            wakes.parked(caller.task, "the Fleet Steward holds the task until its release", { after: until, except: key });
            q("INSERT INTO wait_holds (task, agent, until, at) VALUES (?, ?, ?, ?) ON CONFLICT(task) DO UPDATE SET agent = excluded.agent, until = excluded.until, at = excluded.at").run(caller.task, caller.agent, until, t);
          }
        });
        // The wait is durable; park the issue at once so the recovery sweep (next tick: 60-90 s) never reads it as stranded. A failed write is logged and retried next settle pass, never a reason to fail the wait.
        freshAgents();
        await inLane(caller.task, async () => {
          // ignore: an unreadable task is skipped; the next pass reconciles it
          const after = await issue(caller.task).catch(() => undefined);
          if (after && !CLOSED.has(String(after.status))) await reconcileOne(after, parkOf(caller.task));
        }).catch((e: Error) => log("task wait park failed", { task: caller.task, err: e.message }));
        log("task wait", { task: caller.task, agent: caller.key, until: iso(until), ...(who ? { to } : {}) });
        const chief = to === "steward" ? { note: "Your question went to the Fleet Steward, who settles it from the owner's decisions (and has it brought to the owner only when the call is theirs). Its answer comes as a comment on this task and wakes you." } : to === "chief_of_staff" ? { note: "Your question went to the chief of staff, who settles it (and brings it to the owner only when the call is theirs). Its answer comes as a comment on this task and wakes you." } : {};
        return { waiting: true, until: iso(until), since: iso(t), ...(who ? { to } : {}), ...(r?.sent === "asked" ? { asked: true } : {}), ...chief };
      } finally { done(); }
    },

    /** One sweep: the tasks whose holders it woke, and those idle in review it sent to their delegator. */
    async sweep() {
      // Waits first (a failure here never stops the idle sweep below).
      await settle().catch((e: Error) => log("task wait settle failed", { err: e.message }));
      const t = now(), opened: string[] = [];
      // An idle wake still open or claimed already has a starter: a second row under a new key is never dispatched and only spends a daily attempt. Read once per pass.
      const pending = new Set((q("SELECT task FROM wakes WHERE state IN ('open', 'claimed') AND key LIKE 'idle:%'").all() as { task: string }[]).map((r) => r.task));
      // Any other open or claimed wake (a scheduled run, a comment's) also has a starter an idle wake would race. Only a `history_expired` task reads this.
      const other = new Set((q("SELECT task FROM wakes WHERE state IN ('open', 'claimed') AND key NOT LIKE 'idle:%' AND key NOT LIKE 'wait:%' AND task IS NOT NULL").all() as { task: string }[]).map((r) => r.task));
      // A `history_expired` task's state is read before its job facts, so one running a job still reads idle: never wake one whose job is running or queued.
      /** A card this task filed that is still open (filed, waiting on the reviewer or the owner): its decision is the task's next step. */
      const undecided = (task: string) => {
        try { return Boolean(q("SELECT 1 AS x FROM records WHERE task = ? AND state IN ('review', 'owner', 'approved') AND COALESCE(decided_at, created_at) > ? LIMIT 1").get(task, new Date(t - TTL_MS).toISOString())); } catch { return false; }
      };
      /** Any wake (idle or not) open or claimed for the task right now: a second wake would race the starter it already has. */
      const openWake = (task: string) => Boolean(q("SELECT 1 AS x FROM wakes WHERE task = ? AND state IN ('open', 'claimed') LIMIT 1").get(task));
      // When the idle wake that bound this task ended: its job's `job.ended`, else the bound or dropped fact's time.
      const idleEnd = (task: string, at: string) => {
        const f = q("SELECT json_extract(data, '$.job') AS job FROM facts WHERE task = ? AND type = 'wake.bound' AND at = ? AND subject LIKE 'wake:idle:' || ? || ':%' ORDER BY seq DESC LIMIT 1").get(task, at, task) as { job?: string } | undefined;
        if (!f?.job) return Date.parse(at);
        const end = q("SELECT at FROM facts WHERE type = 'job.ended' AND subject = ? ORDER BY seq DESC LIMIT 1").get(`job:${f.job}`) as { at: string } | undefined;
        return end ? Math.max(Date.parse(at), Date.parse(end.at)) : Date.parse(at);
      };
      for (const i of state.read({ open: true }).tasks) {
        // A `history_expired` task's `since` never moves, so its retry is measured from the end of its last idle wake (`swept_since`), or from the job's end for a wake bound to a job: a long run that leaves the task open must not read as idle at once and start a second run.
        const swept = i.reason === "history_expired" && i.swept_since ? idleEnd(i.task, i.swept_since) : 0;
        const since = Math.max(Date.parse(i.since), swept);
        // Idle with nothing pending (or a wake nothing took) and an agent holds it; an owner's or unassigned task is not read.
        if (!IDLE_REASONS.has(i.reason) || !i.holder || i.holder === "owner" || t - since < IDLE_AFTER_MS || (i.reason === "history_expired" && (pending.has(i.task) || other.has(i.task) || jobLive(i.task)))) continue;
        try {
          // Only a task the issue mirror reports in a status this sweep acts on (or one it hasn't seen) is read.
          const seen = wakes.mirror(i.task)?.status;
          if (seen && !SWEPT.has(seen) && seen !== "in_review") continue;
          const r = await owner("GET", `/api/issues/${encodeURIComponent(i.task)}`);
          const task = r.json as { status?: string; assigneeAgentId?: string | null };
          // In review with nothing running, filed or waiting: the delegator decides, once per stretch, only once the state read includes the review, never while an agent reviewer is pending or the control plane monitors it, and never against the holder's wake cap.
          if (r.status === 200 && String(task.status) === "in_review" && task.assigneeAgentId && escalate) {
            const s = lastStatus(i.task);
            if (s?.to_ !== "in_review" || s.at > i.since || reviewParkable(task as ParkedIssue) || (task as ParkedIssue).monitorNextCheckAt) continue;
            const to = await escalate.delegator(i.task, `idle-review:${i.task}:${i.since}`, (id) => ({
              body: `**${id} sits in review with nothing running, filed or waiting on it** (${Math.round((t - Date.parse(i.since)) / 3600_000)} hours). Read its thread and its result, then comment on it (that wakes its agent): to finish it when the work meets what was asked, or with the exact changes still needed; cancel it only when the work should not proceed.`,
              ownerText: `**${id} sits in review with nothing running, filed or waiting on it.** It is yours: finish it if the work is right, comment on ${id} with what its agent changes, or cancel it.`,
            }));
            if (to !== "seen" && to !== "gone") opened.push(i.task);
            continue;
          }
          if (i.idle_wakes >= IDLE_CAP) continue;
          // An agent no dispatcher runs would never take the wake (the steward's stuck-work rule has it; the state says `unpolled`).
          if (r.status !== 200 || !SWEPT.has(String(task.status)) || !task.assigneeAgentId || team(task.assigneeAgentId) || !wakes.polls(task.assigneeAgentId)) continue;
          // Re-read live work just before filing: a job may have started since the state read, and an undecided card means the task waits on a decision (not idle); an idle wake over either would start a second run.
          if (i.reason === "history_expired" && (openWake(i.task) || jobLive(i.task) || undecided(i.task))) continue;
          // Keyed by when it became idle: a dropped wake makes it orphaned again, so it is woken 15 minutes later, up to the daily cap.
          // A `history_expired` task's key carries the end of its last idle wake (`swept_since`), read only once the wake is bound, dropped or replaced (while open it is when it was opened, and filing from it would open a second wake nobody takes). Without `swept_since`, the count.
          // The progress instant is in the key too: a `pr.pushed` leaves `since` where it was, and a reset would otherwise re-use an earlier wake's key.
          const from = i.reason === "history_expired" && i.swept_since ? i.swept_since
            : `${new Date(Math.max(Date.parse(i.since), i.progress_at ? Date.parse(i.progress_at) : 0)).toISOString()}:${i.idle_wakes}`;
          wakes.open({ key: `idle:${i.task}:${from}`, task: i.task, agent: task.assigneeAgentId, cause: "idle" });
          opened.push(i.task);
        } catch (e) {
          log("idle sweep: task skipped", { task: i.task, err: (e as Error).message });
        }
      }
      if (opened.length) log("idle sweep", { woken: opened.length });
      return opened;
    },
    /** The wait-park reconcile pass (see settle above): exposed for the backplane's tick and its tests. */
    settle,
    /** The owner moved `task` to todo on the board: its agent's wait is due now, whatever it waits for. */
    reopened(task: string) {
      const x = waitOf(task);
      // A recorded wait ends unanswered here; task state reads work.resumed as the end of an answer wait, even if dispatch already claimed the wake.
      if (waitingRecorded(task)) {
        const t = now();
        facts?.record({ type: "work.resumed", subject: `wait:${task}`, version: `resumed@${t}`, at: iso(t), actor: "kernel", task, data: { reason: "owner_reopened" } });
      }
      if (x) due(x.w, "the owner moved this task to todo");
    },
    /** One task's reconcile from its own issue as just reported (wakes.ts event): a task put back into a scanned status while its wait is armed is re-parked at once, not at the next settle tick. Only tasks with an armed wait or a park row do anything. */
    async settleOne(i: ParkedIssue) {
      if (!armed(i.id) && !parkOf(i.id)) return;
      freshAgents();
      // Read again in the task's turn: the event's issue was read before its scan, and may be older than a park since.
      await inLane(i.id, async () => {
        if (!armed(i.id) && !parkOf(i.id)) return;
        const fresh = await issue(i.id);
        if (fresh && !CLOSED.has(String(fresh.status))) await reconcileOne(fresh, parkOf(i.id));
      }).catch((e: Error) => log("task wait settle failed", { task: i.id, err: e.message }));
    },
  };
  // The task's own event re-parks a restored wait at once; the post-poll pass and the 5-minute idle sweep are backstops.
  wakes.settleOn?.(api.settleOne);
  wakes.settleEach?.(api.settle);
  return api;
}
export type Idle = ReturnType<typeof createIdle>;
