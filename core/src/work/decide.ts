import type { Actor, AgentId, Authority, Input, TaskId, UserId, WriteId } from "../kinds/index.ts";

// The task and pending-work rows of the transition table, as pure reducers. The shells in index.ts load a row under
// lock, apply one of these and write the result back with the effects in the same transaction.

export type Requester = { kind: "agent"; agent: AgentId; task: TaskId } | { kind: "owner" };
// A wait with no `run` is detached: no suspended run waits on it, so its end enqueues the assignee instead of resuming a
// run. A detached decision or delivery wait is a self-task holding a write made elsewhere; a detached reply wait is an
// imported legacy owner wait (E8-6).
export type WaitOn =
  | { kind: "reply"; run?: string | undefined; wait: string; requester: Requester }
  | { kind: "decision"; run?: string | undefined; wait: string; decision: string; write?: WriteId | undefined }
  | { kind: "delivery"; run?: string | undefined; wait: string; write: WriteId };
export type Status = "open" | "waiting_owner" | "done" | "cancelled";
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
  | { kind: "comment"; id?: string; from: Actor; fromTask?: TaskId; fromRoutine?: boolean; authority: Authority; ownerPrincipal: boolean; body: string; operator?: boolean; starts?: boolean; attach?: boolean }
  // `quiet`: a task parked on a team address no member can take wakes nobody.
  | { kind: "assign"; to: Assignee; by: Actor; authority: Authority; quiet?: boolean }
  | { kind: "wait"; on: WaitOn }
  | { kind: "decided"; payload: unknown; detached?: Input }
  | { kind: "delivery_resolved"; payload: unknown; detached?: Input }
  | { kind: "wait_expired"; wait: string }
  | { kind: "close"; as: "done" | "cancelled" }
  | { kind: "reopen"; by: Actor; authority: Authority };

