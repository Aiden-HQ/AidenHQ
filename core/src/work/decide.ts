import type { Actor, AgentId, AnswerVerdict, Authority, Input, RunEndCode, TaskId, UserId, WriteId } from "../kinds/index.ts";
import { backoff } from "../../sdk/src/backoff.ts";

// The task and pending-work rows of the transition table, as pure reducers. The shells in index.ts load a row under
// lock, apply one of these and write the result back with the effects in the same transaction.

export type Requester = { kind: "agent"; agent: AgentId; task: TaskId } | { kind: "owner" };
// A wait with no `run` is detached: no suspended run waits on it, so its end enqueues the assignee instead of resuming a
// run. A detached decision wait is a self-task holding a write made elsewhere; a detached reply wait is an imported
// owner wait (E8-6). A delivery wait is always a run's (an earlier kernel's).
/** The module that asked the owner for a run, and the authority that run had: what the end of its question carries (`settleAsk`). */
export type Asker = { module: string; authority: Authority; tools?: string[] | undefined };
export type WaitOn =
  | { kind: "reply"; run?: string | undefined; wait: string; requester: Requester; asker?: Asker | undefined }
  | { kind: "decision"; run?: string | undefined; wait: string; decision: string; write?: WriteId | undefined }
  | { kind: "delivery"; run: string; wait: string; write: WriteId };
export type Status = "open" | "waiting_owner" | "done" | "cancelled";
export const isOpenTask = (status: string | null | undefined): boolean => status === "open" || status === "waiting_owner";
export type Assignee = { agent: AgentId } | { user: UserId };
// Who filed the task: an agent's `task_create`, or a module's subscriber (a module is not an agent, so it gets an event, not a part).
export type Filer = { kind: "agent"; agent: AgentId } | { kind: "module"; module: string };
// `run` is the current assignee's live run (its pending row's `live_run`), so a reassignment can supersede it.
// `parked`: the task sits on a team address no member can take, so a comment wakes nobody until it is assigned again.
export type TaskState = { status: Status; assignee: Assignee; waiting: WaitOn | null; run: string | null; parked?: boolean; filer?: Filer };

export type TaskEvent =
  // `starts: false`: an agent that is neither the task's asker nor a fleet overseer wrote it, so it starts no work (the sender is told once).
  // `fromRoutine`: written from a routine's run of another task (a check-in): new input even from the assignee.
  // `operator`: the owner's operator posted it for them (set in code, see `comment`).
  // `attach`: context only, recorded on the task and waking nothing.
  // `oneRunClosed`: the task was closed by the one-run rule and this system comment is a module's wait ending on it, so it reopens
  // rather than losing the news the run waited on (a module wait ends in the module's transaction, before the kernel applies its comment).
  // `requeue`: the assignee's own comment is new input (a put-back in work, or a retry of its parked item), never ordinary output.
  | { kind: "comment"; id?: string; from: Actor; fromTask?: TaskId; fromRoutine?: boolean; authority: Authority; ownerPrincipal: boolean; body: string; operator?: boolean; starts?: boolean; attach?: boolean; oneRunClosed?: boolean; requeue?: boolean }
  // `quiet`: no `assigned` input (a rebalance's move). `parked`: the task sits on a team address no member can take, so nothing
  // carries over and nobody wakes.
  | { kind: "assign"; to: Assignee; by: Actor; authority: Authority; quiet?: boolean; parked?: boolean }
  | { kind: "wait"; on: WaitOn }
  | { kind: "decided"; payload: unknown; detached?: Input }
  | { kind: "delivery_resolved"; payload: unknown }
  | { kind: "wait_expired"; wait: string }
  // The module that asked ends its own question, with what came of it as the agent's input.
  | { kind: "ask_settled"; wait: string; input: Input; tools?: string[] | undefined }
  // A run ended (failed, refused or stopped): a wait it held can no longer be answered, so it goes, with nobody to resume.
  | { kind: "run_ended"; run: string }
  | { kind: "close"; as: "done" | "cancelled" }
  | { kind: "reopen"; by: Actor; authority: Authority };

