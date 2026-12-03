// No idle agent-held task: every open task an agent holds is running, finished, blocked on something named, or waiting on
// something recorded. Two halves, both on the wake inbox (wakes.ts) and the kernel's task state (task-state.ts):
// - wait(): an agent's own wait on its job's task, or another open task it holds (POST /v1/wait, the tasks connection's task_wait, notify): a `work.waiting` fact
//   (subject wait:<task>, reason agent_wait, its words as `note`), so flow names the wait instead of `orphaned`, and a wake
//   at `until` (at most 7 days; 24 hours when it names only an event), so the task resumes by itself. The task's next job
//   ends the wait (the state, and admission drops its timed wake); a new wait replaces the last. A wait `for` the owner or the
//   delegator is a judgement the task can't make itself: it lasts until the answer wakes the task (7 days unless `until`),
//   and its `question` goes once to whoever settles it (escalate.ts): the owner directly (reason owner_wait) only from the
//   chief of staff, on a task the owner is talking to its agent on, or on its part of the owner's own task; otherwise the open delegator or the chief of staff
//   (reason delegator_wait: an agent answers). The steward raises either left too long.
// - sweep(): every few minutes, each open (todo, in_progress) task an agent holds (in_review: see below) that the task state reports `orphaned` (a
//   chat is `chat_turn`, never orphaned), `unknown` (its holder's wake aged out), `unpolled` (no enabled dispatcher runs its
//   holder: the sweep skips it too, since its wake would never be taken, but the state names why) or `history_expired` (its
//   `task.created` fact is gone) for 15 minutes gets one wake for its holder, cause `idle` (dispatch words it), once each time it
//   becomes idle (the key is when: a wake the dispatcher drops leaves it orphaned again from the drop, so it is tried again 15
//   minutes later), at most 3 in a rolling 24 hours since the task last progressed (a push on its PR, a status change, or a wake
//   of another cause resets the count). Past that cap nothing more wakes it: the Fleet Steward reads the count (`idle_wakes`) and
//   raises the task as a critical incident. A task in `in_review` is its delegator's to decide, not its holder's (the holder's
//   part is done): the sweep sends that idle stretch once to whoever delegated it (escalate.ts delegator: the open delegator, else
//   the chief of staff) instead of waking the holder. An owner-held task is never swept (the steward's stale follow-up check has
//   it), and isn't read: the state's holder says no agent holds it.
// - parked waits: the pinned sweep blocks any `todo`/`in_progress`/`in_review` issue whose assignee is not invokable, so a
//   settled wait is parked in `backlog` (outside its candidate set, inert to comments and recovery) and reconciled back once
//   when the wait ends: `in_progress`, or `in_review` for a review task, and only in the `in_review` shape the sweep acts on.
//   A restore into a scanned status is re-parked at once from the task's own event (wakes.ts event → settleOne), the settle
//   tick only as a backstop. A hold the loop left is released once, when that is safe.
// - early ends: a wait is made due now (its own wake, re-dated, so it still starts the one job that ends it) when what it waits
//   for is recorded after it: a task its `on` names by identifier closes (done or cancelled); a PR or issue it names reaches a
//   terminal state (a close without a merge, a merge, an issue's close); or the wait is on a deploy ("goes live") and the merge
//   is deployed (`pr.deployed`, `deploy.applied`); read each settle pass from the fact log. And when the owner moves its task to
//   todo on the board (reopened), whatever the wait is on, an answer included. The `on` refs end only an agent's own wait
//   (agent_wait): one on the owner's or the delegator's answer ends at that answer. A ref that resolves to nothing, or an event
//   recorded before the wait, changes nothing: the wait keeps its time.
import type { Api } from "./channels.ts";
import type { DatabaseSync } from "node:sqlite";
import { inTx, iso, type Log } from "./factlog.ts";
import type { Facts } from "./facts.ts";
import type { TaskStateRead } from "./task-state-read.ts";
import { httpError as fail } from "./http.ts";
import type { Wakes } from "./wakes.ts";
import type { AskTo, Escalate } from "./escalate.ts";
import { CODEHOSTS } from "./codehost.ts";
import { TTL_MS } from "./records.ts";

export const IDLE_AFTER_MS = 15 * 60_000;
export const IDLE_CAP = 3;
const DAY = 864e5;
const MAX_WAIT = 7 * DAY;
/** The shortest wait: a wait is never a way to wake again at once (an idle task is woken after 15 minutes anyway). */
const MIN_WAIT = 15 * 60_000;
/** An ISO date-time that names its zone: ends in Z or a UTC offset. */
const ZONED = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const SWEPT = new Set(["todo", "in_progress"]);
/** The idle reasons a wake could move a task out of; `unpolled` is one the sweep then skips (its wake would never be taken).
 *  `history_expired` is idle with a holder too: a task whose `task.created` fact is gone (pruned, or read before the log had it)
 *  never heals while the poll's closed branch records its mirror only, so without this it is never woken. */
const IDLE_REASONS = new Set(["orphaned", "unknown", "unpolled", "history_expired"]);
/** The statuses a park always moves: the sweep's plain agent-assigned candidates, blocked on the holder's invokability. */
const PARKABLE = new Set(["todo", "in_progress"]);
/**
 * What a restore treats as invokable: Paperclip's own set (agent-eligibility.ts) without `error`. The pinned build counts
 * `error` invokable; this is narrower on purpose, and parking costs nothing while the wait's wake is open.
 */