export type TaskEffect =
  | { kind: "enqueue"; agent: AgentId; input: Input; comment?: string }
  | { kind: "signal"; wait: string; payload: unknown }
  | { kind: "supersede"; run: string }
  | { kind: "retire_pending"; agent: AgentId }
  | { kind: "event"; event: string }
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
  const enqueue = (input: Input, comment?: string): TaskEffect[] => (agent ? [{ kind: "enqueue", agent, input, ...(comment ? { comment } : {}) }] : []);
  switch (e.kind) {
    case "comment": {
      // Context only: the comment is on the task and nothing wakes, resumes or reopens.
      if (e.attach) return { state: t, effects: [] };
      const input: Input = { sender: e.from, authority: e.authority, body: { kind: "comment", body: e.body, ...(e.operator ? { operator: true } : {}) } };
      // The assignee's own words are its output, never new input for it, except a check-in's (a routine's run) on another task.
      const own = e.from.kind === "agent" && e.from.agent === agent && e.fromRoutine !== true;
      if (t.waiting?.kind === "reply" && repliesTo(t.waiting.requester, e)) {
        if (t.waiting.run === undefined) return { state: { ...t, status: "open", waiting: null }, effects: [...enqueue(input, e.id), { kind: "event", event: "task.replied" }] };
        // Who answered, so the run's final reply goes back where the owner answered.
        const payload = { body: e.body, authority: e.authority, sender: e.from, ...(e.operator ? { operator: true } : {}) };
        return { state: { ...t, status: "open", waiting: null }, effects: [{ kind: "signal", wait: t.waiting.wait, payload }, { kind: "event", event: "task.replied" }] };
      }
      const quiet = e.starts === false && e.from.kind === "agent" && !own;
      if (closed(t.status)) {
        if (e.authority !== "owner" || quiet) return { state: t, effects: [] };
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
      const effects: TaskEffect[] = [];
      if (agent) effects.push({ kind: "retire_pending", agent });
      if (t.run) effects.push({ kind: "supersede", run: t.run });
      const next = agentOf(e.to);
      if (next && !e.quiet) effects.push({ kind: "enqueue", agent: next, input: { sender: e.by, authority: e.authority, body: { kind: "assigned" } } });
      effects.push({ kind: "event", event: "task.assigned" });
      const status = t.status === "waiting_owner" ? "open" : t.status;
      return { state: { status, assignee: e.to, waiting: null, run: null }, effects };
    }
    case "wait": {
      const toOwner = e.on.kind === "delivery" || (e.on.kind === "reply" && e.on.requester.kind === "owner");
      return { state: { ...t, status: "waiting_owner", waiting: e.on }, effects: [{ kind: "event", event: toOwner ? "task.waiting_owner" : "task.waiting" }] };
    }
    case "decided":
    case "delivery_resolved": {
      const kind = e.kind === "decided" ? "decision" : "delivery";
      if (t.waiting?.kind !== kind) return { state: t, effects: [] };
      if (t.waiting.run === undefined) return { state: { ...t, status: "open", waiting: null }, effects: e.detached ? enqueue(e.detached) : [] };
      return { state: { ...t, status: "open", waiting: null }, effects: [{ kind: "signal", wait: t.waiting.wait, payload: e.payload }] };
    }
    case "wait_expired": {
      if (t.waiting?.wait !== e.wait) return { state: t, effects: [] };
      // A wait no run holds (a question a box run asked, then ended its turn) wakes the agent: its question went unanswered.
      const woken = t.waiting.run === undefined ? enqueue({ sender: { kind: "system" }, authority: "external", body: { kind: "wait_expired", wait: e.wait } }) : [];
      return { state: { ...t, status: "open", waiting: null }, effects: [...woken, { kind: "notice", key: `wait.expired:${e.wait}`, notice: { kind: "info", text: "A question waiting for an answer ran out of time, so the agent carried on without one." } }] };
    }
    case "close": {
      const effects: TaskEffect[] = t.run ? [{ kind: "supersede", run: t.run }] : [];
      if (agent) effects.push({ kind: "retire_pending", agent });
      return { state: { ...t, status: e.as, waiting: null, run: null }, effects: [...effects, { kind: "event", event: `task.${e.as}` }] };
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

export type Item = { id: string; fromRev: bigint; toRev: bigint; originKey: string };
export type PendingState = {
  agent: AgentId;
  task: TaskId;
  revision: bigint;
  acked: bigint;
  dueAt: Date;
  liveRun: string | null;
  item: Item | null;
  seq: number;
  fails: number;
  failedRev: bigint | null;
  // The agent already holds max_parallel active runs on its other tasks: this row may not spawn now (it stays eligible).
  atCap?: boolean;
  // The agent is off: its input stays owed, and runs when it is back (an attempt it could not run would only be refused).
  agentOff?: boolean;
};
export type PendingEvent =
  // `hold`: record the input without spawning; the caller sends `due` once its whole batch is in.
  | { kind: "enqueue"; due: Date; now: Date; hold?: boolean }
  | { kind: "due"; now: Date }
  | { kind: "finished"; run: string; now: Date }
  | { kind: "failed"; run: string; now: Date }
  | { kind: "retry"; now: Date }
  | { kind: "retire" }
  // The owner stopped `run`: its snapshot is abandoned and acked; input that arrived since stays owed.
  | { kind: "stopped"; run: string; now: Date };
type PendingEffect =
  | { kind: "spawn"; key: string; item: string; origKey: string }
  | { kind: "open_item"; item: Item }
  | { kind: "end_item"; item: string; as: "done" | "abandoned" }
  | { kind: "event"; event: string; body?: Record<string, unknown> };

// The due time of input recorded for its agent's next wake that never starts a run by itself (a child's progress reply).
// Year 9999, so it round-trips through timestamptz in any session timezone.
export const HELD = new Date("9999-12-31T00:00:00Z");

const spawnKey = (agent: AgentId, task: TaskId, seq: number) => `attempt:${agent}:${task}:${seq}`;

const eligible = (p: PendingState, now: Date) =>
  p.atCap !== true && p.agentOff !== true && p.liveRun === null && p.revision > p.acked && p.dueAt <= now && (p.failedRev === null || p.revision > p.failedRev);

// Spawns the next attempt (P2) when the row is eligible. `liveRun` holds the spawn key until the shell replaces it with
// the engine's run id in the same transaction.
function spawnIfDue(p: PendingState, now: Date, effects: PendingEffect[]): { state: PendingState; effects: PendingEffect[] } {
  if (!eligible(p, now)) return { state: p, effects };
  const seq = p.seq + 1;
  const key = spawnKey(p.agent, p.task, seq);
  let item = p.item;
  if (!item) {
    item = { id: `work:${p.agent}:${p.task}:${seq}`, fromRev: p.acked, toRev: p.revision, originKey: key };
    effects.push({ kind: "open_item", item });
  }
  effects.push({ kind: "spawn", key, item: item.id, origKey: item.originKey });
  return { state: { ...p, seq, item, liveRun: key }, effects };
}

// P1's abandon rule: a failed item with nothing running gives way to input that arrived after its snapshot.
function abandonFailed(p: PendingState, effects: PendingEffect[]): PendingState {
  if (p.failedRev === null || p.liveRun !== null || !p.item || p.revision <= p.failedRev) return p;
  // The range the abandonment drops (E8-7): the soak counts owner inputs inside it.
  effects.push(
    { kind: "end_item", item: p.item.id, as: "abandoned" },
    { kind: "event", event: "work.abandoned", body: { item: p.item.id, from_rev: Number(p.item.fromRev), to_rev: Number(p.item.toRev) } },
  );
  return { ...p, acked: p.item.toRev, failedRev: null, item: null };
}

export function pendingStep(p: PendingState, e: PendingEvent): { state: PendingState; effects: PendingEffect[] } {
  const effects: PendingEffect[] = [];
  switch (e.kind) {
    case "enqueue": {
      // Owed input keeps the earliest due time; the first input past the item in hand (or past everything acked) sets its own,
      // so a held input arriving during a run never inherits the run's due time.
      const owed = p.revision > (p.item?.toRev ?? p.acked);
      const next = { ...p, revision: p.revision + 1n, dueAt: owed && p.dueAt < e.due ? p.dueAt : e.due };
      // A held input waits for a real wake: it never supersedes a failed item.
      const kept = e.due >= HELD ? next : abandonFailed(next, effects);
      return e.hold ? { state: kept, effects } : spawnIfDue(kept, e.now, effects);
    }
    case "due":
      return spawnIfDue(p, e.now, effects);
    case "finished": {
      if (e.run !== p.liveRun || !p.item) return { state: p, effects };
      effects.push({ kind: "end_item", item: p.item.id, as: "done" });
      const next = { ...p, acked: p.item.toRev, item: null, liveRun: null, fails: 0, failedRev: null };
      return spawnIfDue(next, e.now, effects);
    }
    case "failed": {
      if (e.run !== p.liveRun || !p.item) return { state: p, effects };
      // A run cut short because its agent went off did not fail the work: its input stays owed, and runs when the agent is back.
      if (p.agentOff === true) {
        effects.push({ kind: "end_item", item: p.item.id, as: "abandoned" });
        return { state: { ...p, liveRun: null, item: null }, effects };
      }
      const next = { ...p, liveRun: null, fails: p.fails + 1, failedRev: p.item.toRev };
      return spawnIfDue(abandonFailed(next, effects), e.now, effects);
    }
    case "retry": {
      if (p.failedRev === null || p.liveRun !== null || !p.item) return { state: p, effects };
      const backoffMs = Math.min(60_000 * 2 ** Math.max(0, p.fails - 1), 3_600_000);
      effects.push({ kind: "event", event: "attempt.retry" });
      return { state: { ...p, failedRev: null, dueAt: new Date(e.now.getTime() + backoffMs) }, effects };
    }
    case "stopped": {
      if (e.run !== p.liveRun) return { state: p, effects };
      if (p.item) effects.push({ kind: "end_item", item: p.item.id, as: "abandoned" });
      const next = { ...p, acked: p.item?.toRev ?? p.acked, item: null, liveRun: null, failedRev: null };
      return spawnIfDue(next, e.now, effects);
    }
    case "retire": {
      if (p.item) effects.push({ kind: "end_item", item: p.item.id, as: "abandoned" });
      return { state: { ...p, item: null, acked: p.revision, liveRun: null, failedRev: null }, effects };
    }
    default: {
      const never: never = e;
      return never;
    }
  }
}