export type TaskEffect =
  // `tools`: the recipe scope of the run this input carries on.
  | { kind: "enqueue"; agent: AgentId; input: Input; comment?: string; tools?: string[] }
  | { kind: "signal"; wait: string; payload: unknown }
  | { kind: "supersede"; run: string }
  | { kind: "retire_pending"; agent: AgentId }
  // A reassignment: what `from` owed (its open item included) moves to `to`, then `input` (the `assigned` wake) joins it. With no
  // agent `to`, `from`'s work is retired.
  | { kind: "hand_over"; from?: AgentId; to?: AgentId; input?: Input }
  // `body`: typed facts for the log (never text), e.g. which kind of wait a task now waits on.
  // `supersededRun`: the run this transition superseded (a close).
  | { kind: "event"; event: string; body?: Record<string, string>; supersededRun?: string }
  // The owner answered a task it holds: the filer runs on its own part, which carries the words as input.
  | { kind: "filer_part"; agent: AgentId; input: Input; comment?: string }
  // A module filed it: a workspace event its subscriber may read.
  | { kind: "owner_replied"; module: string; comment?: string }
  // The agent whose comment started nothing is told, once, whom to ask.
  | { kind: "redirect"; agent: AgentId }
  // The owner hears of it (recorded through the one notice recorder).
  | { kind: "notice"; key: string; notice: { kind: "info"; text: string } };

const agentOf = (a: Assignee): AgentId | undefined => ("agent" in a ? a.agent : undefined);
const closed = (s: Status) => s === "done" || s === "cancelled";