const INVOKABLE = new Set(["active", "idle", "running"]);
/** The status an ended wait goes back to. Never `todo`: that move files a status wake, a second job beside the wait's. */
const RESUMED = "in_progress";
const CLOSED = new Set(["done", "cancelled"]);
/** What a wait's `on` can name that the kernel sees happen: a task identifier, a PR (org/repo#12, its URL, #12), a commit. */
const TASK_REF = /\b[A-Z][A-Z0-9]{1,9}-\d{1,7}\b/g;
const PR_REF = /([\w.-]+)\/([\w.-]+)(?:#|\/(?:pull|issues)\/)(\d{1,7})\b/g;
const BARE_PR = /(?<![\w/#])#(\d{1,7})\b/g;
/** A repo a wait names anywhere ("acme/widgets", without a number): where a bare `#N` is looked in first. */
const REPO_REF = /(?<![\w.-])([\w.-]{1,100})\/([\w.-]{1,100})(?![\w#/-])/g;
const SHA_REF = /\b[0-9a-f]{7,40}\b/g;
/** A wait that asks for the merge to reach production: its `on` names the deploy, so a merge alone does not end it. */
const DEPLOY_WORD = /\b(deploy(?:s|ed|ing|ment|ments)?|live|generation|generations|production|prod)\b/i;
/** A wait that names one of these asks for a terminal state itself: its own words decide what ends it, over its reason's context. */
const TERMINAL_WORD = /\b(merg(?:e|es|ed|ing)|clos(?:e|es|ed|ing)|land(?:s|ed)?)\b/i;
/** Deploy wording that makes the deploy a condition, not a follow-up: "merges and is deployed", "to production", "goes live", "a
 *  generation carries", "is deployed". */
const DEPLOY_CONDITION = /\b(?:is|be|gets?|goes?|once|when|until|after)\s+(?:deployed|live)\b|\b(?:to|in|into|on)\s+(?:production|prod)\b|\bdeploy(?:ed|ment|s)?\b|\bgenerations?\b/i;
/** "so I can deploy it", "then I deploy it": the agent's own next step after the merge, not a condition on a deployment. Only a
 *  clause with the agent as its subject ("I", "we") is that follow-up; "and then is deployed" / "then deploys" is the PR's own
 *  condition and stays. */
const DEPLOY_FOLLOWUP = /\b(?:so|then|before|afterwards?)\b[\s\S]{0,40}?\b(?:I|we)\b[\s\S]*\bdeploy/i;
/** "merges, then deploy it": the imperative is the agent's own next step too. It is read only where `deploy` takes its object
 *  ("it", "them", "the fix", ...) or ends the words: "then deploy is required" / "then deploy must pass" name the deploy as a
 *  noun, a condition that stays. A third-person ("then deploys") or passive ("then is deployed") clause is the PR's condition. */
const DEPLOY_FOLLOWUP_IMPERATIVE = /\b(?:so|then|before|afterwards?)\b[\s,]{0,3}deploy(?:\s+(?:it|them|this|that|the|a|an)\b[^.;]*|\s*[.!]?\s*$)/gi;
/** A place or a deployment named in the clause: "then deploy it to production" is still a condition on the deploy. */
const DEPLOY_PLACE = /\b(?:to|in|into|on)\s+(?:production|prod)\b|\b(?:live|generations?|deployed)\b/i;
/** Whether the wait's own words make the deploy a condition. A follow-up clause is cut first ("merges so I can deploy it"); what
 *  remains ("merges to production", "merges and is deployed", "then deploys") still names it the condition. */
const conditionDeploy = (x: string) => DEPLOY_CONDITION.test(x.replace(DEPLOY_FOLLOWUP, "").replace(DEPLOY_FOLLOWUP_IMPERATIVE, (m) => (DEPLOY_PLACE.test(m) ? m : "")));

/** How far back a merge named by its commit is looked for (the deploy facts' own window). */
const MERGE_WINDOW = 30 * DAY;

/** A task the kernel parked in backlog while its wait is armed (wait_parks): whose it is, and where the wait's end puts it. */
type Park = { task: string; agent: string; from_status: string };
const PARK_DDL = `CREATE TABLE IF NOT EXISTS wait_parks (task TEXT PRIMARY KEY, agent TEXT NOT NULL, from_status TEXT NOT NULL, at INTEGER NOT NULL)`;
type AgentRow = { id: string; companyId?: string; status?: string; lifecycleHolds?: string[]; reportsTo?: string | null };
/** An issue as the park logic needs it (Paperclip's single-issue read). */
type ParkedIssue = { id: string; status?: string; assigneeAgentId?: string | null; assigneeUserId?: string | null; companyId?: string; activeRecoveryAction?: { id: string; cause?: string; status?: string; ownerType?: string } | null; executionState?: { status?: string; currentParticipant?: { type?: string; agentId?: string } | null } | null; monitorNextCheckAt?: string | null };
/**
 * Whether an `in_review` issue is one the pinned sweep re-blocks: its review branch acts only on a pending agent
 * execution-review participant (service.ts). Only that shape is parked: the finish gate's own `in_review` (checks.ts
 * holds() reads the status) must stay in review, and so must one carrying the gate's monitor.
 */
const reviewParkable = (i: ParkedIssue) => String(i.status) === "in_review" && i.executionState?.status === "pending" && i.executionState?.currentParticipant?.type === "agent" && Boolean(i.executionState?.currentParticipant?.agentId) && !i.monitorNextCheckAt;

export function createIdle({ db, facts, state, wakes, owner, team = () => false, escalate, product = "", now = Date.now, log = () => {} }: {
  /** kernel.db: a wait's fact, its wake and its park row are one transaction (the status PATCH is the one write outside). */
  db: DatabaseSync;
  facts?: Facts; state: Pick<TaskStateRead, "read">; wakes: Pick<Wakes, "open" | "polls" | "settleOn" | "settleEach" | "mirror">;
  /** The control plane as the owner: the issue read, its status PATCH, a stale recovery hold's resolution, and an agent's status. */
  owner: Api;
  /** Where a wait's question goes (escalate.ts); none: the wait is recorded and nobody is asked. */
  escalate?: Pick<Escalate, "ask" | "record" | "delegator">;
  /** Whether an agent id is a team record (its tasks go to a member; it never runs). */
  team?: (agent: string) => boolean;
  /** The product repository (owner/name): the only repo a deploy wait can mean (generations.ts writes pr.deployed for it alone). */
  product?: string;
  now?: () => number; log?: Log;
}) {
  db.exec(PARK_DDL);
  const q = (sql: string) => db.prepare(sql);
  /** Whether a task's own wait is armed: an open `wait:` wake (a new wait replaces the last; a bound, dropped or replaced one
   *  is no longer open). This is the one definition of "settled wait" here, read from the inbox that also schedules it. */
  const armed = (task: string) => Boolean(q("SELECT 1 FROM wakes WHERE task = ? AND state = 'open' AND key LIKE 'wait:%'").get(task));
  const parkOf = (task: string) => q("SELECT task, agent, from_status FROM wait_parks WHERE task = ?").get(task) as Park | undefined;
  const remember = (task: string, agent: string, from: string) => q("INSERT INTO wait_parks (task, agent, from_status, at) VALUES (?, ?, ?, ?) ON CONFLICT(task) DO UPDATE SET agent = excluded.agent, from_status = excluded.from_status, at = excluded.at").run(task, agent, from, now());
  const forget = (task: string) => q("DELETE FROM wait_parks WHERE task = ?").run(task);
  /**
   * Where an adopted park goes back to, from the fact log: the newest status recorded before the park. The park's own write is a
   * `to: backlog` fact, so that one is skipped — reading only the newest record would read our own park and lose the review.
   */
  const adoptedFrom = (task: string) => {
    for (const r of q("SELECT data FROM facts WHERE subject = ? AND type = 'task.status_changed' ORDER BY seq DESC").all(`task:${task}`) as { data?: string }[]) {
      let to: unknown;
      try { to = (JSON.parse(String(r.data ?? "{}")) as { to?: unknown }).to; } catch { continue; }
      if (to === "backlog") continue;
      return to === "in_review" ? "in_review" : "in_progress";
    }
    return "in_progress";
  };
  /** The status the fact log last recorded for a task. */
  const lastStatus = (task: string) => q("SELECT json_extract(data, '$.to') AS to_, at FROM facts WHERE subject = ? AND type = 'task.status_changed' ORDER BY at DESC, seq DESC LIMIT 1").get(`task:${task}`) as { to_?: string; at: string } | undefined;
  const issue = async (task: string) => {
    const r = await owner("GET", `/api/issues/${encodeURIComponent(task)}`).catch((e: Error) => ({ status: 503, json: { error: e.message } }));
    return r.status === 404 ? null : r.status === 200 ? (r.json as ParkedIssue) : undefined;
  };
  // One task's reconcile passes never overlap (the settle pass, a wait's own park, a task's event): each reads the issue inside its
  // turn, so no pass decides from a status another pass's PATCH is about to change (a row dropped while its park is in flight).
  const lanes = new Map<string, Promise<unknown>>();
  const inLane = <T>(task: string, fn: () => Promise<T>): Promise<T> => {
    const run = (lanes.get(task) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(() => {}, () => {});
    lanes.set(task, tail);
    void tail.then(() => { if (lanes.get(task) === tail) lanes.delete(task); });
    return run;
  };
  /** Waits for `task`'s earlier ask (wait() below) to finish; → the release of this one. */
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
  /**
   * Whether the pinned sweep would leave this agent's work alone: an invokable status, no lifecycle hold, and a healthy org
   * chain (a missing manager, terminated ancestor or cycle also reads as not invokable). A failed read counts as not
   * invokable: then the hold is left to the board. `company`'s agent list is read once per pass (agentsIn).
   */
  // One company's agent list per pass (a status change mid-pass must not be missed: the next pass reads it again).
  let agentsFor = "", agentsIn: Map<string, AgentRow> | undefined;
  const freshAgents = () => { agentsFor = ""; agentsIn = undefined; };
  const agentsOf = async (company: string) => {
    if (agentsIn && agentsFor === company) return agentsIn;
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
    // The org chain, as packages/shared/src/agent-eligibility.ts walks it.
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
   * - a wait armed → `todo`/`in_progress` becomes `backlog` unconditionally: the sweep re-blocks on the holder's invokability
   *   at its own tick, so the status, not a snapshot of the holder, is what keeps it out. `in_review` is parked only in the
   *   shape the sweep acts on (reviewParkable); the row marks the task as the kernel's to restore, once.
   * - no wait → back to where it came from once (from the row), the row going with it — but only when the holder is invokable
   *   now: restoring for an agent the sweep would block straight away is the loop this fixes, so it stays parked until then.
   * - a `blocked` task with a stale `stranded_assigned_issue` hold → resolved, re-parked if it still waits; a hold that cannot
   *   be released yet keeps its row, so the next pass retries it.
   * Every interruption (crash, unknown answer, lost row) is recovered by the next pass. Returns what this pass wrote; each
   * pass re-reads the issue, writes only the transition it named, and drops the row only after the write.
   */
  async function reconcileOne(i: ParkedIssue, p: Park | undefined): Promise<"parked" | "resumed" | "resolved" | undefined> {
    const task = i.id, status = String(i.status ?? "");
    // Who holds the task now, not who held it when it was parked: a task reassigned while it waits is restored only if its
    // current holder is invokable (the row's agent answers for an issue the control plane reports with no assignee).
    const agent = i.assigneeAgentId || p?.agent || "";
    const company = String(i.companyId ?? "");
    if (status === "blocked") {
      // A park row for a task Paperclip already blocked is this loop's own work: release the hold once, then settle it. So is a
      // task with no row whose wait is still armed: the same loop blocked it before the park could land, and the armed wait is
      // what keeps it out once released (it is parked again in this pass). A hold on a task with neither is the board's.
      if (!p && !armed(task)) return undefined;
      // The retryable state is recorded before the hold is resolved, not after the move: the resolve puts the issue in `todo`,
      // and the wait can stop being armed at any point while it is in flight. Without a row, a resolve that landed while its
      // answer was lost — or a follow-up PATCH that failed — would leave `todo` with neither a row nor an open wait to select
      // it again. With one, the next pass finishes whatever this one started (both paths below drop it only on success).
      const from = p ? p.from_status : adoptedFrom(task);
      if (!p) remember(task, agent, from);
      if ((await resolveStale(i, agent)) !== "resolved") {
        // A hold this loop leaves behind keeps its row, so the next pass retries it (resolveStale makes no call until that
        // is safe: a cadence, not a loop); dropping it would leave a task we parked owing a restore. A hold of another cause
        // is the board's, and the row it no longer guards goes.
        if (i.activeRecoveryAction?.cause !== "stranded_assigned_issue") forget(task);
        // The answer was an error: the call may still have landed. If the issue is no longer blocked, the release is done and
        // the move on from `todo` is the rest of this pass's work; if it is still blocked (or unreadable) it stays for the
        // next pass, row and all.
        const after = await issue(task).catch(() => undefined);
        if (!after || after.status === "blocked") return undefined;
      }
      // Re-parked while it still waits: `from` is where the wait's end must put it, not the `todo` the release left.
      if (armed(task)) { await park(task, agent, from); return "resolved"; }
      // The wait can end while the release is in flight (it was armed when this pass read it, and the resolve is a round
      // trip). Restoring is only safe then if the holder is invokable *now*: a pause that landed meanwhile would put the
      // task back in `in_progress` for the sweep to block at its next tick — the loop this change exists to prevent. The
      // release left the issue in `todo`, a status the sweep scans, so it is parked instead, with its row, until the first
      // pass that finds the holder invokable restores it once (the row keeps its origin across the re-park).
      if (!(await invokable(agent, company))) {
        if (!(await park(task, agent, from))) remember(task, agent, from);
        return "resolved";
      }
      // The resolve lands the issue in `todo`, the one scanned status the route accepts, and a task sitting there files a
      // status wake — a second dispatch beside the one the wait's wake already started — so it is moved on in this pass.
      const back = from === "in_review" ? "in_review" : RESUMED;
      const moved = await patch(task, { status: back }).then(() => true, (e: Error) => { log("task wait resume after resolve failed", { task, err: e.message }); return false; });
      if (moved) forget(task);
      return "resolved";
    }
    if (status !== "backlog") {
      if (armed(task) && (PARKABLE.has(status) || reviewParkable(i))) return (await park(task, agent, status === "todo" ? p?.from_status : undefined)) ? "parked" : undefined;
      if (p && !armed(task)) {
        // The resolve that releases a held task lands it in `todo`, and moving it on from there is the rest of that pass's
        // work. If that move's PATCH failed, the row is still here and the issue is still in a scanned status, so this pass
        // finishes the transition and keeps the row until it succeeds — never a row dropped over an issue left in `todo`.
        // `todo` is never a resting place for a task this loop parked: it is the status whose move files a status wake, a
        // second job beside the one the wait's wake started. A row for a task a person moved out of backlog leaves as before.
        if (status === "todo") {
          if (!(await invokable(agent, company))) return undefined;
          const back = p.from_status === "in_review" ? "in_review" : RESUMED;
          const moved = await patch(task, { status: back }).then(() => true, (e: Error) => { log("task wait resume after resolve failed", { task, err: e.message }); return false; });
          // Left in todo with its row: the next pass tries the move again, instead of dropping the row over a swept status.
          if (!moved) return undefined;
          forget(task);
          return "resumed";
        }
        forget(task);
      }
      return undefined;
    }
    if (armed(task)) {
      // A crash between the park's PATCH and its row leaves exactly this: an armed task in backlog with no row. Take it back
      // (the pass's set is open waits and rows, so no other backlog task is read), so the wait's end still restores it once.
      if (!p) { remember(task, agent, adoptedFrom(task)); log("task wait park adopted", { task }); }
      return undefined;
    }
    if (!p) return undefined;
    if (!(await invokable(agent, company))) return undefined;
    await patch(task, { status: p.from_status === "in_review" ? "in_review" : RESUMED });
    forget(task);
    return "resumed";
  }
  /**
   * `todo`/`in_progress` → `backlog` while a wait is armed, row first so no crash leaves a parked issue nothing knows about.
   * A park that did not land is rolled back only on proof: the row is dropped when a read shows the issue is not parked,
   * kept when the outcome is unknown (a write can land and still answer with an error), which is always safe.
   */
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
      // The row stays unless the issue is *read* and found not parked: "unknown" (the read failed too) is not proof the write
      // missed, and dropping the row then would leave a parked task that no pass selects once its wait ends. Keeping it is
      // always safe — an armed wait simply parks the task again, and a row for a task that is not parked is dropped by the
      // next pass (no wait) or by the restore (wait ended).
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
  /**
   * A `stranded_assigned_issue` hold this loop left, released once through `recovery-actions/resolve` (restored → todo), and
   * only when that is safe: its wait is armed (parked again at once) or its holder is invokable. Any other hold, or a holder
   * not invokable with no wait, is `held`: no call, and the caller keeps its row to retry later. A failed call is `failed`:
   * the release may have landed, so the caller reads the issue before deciding.
   */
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
  /** A task's wait still to come (open, not yet due) and the fact that recorded it, or nothing. */
  const waitOf = (task: string) => {
    const w = q("SELECT key, task, agent, cause FROM wakes WHERE task = ? AND state = 'open' AND key LIKE 'wait:%' AND until IS NOT NULL ORDER BY at DESC LIMIT 1").get(task) as OpenWait | undefined;
    const f = w && (q("SELECT seq, at, data FROM facts WHERE subject = ? AND type = 'work.waiting' ORDER BY seq DESC LIMIT 1").get(`wait:${task}`) as { seq: number; at: string; data: string } | undefined);
    if (!w || !f) return undefined;
    let data: { reason?: unknown; note?: unknown; on?: unknown } = {};
    try { data = JSON.parse(f.data) as typeof data; } catch { /* a wait with no readable words: its time still stands */ }
    return { w, seq: f.seq, at: f.at, reason: String(data.reason ?? ""), note: String(data.note ?? ""), on: typeof data.on === "string" ? data.on : "" };
  };
  /** Whether the task has a recorded wait (a `work.waiting` on `wait:<task>`) that no `work.resumed` has ended yet: the wait its
   *  facts carry, whether or not its wake is still open (dispatch may have claimed it). */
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
  /**
   * What happened to something `on` names (see TASK_REF..SHA_REF), recorded after fact `since` (the wait's own: what the kernel
   * learnt after the wait, whatever time the event carries, e.g. a generation's start), as one line; undefined when nothing did.
   * A PR's or an issue's terminal state ends the wait: a close without a merge, a merge, an issue closing (with its reason), or
   * the deploy of a merge. `on` naming the deploy ("goes live", "a generation carries") keeps requiring `pr.deployed`.
   */
  function happened(task: string, on: string, since: number, reason = "", armed = ""): string | undefined {
    for (const ident of new Set(on.match(TASK_REF) ?? [])) {
      const id = (q("SELECT task FROM task_facts_seen WHERE identifier = ?").get(ident) as { task: string } | undefined)?.task;
      if (!id || id === task) continue;
      // Any closure after the wait counts, not only the latest status: a task that closed and was reopened between two settle
      // passes still closed, and the reopen leaves the newest fact reading `todo`. Read the newest closure only for its `to`.
      const s = q("SELECT json_extract(data, '$.to') AS to_, seq FROM facts WHERE subject = ? AND type = 'task.status_changed' AND json_extract(data, '$.to') IN ('done', 'cancelled') AND seq > ? ORDER BY seq DESC LIMIT 1").get(`task:${id}`, since) as { to_?: string; seq: number } | undefined;
      if (s) return `${ident} closed (${s.to_})`;
    }
    // A wait that asks for the merge to be deployed keeps requiring the deploy (a merge alone is not "live"). Deploy words are read
    // with the refs taken out (a repo named `deploy` or `live` is where the thing lives). An `on`'s own words are the wait's
    // condition: "merges and is deployed to production" or "merges to production" still requires the deploy, while an `on` that
    // names only its terminal event ("merges", "closes", "lands") treats deploy words as follow-up context ("merges so I can deploy
    // it", "review the deployment script after merge") — the merge ends it, else a non-product repo that never deploys would sleep to
    // its timer. Only then, or when `on` names no event at all, does the reason's text decide: `on: "acme/product#12"` with "wait
    // until it is live" still requires `pr.deployed`.
    const bare = on.replace(PR_REF, " ").replace(REPO_REF, " ");
    const deploying = conditionDeploy(bare) || (!TERMINAL_WORD.test(bare) && DEPLOY_WORD.test(reason.replace(PR_REF, " ").replace(REPO_REF, " ")));
    // GitHub shares one number space: `owner/repo#N` is a PR and an issue alike, so either recorded after the wait counts. The
    // newest one wins: a PR closed and reopened and merged again ends at the merge, and a close the feed records after a merge it
    // already recorded (the merge's own close, `pr.closed` never follows a `pr.merged` on one subject) is not read as an unmerged
    // close — a settled merge is only ever recorded once per subject.
    type Ended = { subject: string; type: string; reason?: unknown };
    // Only a code host's own fact counts: any module may declare these types, and the kernel stamps the producer into the version
    // (`github/…`, `codehost-local/…`), as generations.ts reads pr.merged.
    const host = `(${CODEHOSTS.map((m) => `substr(version, 1, ${m.length + 1}) = '${m}/'`).join(" OR ")})`;
    // `seq > since` still bounds it to what the kernel learnt after the wait, but the newest *occurrence* wins (`at`, then `seq` for
    // two recorded in the same second): a close and a merge learnt in one pass (a PR closed, reopened and merged between polls) end
    // the wait at the merge whatever order the two facts were recorded in.
    // `at > armed` too (the wait's own fact time): a delayed close from before the wait (the feed now emits a historical close when
    // the PR is already open again) must not end a wait armed after it. `seq > since` keeps it to what the kernel learnt after the
    // wait; `at DESC, seq DESC` makes the newest *occurrence* win for two learnt in one pass (a close then a merge between polls).
    const ending = (where: string, ...args: (string | number)[]) => q(`SELECT subject, type, json_extract(data, '$.state_reason') AS reason FROM facts
      WHERE seq > ? AND at > ? AND type IN ('pr.merged', 'pr.closed', 'issue.closed') AND ${host} AND ${where} ORDER BY at DESC, seq DESC LIMIT 1`).get(since, armed, ...args) as Ended | undefined;
    const say = (r: Ended) => {
      const ref = r.subject.slice(r.subject.indexOf(":") + 1);
      if (r.subject.startsWith("issue:")) return `${ref} closed (${typeof r.reason === "string" && r.reason ? r.reason : "closed"})`;
      return r.type === "pr.closed" ? `${ref} closed without merging` : `${ref} merged`;
    };
    // A bare deploy wait (`PR #12 goes live`, no repo) can only mean the product repo: it is the only repo that deploys, and another
    // repo's #12 closing is not that PR. With no product repo known (a bare kernel world), the old any-repo lookup stands.
    const slug = product.toLowerCase();
    const prs = [...new Set([...on.matchAll(PR_REF)].map((m) => `${m[1]}/${m[2]}#${m[3]}`.toLowerCase()))];
    for (const ref of prs) {
      // A close without a merge is a dead end whatever the wording; a merge only ends a deploy-worded wait once it is deployed.
      const r = ending("lower(subject) IN (?, ?)", `pr:${ref}`, `issue:${ref}`);
      if (r && !(deploying && r.type === "pr.merged")) return say(r);
    }
    // A bare `#N` names one number in every repo. A repo the wait's own words name is where the `#N` belongs (an owner/repo with
    // no number beside it), and it alone is looked in then: another repo's `#12` closing is not the thing this wait named. With
    // no repo named, the newest PR close or merge of that number (the fact a wait armed on `#12` always got). A number only an
    // issue has is no bare PR wait.
    // A sentence-ending period is not the repo's name: "in acme/widgets." still names acme/widgets, and "acme/widgets.sh"
    // (a real repo name) keeps its inner dot. Trailing dots are punctuation, never part of a name GitHub allows.
    const trim = (x: string) => x.replace(/\.+$/, "");
    // A repo named only in the wait's reason ("PR #12 merges" with "waiting for acme/widgets") still scopes the `#N`: the wait's own
    // words then say which repo's number it means, and another repo's `#12` closing does not consume it. A repo `on` names wins: a
    // reason's other repo ("then run the tests in acme/tools") does not widen the lookup.
    // A qualified ref (`acme/widgets#12`, or its `/pull/` URL) also names its repo, which REPO_REF excludes at the `#`: a bare `#12`
    // whose reason says "waiting on acme/widgets#12" is scoped to acme/widgets, not left to any repo's number.
    const repos = (x: string) => [...x.matchAll(PR_REF), ...x.matchAll(REPO_REF)].map((m) => `${trim(m[1]!)}/${trim(m[2]!)}`.toLowerCase()).filter((r) => !r.startsWith("/") && !r.endsWith("/"));
    const onRepos = repos(on);
    const reasonRefs = [...reason.matchAll(PR_REF)].map((m) => ({ repo: `${trim(m[1]!)}/${trim(m[2]!)}`.toLowerCase(), n: m[3]! }));
    const named = new Set(onRepos.length ? onRepos : on.match(BARE_PR) ? repos(reason) : []);
    for (const m of [...on.matchAll(BARE_PR)]) {
      // A qualified ref in the reason with this same number names the repo it belongs to; only when the reason has none is every
      // repo a reason names looked in (an incidental mention of another repo is not this `#N`'s).
      const bound = reasonRefs.filter((r) => r.n === m[1]).map((r) => r.repo);
      const scope = bound.length ? [...new Set(bound)] : named.size ? [...named] : [];
      if (scope.length) {
        for (const repo of scope) {
          const r = ending("lower(subject) IN (?, ?)", `pr:${repo}#${m[1]}`, `issue:${repo}#${m[1]}`);
          if (r && !(deploying && r.type === "pr.merged")) return say(r);
        }
        continue;
      }
      // A bare deploy wait is the product repo's alone (the only repo that deploys); another repo's close is not it.
      const r = slug && deploying
        ? ending("lower(subject) = ?", `pr:${slug}#${m[1]}`)
        : ending("type <> 'issue.closed' AND subject LIKE ?", `pr:%#${m[1]}`);
      if (r && !(deploying && r.type === "pr.merged")) return say(r);
    }
    // Deploy facts are the product repo's alone (generations.ts): a wait an older kernel armed still ends at its deploy.
    // The kernel writes pr.deployed (generations.ts, actor kernel): no module may claim a deploy.
    const deployed = (where: string, arg: string) => q(`SELECT subject, json_extract(data, '$.generation') AS g FROM facts WHERE type = 'pr.deployed' AND actor = 'kernel' AND seq > ? AND ${where} ORDER BY seq LIMIT 1`).get(since, arg) as { subject: string; g: unknown } | undefined;
    const deployNamed = named.size ? [...named] : slug ? [slug] : [];
    const bareDeploys = [...on.matchAll(BARE_PR)].flatMap((m) => deployNamed.length ? deployNamed.map((repo) => deployed("lower(subject) = ?", `pr:${repo}#${m[1]}`)) : [deployed("subject LIKE ?", `pr:%#${m[1]}`)]);
    const deploys = [...prs.map((ref) => deployed("lower(subject) = ?", `pr:${ref}`)), ...bareDeploys];
    const d = deploys.find(Boolean);
    if (d) return `${d.subject.slice(3)} is deployed (generation ${String(d.g)})`;
    for (const sha of new Set(on.match(SHA_REF) ?? [])) {
      // A merge is looked for over the deploy window, not `since`: the commit may have merged before the wait, and a
      // `pr.deployed`/`deploy.applied` after it is what the wait ends at. The merge itself still has to come after the wait
      // (`seq > since`): an older one can only link the sha to a later deploy, never satisfy the merge wait.
      const after = new Date(now() - MERGE_WINDOW).toISOString();
      const merges = q(`SELECT subject, seq, at FROM facts WHERE type = 'pr.merged' AND at > ? AND json_extract(data, '$.sha') LIKE ? AND ${host} ORDER BY at`).all(after, `${sha}%`) as { subject: string; seq: number; at: string }[];
      for (const m of merges) {
        const d2 = deployed("lower(subject) = ?", m.subject.toLowerCase());
        if (d2) return `${sha} (${d2.subject.slice(3)}) is deployed (generation ${String(d2.g)})`;
        // A merge is the terminal state when the wait did not name the deploy (the merge that is not live is the stall this ends).
        // Its occurrence must be after the wait too: a merge at 10:00 learnt by a poll at 10:02 (after a wait armed at 10:01) is not
        // the wait's outcome, while it may still link an older sha to a later deploy above.
        if (!deploying && m.seq > since && m.at > armed) return `${sha} (${m.subject.slice(3)}) merged`;
      }
      const g = q("SELECT json_extract(data, '$.generation') AS g FROM facts WHERE type = 'deploy.applied' AND version = 'good' AND seq > ? AND json_extract(data, '$.product') LIKE ? ORDER BY seq LIMIT 1").get(since, `${sha}%`) as { g: unknown } | undefined;
      if (g) return `generation ${String(g.g)} is deployed at ${sha}`;
    }
    return undefined;
  }
  /** Each wait still to come whose `on` names something that has happened since it was recorded is made due (happened). */
  function early() {
    for (const { task } of q("SELECT DISTINCT task FROM wakes WHERE state = 'open' AND key LIKE 'wait:%' AND until IS NOT NULL").all() as { task: string }[]) {
      try {
        const x = waitOf(task);
        const why = x?.reason === "agent_wait" && x.on ? happened(task, x.on, x.seq, x.note, x.at) : undefined;
        if (x && why) due(x.w, why);
      } catch (e) { log("task wait early end failed", { task, err: (e as Error).message }); }
    }
  }
  /** One reconcile pass over every task with a park row or an armed wait (reconcileOne, each in its own try: one failure never
   *  hides the others). Waits whose event happened are made due first (early). */
  async function settle() {
    early();
    freshAgents();
    const tasks = new Set<string>([
      ...(q("SELECT DISTINCT task FROM wakes WHERE state = 'open' AND key LIKE 'wait:%'").all() as { task: string }[]).map((r) => r.task),
      ...(q("SELECT task FROM wait_parks").all() as { task: string }[]).map((r) => r.task),
    ]);
    const out = { parked: [] as string[], resumed: [] as string[], resolved: [] as string[] };
    for (const task of tasks) {
      try {
        // Parked in backlog with its row while its wait is armed (the issue mirror says so): nothing for this pass to do, so
        // nothing is read. Every other state is read whole (the hold and its recovery action are on the issue only).
        if (wakes.mirror(task)?.status === "backlog" && armed(task) && parkOf(task)) continue;
        const did = await inLane(task, async () => {
          const i = await issue(task);
          // Only a 404 (gone) or a closed task drops the row: an unread issue is a failure, and dropping its row would
          // strand a parked task in backlog with nothing to restore it.
          if (i === null || (i && CLOSED.has(String(i.status)))) { forget(task); return undefined; }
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
  const api = {
    /**
     * The job's own task waits (or, with `task`, another open task its agent holds: a sweep asking on its part of the owner's task): `reason` (its words), `until` (ISO) and/or `on` (the event it waits for); `for` owner or
     * delegator, with the `question` they answer (`asked: true`, with `for: owner`: the question went already, notify's decision or the agent's own reply, so it is recorded and not sent when it may go to them directly; `handoff: true` marks a wait on the owner's reply to a handoff).
     */
    async wait(job: { agent: string; key: string; task: string }, b: { reason?: unknown; until?: unknown; on?: unknown; task?: unknown; for?: unknown; question?: unknown; detail?: unknown; asked?: unknown; handoff?: unknown }) {
      const reason = typeof b.reason === "string" ? b.reason.trim().slice(0, 300) : "";
      const on = typeof b.on === "string" ? b.on.trim().slice(0, 200) : "";
      const who = b.for === undefined ? undefined : b.for === "owner" || b.for === "delegator" ? b.for : null;
      const question = typeof b.question === "string" ? b.question.trim().slice(0, 1500) : "";
      if (!reason) throw fail(400, "bad_request", "send {reason, until?, on?, for?, question?}: why the task waits");
      if (who === null) throw fail(400, "bad_request", "for is owner or delegator");
      if (who && !question) throw fail(400, "bad_request", "a wait for the owner or the delegator sends the question it answers");
      // `detail`: the text the question is about (notify's, e.g. a draft to send), shown beside it; never without a question.
      const detail = typeof b.detail === "string" ? b.detail.trim() : "";
      if (b.detail !== undefined && (typeof b.detail !== "string" || !detail || detail.length > 2000)) throw fail(400, "bad_request", "detail is 1 to 2000 characters of text");
      if (detail && !question) throw fail(400, "bad_request", "detail goes with the question it is about");
      // `asked`: the question went to the owner already (notify's decision, the agent's own reply): recorded, never sent again,
      // when it may go to them directly; otherwise the chief of staff gets it (escalate.ts).
      const asked = b.asked === true;
      if (asked && (who !== "owner" || !question)) throw fail(400, "bad_request", "asked: true goes with for: owner and the question that was asked");
      // The task that waits: the job's own, or one named that its agent holds and is open (the wait, its ask and its wake are
      // that task's, and the owner's answer there wakes the agent on it). A task that is neither is refused; a read that fails
      // now (a 5xx, a timeout) is a 503 to try again, never a refusal.
      let task = job.task;
      if (b.task !== undefined) {
        const r = await owner("GET", `/api/issues/${encodeURIComponent(String(b.task).slice(0, 100))}`).catch((e: Error) => { throw fail(503, "unavailable", `reading the task: ${e.message}`); });
        if (r.status !== 200 && r.status !== 404) throw fail(503, "unavailable", `reading the task: the control plane answered ${r.status}; try again`);
        const named = r.status === 200 ? (r.json as { id?: unknown; status?: unknown; assigneeAgentId?: unknown }) : undefined;
        const own = named?.id === job.task || (typeof named?.id === "string" && named.assigneeAgentId === job.agent && !CLOSED.has(String(named.status)));
        if (!own) throw fail(409, "refused", "a wait is recorded on this job's own task, or another open task assigned to you, only");
        task = String(named!.id);
      }
      const caller = { ...job, task };
      const t = now();
      // The deadline is validated before anything is sent: a question the recipient gets must arm a wait, never arrive for a call
      // that then fails. Its failure is held, though: a retry of the open question reuses that wait and its own `until`, so a
      // stale or malformed deadline on that retry is not this call's to use.
      const deadline = (): number => {
        let until: number;
        if (b.until !== undefined) {
          // An instant: a zone-less time would be read in the host's zone, so it carries Z or an offset.
          until = typeof b.until === "string" && ZONED.test(b.until) ? Date.parse(b.until) : NaN;
          if (!Number.isFinite(until) || until < t + MIN_WAIT) throw fail(400, "bad_request", "until is an ISO time with Z or an offset (2026-11-28T09:00Z), at least 15 minutes ahead");
          if (until > t + MAX_WAIT) throw fail(400, "bad_request", "until is at most 7 days ahead: wait again then if it still waits");
        } else if (who) until = t + MAX_WAIT;
        else if (on) until = t + DAY;
        else throw fail(400, "bad_request", "send until (an ISO time, at most 7 days ahead) or on (the event it waits for)");
        return until;
      };
      let until = NaN;
      let deadlineError: Error | undefined;
      try { until = deadline(); } catch (e) { deadlineError = e as Error; }
      // One ask per task at a time, from the open-ask check through the recorded wait: two calls at once can't both find no open
      // ask and send under the same episode (the second question lost to the first's filing while its wait replaces the first's).
      const done = await askTurn(caller.task);
      try {
        // Asked first: a question that can't be sent now fails the call (the agent tries again), never a silent wait. The
        // kernel picks who settles it (escalate.ts); an `asked` question that may not go to the owner directly goes there too.
        // A handoff (task_handoff on the agent's part of the owner's own task) is a report on their task, not a question: it waits
        // on them as before.
        const r = who && escalate && b.handoff !== true ? await escalate.ask(caller.task, who, question, asked, () => { if (deadlineError) throw deadlineError; }, detail || undefined) : undefined;
        if (r?.sent === "limit") throw fail(429, "rate_limited", "You have asked the Fleet Steward or the chief of staff too many questions today: nothing was sent and this task's wait is unchanged. Decide with your handbook, brief and advisor, and note the assumption in your result.");
        // One open ask per task: a different question while the recorded one is unanswered fails the call, actionably (escalate.ask
        // answers only a retry of the same question). A state that can't be read now fails the call too.
        if (r?.sent === "open" && r.to) throw fail(409, "conflict", `This task's earlier question is still open with ${r.to}: tell that recipient to answer it, or finish the work that asks, then ask again. Nothing was sent and this task's wait is unchanged.`);
        if (r?.sent === "open") throw fail(503, "unavailable", "This task's ask state can't be read now, so nothing was sent and this task's wait is unchanged. Try again.");
        if (r?.sent === "ambiguous") throw fail(409, "conflict", "This task's earlier question is still open, but its recipient can't be told apart from the record (it was asked before the kernel recorded the exact destination), so nothing was sent: have that question answered with a comment on the task, then ask again.");
        // The chief of staff's own ask on a task the owner isn't on has no recipient left but the owner: a handback stays on the task.
        if (r?.sent === "chief") throw fail(409, "chief_decision", "A decision form on this task reaches the owner; use `task_wait` `for: delegator` or a comment on the task.");
        // A retry of the question already open reuses that wait: nothing is sent, nothing recorded, and its own deadline stands. The
        // deadline reported is the one the gate read from the row that proved the ask open, never a fresh one no wait carries and
        // never a second read that could differ; when that row carries none, none is claimed (the held deadline is not this call's
        // either, since nothing new was armed).
        if (r?.sent === "same" || r?.sent === "asked-open") {
          return {
            waiting: true, ...(r.until ? { until: r.until } : {}), to: r.to as AskTo, asked: true,
            ...(r.sent === "asked-open" ? { note: `The owner already has this question, and this task's earlier question is still open with ${r.to as AskTo}: both replies land on the task and wake you.` } : {}),
          };
        }
        if (deadlineError) throw deadlineError;
        const to = r?.to ?? (who === "owner" ? "owner" : "delegator");
        // A marker only for a question the kernel actually asked: a handoff, or an ask that found the task gone, records none, so
        // it can't later block a real question as "still open" with a recipient nobody wrote to.
        const askedOf = r && (r.sent === "asked" || r.sent === "recorded") ? (r.to as AskTo) : undefined;
        // The wait's fact and its wake in one transaction: a wait that can't be recorded fails the call (the agent tries again).
        inTx(db, "task_wait", () => {
          if (askedOf) escalate!.record(caller.task, askedOf, t);
          // A wait the kernel didn't ask (a handoff, or an ask that found the task gone) leaves no ask for a later gate to read: the
          // marker of an earlier ask would otherwise pair with this wait's own question and hold the task against a real question.
          else if (escalate && who) db.prepare("DELETE FROM escalations WHERE key = ?").run(`ask:${caller.task}`);
          // A replacement can arrive in the same millisecond as the wait it replaces: give its fact and wake their own id, or
          // both are dropped as duplicates and the task keeps the old question. The suffix also makes the wake replace the old one.
          let n = 0;
          while (facts && !facts.record({ type: "work.waiting", subject: `wait:${caller.task}`, version: `wait@${t}${n ? `:${n}` : ""}`, at: iso(t), actor: `agent:${caller.key}`, task: caller.task, data: { reason: who ? (to === "owner" ? "owner_wait" : "delegator_wait") : "agent_wait", note: reason, until: iso(until), ...(r?.agent && to !== "owner" ? { agent: r.agent } : {}), ...(on ? { on } : {}), ...(question ? { question } : {}), ...(detail ? { detail } : {}), ...(b.handoff === true ? { handoff: true } : {}) } })) n++;
          // The wait episode is in the wake key too: two replacements with the same `until` but a different millisecond must
          // still be different wakes, or the later one is dropped as a duplicate and the task keeps the old one.
          wakes.open({ key: `wait:${caller.task}:${until}:${t}${n ? `:${n}` : ""}`, task: caller.task, agent: caller.agent, cause: `wait: ${reason}`.slice(0, 200), at: until, replaces: `wait:${caller.task}:`, author: `agent:${caller.key}` });
        });
        // The wait is durable now; the issue is parked at once so the pinned recovery sweep (next tick: 60–90 s) never reads an
        // armed wait as stranded work, whoever holds the task and whatever the holder's status does while it waits. A write that
        // fails is logged and retried on the next settle pass: never a reason to fail the wait the agent already relies on.
        freshAgents();
        await inLane(caller.task, async () => {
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
      // First the waits: a task whose wait is armed stays out of the sweep's eligible set, and one whose wait ended is restored
      // once (settle). A failure here never stops the idle sweep below.
      await settle().catch((e: Error) => log("task wait settle failed", { err: e.message }));
      const t = now(), opened: string[] = [];
      // A task with an idle wake still open or claimed (dispatch hasn't taken or dropped it) is already woken: a second row under
      // a new key is never dispatched (one starter per task) and would only spend a daily attempt. Read once for the whole pass.
      const pending = new Set((q("SELECT task FROM wakes WHERE state IN ('open', 'claimed') AND key LIKE 'idle:%'").all() as { task: string }[]).map((r) => r.task));
      // Any other wake still open or claimed (a scheduled run for tomorrow, a comment's) already has a starter: an idle wake now would
      // race it. Only a `history_expired` task reads this (taskState.ts:86 returns before a scheduled wake is read), and the key here
      // is not idle's, so it is a different set.
      const other = new Set((q("SELECT task FROM wakes WHERE state IN ('open', 'claimed') AND key NOT LIKE 'idle:%' AND key NOT LIKE 'wait:%' AND task IS NOT NULL").all() as { task: string }[]).map((r) => r.task));
      // A `history_expired` task's state is read before its own job facts (taskState.ts:86), so a task that lost its creation fact
      // and is running a job still reads idle: never wake one whose job is running or queued (that would start a second run). The
      // live jobs table covers the window before `queueFacts` writes `job.queued` (an admitted row a comment started, its computer
      // still starting), which the facts alone miss.
      const busy = new Set((q("SELECT DISTINCT task FROM facts WHERE task IS NOT NULL AND type IN ('job.queued', 'job.started', 'job.ended') AND seq IN (SELECT MAX(seq) FROM facts WHERE type IN ('job.queued', 'job.started', 'job.ended') GROUP BY task) AND type <> 'job.ended'").all() as { task: string }[]).map((r) => r.task));
      const work = (task: string, freshQueued = false) => {
        if (busy.has(task)) return true;
        try { if ((q("SELECT 1 AS x FROM jobs WHERE task = ? AND state IN ('admitted', 'running') LIMIT 1").get(task))) return true; } catch { /* no jobs table (a bare idle world) */ }
        return freshQueued && Boolean(q("SELECT 1 AS x FROM facts WHERE task = ? AND type = 'job.queued' AND seq > (SELECT COALESCE(MAX(seq), 0) FROM facts WHERE task = ? AND type IN ('job.started', 'job.ended')) LIMIT 1").get(task, task));
      };
      /** A card this task filed that is still open (filed, waiting on the reviewer or the owner): its decision is the task's next step. */
      const undecided = (task: string) => {
        try { return Boolean(q("SELECT 1 AS x FROM records WHERE task = ? AND state IN ('review', 'owner', 'approved') AND COALESCE(decided_at, created_at) > ? LIMIT 1").get(task, new Date(t - TTL_MS).toISOString())); } catch { return false; }
      };
      /** Any wake (idle or not) open or claimed for the task right now: a second wake would race the starter it already has. */
      const openWake = (task: string) => Boolean(q("SELECT 1 AS x FROM wakes WHERE task = ? AND state IN ('open', 'claimed') LIMIT 1").get(task));
      // When the idle wake that bound this task ended: its job's `job.ended`, when it bound a job (the bound fact names the job), else
      // the bound or dropped fact's own time (a drop says when the dispatcher gave it up).
      const idleEnd = (task: string, at: string) => {
        const f = q("SELECT json_extract(data, '$.job') AS job FROM facts WHERE task = ? AND type = 'wake.bound' AND at = ? AND subject LIKE 'wake:idle:' || ? || ':%' ORDER BY seq DESC LIMIT 1").get(task, at, task) as { job?: string } | undefined;
        if (!f?.job) return Date.parse(at);
        const end = q("SELECT at FROM facts WHERE type = 'job.ended' AND subject = ? ORDER BY seq DESC LIMIT 1").get(`job:${f.job}`) as { at: string } | undefined;
        return end ? Math.max(Date.parse(at), Date.parse(end.at)) : Date.parse(at);
      };
      for (const i of state.read({ open: true }).tasks) {
        // A `history_expired` task's own `since` is its oldest fact and never moves, so its retry is measured from the end of its
        // last idle wake (`swept_since`) when that is later: a wake dropped at 10:05 is not re-filed at 10:16 because `since` read
        // 09:00, and the key moves with that end so the dropped wake's retry is a new row. A wake bound to a job is measured from the
        // job's own end: a 20-minute run that leaves the task open must not be read as idle from the wake's bind time, which the
        // running-job guard had only been hiding, and start a second run the moment that job ends.
        const swept = i.reason === "history_expired" && i.swept_since ? idleEnd(i.task, i.swept_since) : 0;
        const since = Math.max(Date.parse(i.since), swept);
        // Idle with nothing pending (or a wake nothing took) and an agent holds it; an owner's or unassigned task is not read.
        if (!IDLE_REASONS.has(i.reason) || !i.holder || i.holder === "owner" || t - since < IDLE_AFTER_MS || (i.reason === "history_expired" && (pending.has(i.task) || other.has(i.task) || work(i.task)))) continue;
        try {
          // Only a task the issue mirror reports in a status this sweep acts on (or one it hasn't seen) is read.
          const seen = wakes.mirror(i.task)?.status;
          if (seen && !SWEPT.has(seen) && seen !== "in_review") continue;
          const r = await owner("GET", `/api/issues/${encodeURIComponent(i.task)}`);
          const task = r.json as { status?: string; assigneeAgentId?: string | null };
          // In review with nothing running, filed or waiting on it (a merge that landed after
          // the last job): the holder has nothing left to do, so the one who delegated it decides, once per stretch.
          // Only once the state read the sweep started from includes the review (its `since` is then this stretch's), never while an
          // agent reviewer is pending on it or the control plane monitors it, and never against the holder's wake cap.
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
          // Re-read the task's live work just before filing (the state read is from this pass's start): a job (or a fresh `job.queued`)
          // may have started since, and an idle wake over it would outlive the run and start a second one. An undecided card is the
          // same: its agent filed it and ended its job, so the task waits on a decision (task-state reads an open record as not idle),
          // and waking it would restart work already put to the owner or the reviewer.
          if (i.reason === "history_expired" && (openWake(i.task) || work(i.task, true) || undecided(i.task))) continue;
          // Keyed by when it became idle: a wake the dispatcher drops makes it orphaned again from then, so it is woken again
          // 15 minutes later, up to the daily cap (then the steward raises it).
          // A `history_expired` task's `since` is its oldest fact and never moves, so its key carries the end of its last idle
          // wake (the task state's `swept_since`). That end is read only once the wake is bound, dropped or replaced: while it is
          // still open or claimed, `swept_since` is when it was opened, and filing from that would open a second wake the task's
          // one dispatcher never takes (each sweep spending a daily attempt). An older task state that lacks `swept_since` falls
          // back to the count.
          // The progress instant is in the key too: a `pr.pushed` (a module fact) leaves `since` where it was, and without it a reset
          // would re-use an earlier wake's key and open nothing.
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
    /**
     * The owner moved `task` to todo on the board (cp.ts createBoardCp): its agent's wait is due now, whatever it waits for (its
     * own time, an event, or the owner's or the delegator's answer): the owner's move wakes the agent (owner, 2026-11-29).
     */
    reopened(task: string) {
      const x = waitOf(task);
      // A recorded wait ends here without being answered: task state reads this as the end of an answer wait too (work.resumed),
      // and that must not depend on its wake still being open: dispatch may have claimed the wake (an answer wait is often due at
      // its deadline) before the owner's move landed, and the task would then stay in owner_wait and hold its next question.
      if (waitingRecorded(task)) {
        const t = now();
        facts?.record({ type: "work.resumed", subject: `wait:${task}`, version: `resumed@${t}`, at: iso(t), actor: "kernel", task, data: { reason: "owner_reopened" } });
      }
      if (x) due(x.w, "the owner moved this task to todo");
    },
    /**
     * One task's reconcile, from its own issue as Paperclip just reported it (wakes.ts event): a task put back into a scanned
     * status while its wait is armed is parked again at once, not at the next settle tick, so the recovery sweep's own tick
     * never sees a settled wait it could act on. Only tasks with an armed wait or a park row do anything.
     */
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
  // The task's own Paperclip event re-parks a restored wait at once (wakes.ts event → settleOne), so the sweep's 60–90 s tick
  // never sees a settled wait in a status it scans; the post-poll pass and the 5-minute idle sweep are the backstops.
  wakes.settleOn?.(api.settleOne);
  wakes.settleEach?.(api.settle);
  return api;
}
export type Idle = ReturnType<typeof createIdle>;