export function taskStep(t: TaskState, e: TaskEvent): { state: TaskState; effects: TaskEffect[] } {
  const agent = agentOf(t.assignee);
  const enqueue = (input: Input, comment?: string, tools?: string[]): TaskEffect[] => (agent ? [{ kind: "enqueue", agent, input, ...(comment ? { comment } : {}), ...(tools ? { tools } : {}) }] : []);
  switch (e.kind) {
    case "comment": {
      // Context only: the comment is on the task and nothing wakes, resumes or reopens.
      if (e.attach) return { state: t, effects: [] };
      const input: Input = { sender: e.from, authority: e.authority, body: { kind: "comment", body: e.body, ...(e.operator ? { operator: true } : {}) } };
      // The assignee's own words are its output, never new input for it, except a check-in's (a routine's run) on another task.
      const own = e.from.kind === "agent" && e.from.agent === agent && e.fromRoutine !== true && e.requeue !== true;
      if (t.waiting?.kind === "reply" && repliesTo(t.waiting.requester, e)) {
        if (t.waiting.run === undefined) return { state: { ...t, status: "open", waiting: null }, effects: [...enqueue(input, e.id, t.waiting.asker?.tools), { kind: "event", event: "task.replied" }] };
        // Who answered, so the run's final reply goes back where the owner answered.
        const payload = { body: e.body, authority: e.authority, sender: e.from, ...(e.operator ? { operator: true } : {}) };
        return { state: { ...t, status: "open", waiting: null }, effects: [{ kind: "signal", wait: t.waiting.wait, payload }, { kind: "event", event: "task.replied" }] };
      }
      const quiet = e.starts === false && e.from.kind === "agent" && !own;
      if (closed(t.status)) {
        const reopens = e.authority === "owner" || (e.oneRunClosed === true && e.from.kind === "system");
        if (!reopens || quiet) return { state: t, effects: [] };
        return { state: { ...t, status: "open" }, effects: [...(t.parked ? [] : enqueue(input, e.id)), { kind: "event", event: "task.reopened" }] };
      }
      if (quiet && e.from.kind === "agent") return { state: t, effects: [{ kind: "redirect", agent: e.from.agent }] };
      // The owner answered a task it holds and no agent is its assignee: the filer hears it on its own part, never on this task.
      // A task waiting on an agent's reply is that agent's to answer, so it keeps the branch above.
      if (!agent && t.waiting?.kind !== "reply" && e.ownerPrincipal && t.filer) {
        const effects: TaskEffect[] = t.filer.kind === "agent"
          ? [{ kind: "filer_part", agent: t.filer.agent, input, ...(e.id ? { comment: e.id } : {}) }]
          : [{ kind: "owner_replied", module: t.filer.module, ...(e.id ? { comment: e.id } : {}) }];
        return { state: t, effects };
      }
      return { state: t, effects: own || t.parked ? [] : enqueue(input, e.id) };
    }
    case "assign": {
      const effects: TaskEffect[] = t.run ? [{ kind: "supersede", run: t.run }] : [];
      const next = e.parked ? undefined : agentOf(e.to);
      const input: Input | undefined = next && !e.quiet ? { sender: e.by, authority: e.authority, body: { kind: "assigned" } } : undefined;
      if (agent || next) effects.push({ kind: "hand_over", ...(agent ? { from: agent } : {}), ...(next ? { to: next } : {}), ...(input ? { input } : {}) });
      effects.push({ kind: "event", event: "task.assigned" });
      const status = t.status === "waiting_owner" ? "open" : t.status;
      return { state: { status, assignee: e.to, waiting: null, run: null }, effects };
    }
    case "wait": {
      const toOwner = e.on.kind === "delivery" || (e.on.kind === "reply" && e.on.requester.kind === "owner");
      return { state: { ...t, status: "waiting_owner", waiting: e.on }, effects: [{ kind: "event", event: toOwner ? "task.waiting_owner" : "task.waiting", body: { on: e.on.kind } }] };
    }
    case "decided": {
      if (t.waiting?.kind !== "decision") return { state: t, effects: [] };
      if (t.waiting.run === undefined) return { state: { ...t, status: "open", waiting: null }, effects: e.detached ? enqueue(e.detached) : [] };
      return { state: { ...t, status: "open", waiting: null }, effects: [{ kind: "signal", wait: t.waiting.wait, payload: e.payload }] };
    }
    case "delivery_resolved": {
      if (t.waiting?.kind !== "delivery") return { state: t, effects: [] };
      return { state: { ...t, status: "open", waiting: null }, effects: [{ kind: "signal", wait: t.waiting.wait, payload: e.payload }] };
    }
    case "wait_expired": {
      if (t.waiting?.wait !== e.wait) return { state: t, effects: [] };
      // A wait no run holds (a question a box run asked, then ended its turn) wakes the agent: its question went unanswered.
      const woken = t.waiting.run === undefined ? enqueue({ sender: { kind: "system" }, authority: "external", body: { kind: "wait_expired", wait: e.wait } }) : [];
      return { state: { ...t, status: "open", waiting: null }, effects: [...woken, { kind: "notice", key: `wait.expired:${e.wait}`, notice: { kind: "info", text: "A question waiting for an answer ran out of time, so the agent carried on without one." } }] };
    }
    case "ask_settled": {
      if (t.waiting?.kind !== "reply" || t.waiting.wait !== e.wait) return { state: t, effects: [] };
      return { state: { ...t, status: "open", waiting: null }, effects: enqueue(e.input, undefined, e.tools) };
    }
    case "run_ended": {
      if (t.waiting?.run !== e.run) return { state: t, effects: [] };
      return { state: { ...t, status: t.status === "waiting_owner" ? "open" : t.status, waiting: null }, effects: [] };
    }
    case "close": {
      const effects: TaskEffect[] = t.run ? [{ kind: "supersede", run: t.run }] : [];
      if (agent) effects.push({ kind: "retire_pending", agent });
      return { state: { ...t, status: e.as, waiting: null, run: null }, effects: [...effects, { kind: "event", event: `task.${e.as}`, ...(t.run ? { supersededRun: t.run } : {}) }] };
    }
    case "reopen": {
      if (!closed(t.status)) return { state: t, effects: [] };
      const input: Input = { sender: e.by, authority: e.authority, body: { kind: "reopened" } };
      return { state: { ...t, status: "open" }, effects: [...(t.parked ? [] : enqueue(input)), { kind: "event", event: "task.reopened" }] };
    }
    default: {
      const never: never = e;
      return never;
    }
  }
}

// Only the requester's own words resume a reply wait: the owner principal for the owner, the requesting agent's attempt
// on the requesting task for a child. Inherited owner authority on an agent's comment never counts.
function repliesTo(r: Requester, e: { from: Actor; fromTask?: TaskId; ownerPrincipal: boolean }): boolean {
  if (r.kind === "owner") return e.ownerPrincipal;
  return e.from.kind === "agent" && e.from.agent === r.agent && e.fromTask === r.task;
}

// `gen`: the item's execution generation. A failed or interrupted execution keeps its item (its range, effect keys and origin),
// and the next one runs as the next generation on a fresh box, over the whole owed range.
export type Item = { id: string; fromRev: bigint; toRev: bigint; originKey: string; gen: number };
export type PendingState = {
  agent: AgentId;
  task: TaskId;
  revision: bigint;
  acked: bigint;
  // The contiguous revisions above `acked` due by the transition's time: spawnIfDue claims only these, so an input
  // due at a later slot stays out of a retry or batch until its own time.
  dueRev: bigint;
  // When the first input after the current item is due, for a finished or stopped item to wait for.
  afterDue: Date | null;
  dueAt: Date;
  liveRun: string | null;
  item: Item | null;
  seq: number;
  fails: number;
  // Set while the item is parked: a failure that is not machinery waits for newer input or an explicit Retry.
  failedRev: bigint | null;
  // The agent already holds max_parallel active runs on its other tasks: this row may not spawn now (it stays eligible).
  atCap?: boolean;
  // The agent is off: its input stays owed, and runs when it is back (an attempt it could not run would only be refused).
  agentOff?: boolean;
  // The task is closed or no longer this agent's: nothing spawns for it (its input is retired with the close or move).
  targetGone?: boolean;
  // The item's last run ended on a fault: while it waits for its retry, newer due input starts it at once, as it would a parked item.
  faulted?: boolean;
};
/** How an execution that did not finish ends: machinery that lost it, or an agent asking to retry later, resumes by itself; anything else parks until new input or Retry. */
// `fault`: the one retry after the run's own fault (`FAULTS`): it waits out the backoff, but newer due input never waits for it.
export type Recovery = { kind: "resume"; at?: Date; fault?: true } | { kind: "park" };
/** The ends another run of the same work may get past, retried once per input by itself (`claimFaultRetry`). */
export const FAULTS: ReadonlySet<RunEndCode> = new Set(["timeout", "tool_loop", "tools_failing", "no_reply", "no_call", "text_as_call", "harness_failed", "no_computer"]);
export type PendingEvent =
  // `hold`: record the input without spawning; the caller sends `due` once its whole batch is in.
  | { kind: "enqueue"; due: Date; now: Date; hold?: boolean }
  | { kind: "due"; now: Date }
  // `contested`: the agent's last slot is wanted by an older row of another task, so this one waits its turn (`applyPending`).
  | { kind: "finished"; run: string; now: Date; contested?: boolean }
  | { kind: "failed"; run: string; now: Date; recovery: Recovery }
  | { kind: "retry"; now: Date }
  | { kind: "retire" }
  // The task moved to another agent: like `retire`, but its open item stays open (the new assignee runs it on).
  | { kind: "hand_off" }
  // The owner stopped `run` (or, with `run: null`, the item waiting to resume): its snapshot is acked; input that arrived since stays owed.
  | { kind: "stopped"; run: string | null; now: Date; contested?: boolean };
type PendingEffect =
  | { kind: "spawn"; key: string; item: string; origKey: string }
  | { kind: "open_item"; item: Item }
  // A kept item runs again: its range grows to the owed revision and its execution generation moves on.
  | { kind: "extend_item"; item: Item; grew: boolean }
  | { kind: "end_item"; item: string; as: "done" | "abandoned" }
  | { kind: "event"; event: string; body?: Record<string, unknown> };

const spawnKey = (agent: AgentId, task: TaskId, seq: number) => `attempt:${agent}:${task}:${seq}`;

// The scheduler's SQL reads the same rule: kinds/sql.ts ELIGIBLE_SQL, with the cap and the agent beside it.
const eligible = (p: PendingState, now: Date) =>
  p.atCap !== true && p.agentOff !== true && p.targetGone !== true && p.liveRun === null && p.dueRev > p.acked && p.dueAt <= now && (p.failedRev === null || p.dueRev > p.failedRev);

// Spawns the next attempt (P2) when the row is eligible. `liveRun` holds the spawn key until the shell replaces it with
// the engine's run id in the same transaction. A kept item (an execution that did not finish) runs again as its next
// generation over everything owed now, so its settled effects are found and added input can only narrow it.
function spawnIfDue(p: PendingState, now: Date, effects: PendingEffect[]): { state: PendingState; effects: PendingEffect[] } {
  if (!eligible(p, now)) return { state: p, effects };
  const seq = p.seq + 1;
  const key = spawnKey(p.agent, p.task, seq);
  let item = p.item;
  if (!item) {
    item = { id: `work:${p.agent}:${p.task}:${seq}`, fromRev: p.acked, toRev: p.dueRev, originKey: key, gen: 0 };
    effects.push({ kind: "open_item", item });
  } else {
    const toRev = item.toRev > p.dueRev ? item.toRev : p.dueRev;
    const grew = toRev > item.toRev;
    item = { ...item, toRev, gen: item.gen + 1 };
    effects.push({ kind: "extend_item", item, grew });
  }
  effects.push({ kind: "spawn", key, item: item.id, origKey: item.originKey });
  return { state: { ...p, seq, item, liveRun: key, failedRev: null }, effects };
}

// Backoff between resumes (machinery loss, provider resume or retry-later): 1 min doubling to 1 h, counted by the row's failures since its last finished run.
export const backoffMs = (fails: number) => backoff(Math.max(0, fails - 1), { firstMs: 60_000, maxMs: 3_600_000 });

export function pendingStep(p: PendingState, e: PendingEvent): { state: PendingState; effects: PendingEffect[] } {
  const effects: PendingEffect[] = [];
  switch (e.kind) {
    case "enqueue": {
      // Unclaimed owed input keeps the earliest due time; the first input after everything was claimed or acked sets its own (a
      // run's claimed range never makes later input due early). An item awaiting its retry keeps that retry's due time, and the
      // snapshot takes a new input only when the contiguous due prefix reaches it.
      const owed = p.revision > (p.item && p.item.toRev > p.acked ? p.item.toRev : p.acked);
      const awaiting = p.item !== null && p.liveRun === null && p.failedRev === null;
      const revision = p.revision + 1n;
      // Every unacked input joins the contiguous due prefix only when every earlier unacked input and it are due.
      const dueRev = p.dueRev === p.revision && e.due <= e.now ? revision : p.dueRev;
      // Awaiting retry keeps its retry deadline, unless a fault's and this input can run now; otherwise owed input keeps the earlier deadline; else the new input's.
      const next = { ...p, revision, dueRev, dueAt: awaiting && !(p.faulted === true && dueRev === revision) ? p.dueAt : owed && p.dueAt < e.due ? p.dueAt : e.due };
      return e.hold ? { state: next, effects } : spawnIfDue(next, e.now, effects);
    }
    case "due":
      return spawnIfDue(p, e.now, effects);
    case "finished": {
      if (e.run !== p.liveRun || !p.item) return { state: p, effects };
      effects.push({ kind: "end_item", item: p.item.id, as: "done" });
      const next = { ...p, acked: p.item.toRev, item: null, liveRun: null, fails: 0, failedRev: null, dueAt: p.revision > p.item.toRev && p.afterDue ? p.afterDue : p.dueAt };
      return spawnIfDue(e.contested ? { ...next, atCap: true } : next, e.now, effects);
    }
    case "failed": {
      if (e.run !== p.liveRun || !p.item) return { state: p, effects };
      // The item stays: its range is still owed (acked does not move), and its next execution keeps its identity.
      const next = { ...p, liveRun: null, fails: p.fails + 1 };
      // A run cut short because its agent went off did not fail the work: it runs when the agent is back.
      if (p.agentOff === true) return { state: { ...next, fails: p.fails }, effects };
      if (e.recovery.kind === "resume") {
        const at = e.recovery.fault && p.dueRev > p.item.toRev ? e.now : e.recovery.at;
        return spawnIfDue({ ...next, dueAt: at ?? new Date(e.now.getTime() + backoffMs(next.fails)) }, e.now, effects);
      }
      // Parked at what this execution saw: input that arrived while it ran is new, and runs it again at once (or at its slot).
      const dueAt = p.revision > p.item.toRev && p.afterDue ? p.afterDue : p.dueAt;
      return spawnIfDue({ ...next, failedRev: p.item.toRev, dueAt }, e.now, effects);
    }
    case "retry": {
      // An explicit Retry of a parked item runs it at once.
      if (p.failedRev === null || p.liveRun !== null || !p.item) return { state: p, effects };
      effects.push({ kind: "event", event: "attempt.retry" });
      return spawnIfDue({ ...p, failedRev: null, dueAt: e.now }, e.now, effects);
    }
    case "stopped": {
      if (e.run !== p.liveRun || (e.run === null && !p.item)) return { state: p, effects };
      // An agent turned off keeps what its run was handling owed, for when it is back.
      if (p.agentOff === true) return { state: { ...p, liveRun: null }, effects };
      if (p.item) effects.push({ kind: "end_item", item: p.item.id, as: "abandoned" });
      const next = { ...p, acked: p.item?.toRev ?? p.acked, item: null, liveRun: null, failedRev: null, fails: 0, dueAt: p.item && p.revision > p.item.toRev && p.afterDue ? p.afterDue : p.dueAt };
      return spawnIfDue(e.contested ? { ...next, atCap: true } : next, e.now, effects);
    }
    case "retire":
    case "hand_off": {
      if (p.item && e.kind === "retire") effects.push({ kind: "end_item", item: p.item.id, as: "abandoned" });
      return { state: { ...p, item: null, acked: p.revision, liveRun: null, failedRev: null, fails: 0 }, effects };
    }
    default: {
      const never: never = e;
      return never;
    }
  }
}

// One reply per ask (`work/asks.ts`): who holds an ask's reply, as the reservation reads it under the ask's row lock.
// `holder`: the state of the write whose effect key holds the reservation (null when no such write is recorded); `mine`: the
// state of this effect key's own write, if one is recorded (its own replay); `holderLive`: the holder's attempt still runs (or the
// holder is no attempt's write).
type ReplyFacts = { state: "open" | "reserved" | "sent" | "unknown" | "dropped"; holds: string | null; reservedAt: Date | null; holder: string | null; holderLive: boolean; mine: string | null };
/** Writes that ended with nothing delivered: their reservation is free again. */
export const NO_EFFECT: readonly string[] = ["failed", "refused", "cancelled"];
const ENDED: readonly string[] = ["delivered", "unknown", ...NO_EFFECT];
/**
 * Whether `effect` may hold the ask's one reply: `take` moves it to this key, `owned` keeps it as it is, `lost` refuses. Its own
 * key holds it in any state; a replay of its own write that already ended changes nothing; an open ask is taken; a reservation
 * whose write ended with no effect is taken over, and after `leaseMs` so is one that recorded no write or whose write never left
 * `intent` while its attempt ended. A write sending or unknown is never taken over. Anything else is another sender's.
 */
export function replyReservation(f: ReplyFacts, effect: string, now: Date, leaseMs: number): "take" | "owned" | "lost" {
  if (f.holds === effect) return "owned";
  if (f.mine !== null && ENDED.includes(f.mine)) return "owned";
  if (f.state === "open") return "take";
  if (f.state !== "reserved") return "lost";
  if (f.holder !== null && NO_EFFECT.includes(f.holder)) return "take";
  const lapsed = f.reservedAt !== null && now.getTime() - f.reservedAt.getTime() >= leaseMs;
  const stranded = f.holder === null || ((f.holder === "intent" || f.holder === "awaiting_decision") && !f.holderLive);
  return lapsed && stranded ? "take" : "lost";
}

// The usefulness gate (`gate: useful`): what code checks before it posts a representative's words.
// `refs`: the evidence refs the host found as this policy's (`rel:` a release of it, `msg:` an admitted line of it); `own`: the
// ask's own message ref, which shows what was asked, never what answers it; `thread`: whether a person other than the asker
// posted in the conversation since the ask (`unknown`: the thread could not be read again: held back, the ask stays open).
type GateFacts = { verdict: AnswerVerdict; refs: ReadonlySet<string>; own: string; thread: "quiet" | "answered" | "unknown" };
export type GateField = "kind" | "confidence" | "new" | "evidence" | "text" | "thread" | "unread";
/** Every field passes, or the first that fails and why (for the task note and the owner's digest line). */
export function gateVerdict(f: GateFacts): { pass: true } | { pass: false; field: GateField; why: string } {
  const v = f.verdict;
  if (v.kind !== "answer" && v.kind !== "progress") return { pass: false, field: "kind", why: "it had no answer to give" };
  if (v.confidence !== "high") return { pass: false, field: "confidence", why: `its confidence was ${v.confidence}` };
  if (!v.new) return { pass: false, field: "new", why: "it would say nothing new to them" };
  if (!v.text.trim()) return { pass: false, field: "text", why: "the reply was empty" };
  const unknown = v.evidence.filter((r) => !f.refs.has(r));
  // Counted, never quoted: the refs are the run's own words, and the reason reaches the owner's digest.
  if (unknown.length) return { pass: false, field: "evidence", why: `it cited ${unknown.length === 1 ? "a source" : `${unknown.length} sources`} it was not given` };
  if (!v.evidence.some((r) => r !== f.own)) return { pass: false, field: "evidence", why: "it cited nothing beyond the question itself" };
  if (f.thread === "answered") return { pass: false, field: "thread", why: "someone else answered in the conversation first" };
  if (f.thread === "unknown") return { pass: false, field: "unread", why: "the conversation could not be read again" };
  return { pass: true };
}
