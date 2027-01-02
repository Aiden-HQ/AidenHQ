// The consumer: each subscription's new log events delivered as owed input (agents) or to its module's handler, with the
// checkpoint moved in the same transaction; and a set-aside event's replay.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { read, type Logged } from "../../events/index.ts";
import { Actor, AgentId, Authority, refuse, TaskId, WorkspaceId, type Refusal, log } from "../../kinds/index.ts";
import type { Store, Tx } from "../../store/index.ts";
import type { ToolResult } from "../../writes/index.ts";
import { dueClock, serialLane, type DueClock, type DueRows, type DueStep } from "../../proc/index.ts";
import { openIncidents, raiseIncident } from "../incidents.ts";
import { matches, Selector, type SelectedEvent } from "@aidenhq/core-sdk";
import { applyPending, authorityFor, enqueue, type W, type WorkDeps, awaitsModel, modelWorkedSql } from "../tasks.ts";
import { policyOfPositions } from "../../policy/index.ts";
import { type Answer, applyEffects, CALL_RECEIPT, COMMENT_RECEIPT, effectAuthority, Effect, EffectDeferred, eventFileKeys, QUESTION_RECEIPT, RECEIPT, refusedResult, STOP_RECEIPT, type ApplyCtx, type Delivered, type Tap, type Keyed, type KeyOf } from "./effects.ts";
import { AGENT_COLS, AgentSub, behind, KEEPS_CHECKPOINT, routineInput, routineTask, RoutineBusy, subscriptionDisposition, tryLockRoutineFor, tryLockRoutineText, withinWindow } from "./routines.ts";

// The ports runtime binds: module subscriber code in workers, a module's own write as its `calls.as` agent, the module's
// `calls` list, and each source connection's designated read tools (absent: not a source connection).
// `dbOnly`: an event delivery, whose host calls are kept to the database (the module host refuses the rest).
type SubscriberCalls = { handle(module: string, handler: string, events: Delivered[], o: { deadlineMs: number; dbOnly: boolean }): Promise<unknown> };
// `of`: the source positions the call is for, which carry their request policy to `authorizeAgent`.
type ModuleCall = (ws: WorkspaceId, c: { module: string; agent: string; connection: string; tool: string; args: unknown; authority: Authority; key: string; of?: string[] }) => Promise<ToolResult>;

export type ConsumerPorts = {
  subscribers?: SubscriberCalls;
  moduleCall?: ModuleCall;
  callsOf?(module: string): { as?: string; tools: Record<string, string[]> } | undefined;
  // Whether the module's words may reach the owner (TIER.ownerNotices): its subscribers' `notify`, and owner adoptions.
  ownerVoice?(module: string): boolean;
  // A source connection's designated read tools: absent means the connection is not a source's (no read gate), and an
  // empty list means nothing exposes it (a source that failed to load, an unknown connection).
  readsOf?(connection: string): readonly string[] | undefined;
  // An owner channel's button press, decided like a phone's tap (the notify module's `tapFromChannel`); the words come back for the owner.
  tap?: Tap;
  answer?: Answer;
  // The workspace whose module host runs subscriber code: other workspaces' module subscriptions are not dispatched here.
  workspace?: WorkspaceId;
  // The module that declares a source connection: its own subscribers read it without a grant.
  ownerOf?(connection: string): string | undefined;
  // The task labels a module's manifest lets it close by key (`closes_labelled`), for every tier.
  closesLabelled?(module: string): readonly string[];
  // Tests: a work pass's handler deadline, in ms (default 30 s).
  workMs?: number;
};


const ModuleSub = z.object({
  workspace_id: WorkspaceId,
  id: z.uuid(),
  module: z.string(),
  handler: z.string(),
  position: z.coerce.bigint(),
  filter: Selector,
  state: z.enum(["active", "behind"]),
  tries: z.number(),
});
const BATCH = 100;
// How many pages a held routine reads to tell whether the window floor passed anything it would have read.
const MISSED_PAGES = 5;
// The kernel events a subscriber may read: the task lifecycle, with its public body, and a check run's end (its id and
// verdict only: its record is read through `checks.result`, by the module that started it), the host's own idle reboot
// (`host.reboot`: its text, for the fleet's log), and a release that settled healthy
// (`deploy.settled`: release, product commit, previous, time, repository), and a problem the kernel's own check found after
// an update (`upgrade.problem`: a public-safe report, src/lifecycle/problems.ts).
const PUBLIC_CORE = new Set(["task.created", "task.assigned", "task.owner_replied", "task.done", "task.cancelled", "task.reopened", "check.finished", "host.reboot", "deploy.settled", "upgrade.problem"]);
// A run starting or ending on a task, or a filing added to an open task (its keys, filers and roles: a second origin of the same
// obligation): reaches a module subscription only when its selector names the kind (a module that owns the work can end a task
// whose cause is gone before it works), as does the reply a task waited on (`task.replied`); a `core` subscription naming no kinds never gets it.
const NAMED_CORE = new Set(["attempt.started", "attempt.done", "attempt.failed", "attempt.refused", "attempt.stopped", "code.pushed", "code.publish_refused", "task.unarmed", "task.filed", "task.replied"]);
// `task.unarmed` (a task left with nothing armed, work/unarmed.ts) is addressed: only the module its body names, the one that filed the task, takes it.
const ADDRESSED = "task.unarmed";
// A module subscription naming `core` also reads `settings.changed`, narrowed to the setting keys that module declares
// (`{ revision, keys }`); a change to none of them does not reach it. Agents' subscriptions never read it.
const SETTINGS_CHANGED = "settings.changed";
// Each changed setting key's declaring module, as the settings catalog named it when the change was saved.
const Changed = z.object({ revision: z.unknown(), modules: z.record(z.string(), z.string()) });

const receipt = (e: Pick<Logged, "kind" | "actor" | "sourceId">) => (e.kind === RECEIPT || e.kind === STOP_RECEIPT || e.kind === CALL_RECEIPT || e.kind === COMMENT_RECEIPT || e.kind === QUESTION_RECEIPT) && emitted(e);


const MODULE_BATCH = 50;
const SLOW_HANDLER_MS = 50;
const SLOW_PASS_MS = 1000;
// An event delivery is database work only: twice the slowest healthy full batch measured live (50 events, 2.5 s). A work pass
// (the module's own `.due`, ticks and receipts) may read vendors and start checks, in its own lane.
const EVENT_MS = 5_000;
const WORK_MS = 30_000;
const POISON_TRIES = 3;
// A kernel-caused worker restart is not the handler's failure: the subscription waits out a backoff and retries on the replacement.
const RESTART_BACKOFF_MS = 1_000;
const RESTART_BACKOFF_MAX_MS = 30_000;
// A call whose plan could not be rendered because of a transient fault keeps its batch parked until a retry succeeds.
const PLAN_UNAVAILABLE_BACKOFF_MS = 1_000;
const PLAN_UNAVAILABLE_BACKOFF_MAX_MS = 60_000;
/** The producer of the incidents the consumer raises about a module's delivery; one cause per module. */
export const DELIVERY = "core:consumer";
const deliveryCause = (module: string) => `module:${module}`;

/** A handler's failure that cannot succeed before `at` (epoch ms), as the module said it (the SDK's `RetryAt`): the subscription waits for it, and no try is counted. */
export class HandlerRetry extends Error {
  readonly at: number;
  constructor(message: string, at: number) {
    super(message);
    this.at = at;
  }
}
type DeliveryKind = "event" | "work";
// A handler's checked answer, or why it failed (`refused`: a replay's caller lost its authority before a call was made).
type Handled = { effects: Keyed[] } | { error: string; workerRestarted?: true; retryAt?: number; breach?: { reason: HandlerBreach["reason"]; ms: number }; refused?: Refusal };
/** Work: what the module produced for itself (its emitted events, ticks and call receipts); anything else is an event. */
const kindOf = (e: Delivered, module: string): DeliveryKind => (e.source === module && e.actor.kind === "system" ? "work" : "event");
type Timing = { handler: string; kind: DeliveryKind; ms: number; events: number; outcome: string; at: Date };
const RECENT_MS = 10 * 60_000;
/** A delivery that broke the subscriber contract: it ran past its budget, or an event delivery made a host call other than database work. */
export class HandlerBreach extends Error {
  readonly reason: "timeout" | "db_only";
  constructor(message: string, reason: "timeout" | "db_only") {
    super(message);
    this.reason = reason;
  }
}
/** The host restarted the module's worker, so the handler did not run: the event is still owed. */
export class WorkerRestarted extends Error {}
export const RELEASE = "release:";
const OWNER_FIELDS = ["from_owner", "to_agent", "entry"] as const;
const Body = z.looseObject({ resource: z.string().optional(), kind: z.string().optional(), author: z.string().optional(), labels: z.array(z.string()).optional(), text: z.string().optional(), bot: z.boolean().optional(), data: z.record(z.string(), z.unknown()).optional() });

// The connection an event came from: a connector's own, or the one a released copy hands back.
// An event a module subscriber's `emit` effect wrote: system-authored under the module's name, keyed by its effect.
const emitted = (e: Pick<Logged, "actor" | "sourceId">) => e.actor.kind === "system" && e.sourceId.startsWith("sub:");
/** A tick event's source id prefix (`tick:<name>:<slot>`, posted by scheduler.ts `ticks`). */
export const TICK = "tick:";
// The scheduler's tick for a module: it reaches only that module's own subscriber.
const ticked = (e: Pick<Logged, "actor" | "sourceId" | "source">, module: string) => e.actor.kind === "system" && e.sourceId.startsWith(TICK) && e.source === module;

export function connectionOf(e: Pick<Logged, "source" | "actor">): string | undefined {
  if (e.source.startsWith(RELEASE)) return e.source.slice(RELEASE.length);
  // The connection the host bound when it logged the event (a module's own appends carry its module name as source).
  // Kernel bookkeeping (`core`) that a connector's words caused, such as `comment.added`, is not that connection's event.
  return e.actor.kind === "connector" && e.source !== "core" ? e.actor.connection : undefined;
}

// Owner fields are honoured only from a connection that attests; anywhere else a reader never sees them.
function strip(body: unknown, attests: boolean): unknown {
  if (attests || typeof body !== "object" || body === null || Array.isArray(body)) return body;
  const out: Record<string, unknown> = { ...body };
  for (const f of OWNER_FIELDS) delete out[f];
  return out;
}

function selected(e: Logged, connection: string): SelectedEvent {
  const b = Body.safeParse(e.body);
  const d = b.success ? b.data : {};
  return {
    connection,
    resource: d.resource ?? "",
    kind: e.kind,
    ...(d.author === undefined ? {} : { author: d.author }),
    ...(d.labels === undefined ? {} : { labels: d.labels }),
    ...(d.text === undefined ? {} : { text: d.text }),
    ...(d.bot === undefined ? {} : { bot: d.bot }),
    ...(d.data === undefined ? {} : { data: d.data }),
  };
}

// Subscribers read only what the router has routed: no router row means nothing is delivered, never unrouted delivery.
async function ceiling(tx: Pick<Tx, "query">, ws: WorkspaceId): Promise<bigint | undefined> {
  const { rows } = await tx.query("select position from core.subscriptions where workspace_id = $1 and owner_kind = 'router'", [ws]);
  return rows[0] ? z.coerce.bigint().parse(rows[0].position) : undefined;
}

export async function routesOf(tx: Tx, ws: WorkspaceId, rows: Logged[]): Promise<Map<bigint, string>> {
  if (!rows.length) return new Map();
  const { rows: r } = await tx.query("select position, route from core.event_routes where workspace_id = $1 and position = any($2::bigint[])", [ws, rows.map((e) => e.position.toString())]);
  return new Map(r.map((x) => [z.coerce.bigint().parse(x.position), z.string().parse(x.route)]));
}

// A released copy reaches a reader as its original's sender, with the authority that sender has.
// It carries the original's time too: the message arrived then, not when its summons was released. A replay's copy carries its
// original's time (`core.event_replays.at`); a released copy whose original retention pruned reads as its own actor (a replayed
// one is appended as its original's sender) at that time.
export async function originalsOf(tx: Pick<Tx, "query">, ws: WorkspaceId, rows: Logged[]): Promise<Map<bigint, { actor: Actor; at: Date }>> {
  const copies = rows.filter((e) => e.source.startsWith(RELEASE));
  const replays = rows.filter((e) => REPLAY_COPY.test(e.sourceId));
  const found = new Map<bigint, { actor: Actor; at: Date }>();
  if (!copies.length && !replays.length) return found;
  const replayed = new Map<bigint, Date>();
  if (replays.length) {
    const { rows: r } = await tx.query("select copy_position, at from core.event_replays where workspace_id = $1 and copy_position = any($2::bigint[])", [ws, replays.map((e) => e.position.toString())]);
    for (const x of r) replayed.set(z.coerce.bigint().parse(x.copy_position), z.date().parse(x.at));
  }
  if (copies.length) {
    const { rows: r } = await tx.query(
      `select r.copy_position, l.actor, l.at from core.summon_releases r join events.log l on l.workspace_id = r.workspace_id and l.position = r.original_position
       where r.workspace_id = $1 and r.copy_position = any($2::bigint[])`,
      [ws, copies.map((e) => e.position.toString())],
    );
    for (const x of r) found.set(z.coerce.bigint().parse(x.copy_position), { actor: Actor.parse(x.actor), at: z.date().parse(x.at) });
  }
  for (const e of [...copies, ...replays]) if (!found.has(e.position)) found.set(e.position, { actor: e.actor, at: replayed.get(e.position) ?? e.at });
  return found;
}
// A replay's copy of a withheld event: `<original source id>#r<position>.<n>`.
const REPLAY_COPY = /#r\d+\.\d+$/;

// Routes no reader takes: an event the router withheld (its replay copy is delivered instead), and a same-ask copy that came in
// by another door (the ask's first arrival is delivered).
const UNREAD = new Set(["withheld", "duplicate"]);


// A held routine keeps its checkpoint while the replay window covers it. What the floor passes is recorded with the move:
// one open window_expired row for the hold, extended while the floor keeps passing its checkpoint, and opened only when the
// passed range held something the routine would have read (`missed`).
async function holdWithinWindow(tx: Tx, ws: WorkspaceId, sub: string, from: bigint, through: bigint, missed: (from: bigint, to: bigint) => Promise<boolean>): Promise<void> {
  const to = await withinWindow(tx, ws, from, through);
  if (to === from) return;
  const extended = await tx.query(
    "update core.dispositions set detail = detail || jsonb_build_object('to', $4::text) where workspace_id = $1 and subject = $2 and outcome = 'window_expired' and resolved_at is null and detail ? 'held' and detail->>'to' = $3",
    [ws, `subscription:${sub}`, from.toString(), to.toString()],
  );
  if (!extended.rowCount && (await missed(from, to))) await subscriptionDisposition(tx, ws, sub, { outcome: "window_expired", why: "the routine was held (its agent off or a connection it requires not connected) longer than the replay window", position: from, detail: { from: from.toString(), to: to.toString(), held: true } });
  await tx.query("update core.subscriptions set position = $3 where workspace_id = $1 and id = $2", [ws, sub, to.toString()]);
}

// A connection the subscriber names and was never granted a read of: one open, payload-free `refused` per (subscription,
// connection), written under the subscription's row lock with its checkpoint move. Retention keeps it while it is open;
// each later refusal moves its time, so the fleet's recent view shows it while events keep being refused.
// A connection read again (its grant was added since), or one only a wildcard matched and so is not a refusal, resolves
// its open refusal in the same transaction.
async function refuseUngranted(tx: Tx, ws: WorkspaceId, sub: string, connections: Iterable<string>, granted: Iterable<string> = [], settled: Iterable<string> = []): Promise<void> {
  const read = [...granted, ...settled];
  if (read.length) await tx.query("update core.dispositions set resolved_at = now() where workspace_id = $1 and subject = $2 and outcome = 'refused' and resolved_at is null and detail->>'connection' = any($3)", [ws, `subscription:${sub}`, read]);
  for (const c of connections) {
    const open = await tx.query("update core.dispositions set at = now() where workspace_id = $1 and subject = $2 and outcome = 'refused' and resolved_at is null and detail->>'connection' = $3", [ws, `subscription:${sub}`, c]);
    if (!open.rowCount) await subscriptionDisposition(tx, ws, sub, { outcome: "refused", why: `not granted a read of ${c}: its events are not delivered to this subscriber`, detail: { connection: c } });
  }
}


// A `settings.changed` body as one module reads it: only the keys it declares, or undefined when none changed.
const ownSettings = (body: unknown, module: string): { revision: unknown; keys: string[] } | undefined => {
  const b = Changed.safeParse(body);
  if (!b.success) return undefined;
  const keys = Object.entries(b.data.modules).flatMap(([key, owner]) => (owner === module ? [key] : []));
  return keys.length ? { revision: b.data.revision, keys } : undefined;
};

/**
 * What a module subscription's selector takes of one logged event, as delivery reads it: the connection it arrives on,
 * the source connection for the read gate, and the module's own `settings.changed` body. Undefined when it does not take it.
 */
export function moduleSelects(e: Logged, filter: Selector, module: string): { connection: string; source: string | undefined; settings: { revision: unknown; keys: string[] } | undefined } | undefined {
  if (receipt(e) && e.source !== module) return undefined;
  if (e.source === "core" && e.kind === ADDRESSED && z.object({ module: z.string() }).safeParse(e.body).data?.module !== module) return undefined;
  // Kernel events reach only a subscription that names `core`, and only the task lifecycle with its public body (and
  // the module's own settings changes, and a run's start where the selector names it).
  const kernel = e.source === "core";
  const settings = kernel && e.kind === SETTINGS_CHANGED ? ownSettings(e.body, module) : undefined;
  if (kernel && (filter.connection !== "core" || !(PUBLIC_CORE.has(e.kind) || settings || (NAMED_CORE.has(e.kind) && filter.kind?.includes(e.kind))))) return undefined;
  // A module's emitted events are selected only by naming their producer: a `*` selector never takes them, so an
  // emitting wildcard subscriber cannot feed itself. Other host bookkeeping (notices) reaches no module.
  const source = kernel ? undefined : connectionOf(e);
  if (!kernel && source === undefined && !((emitted(e) || ticked(e, module)) && filter.connection === e.source)) return undefined;
  const connection = kernel ? "core" : (source ?? e.source);
  return matches(filter, selected(e, connection)) ? { connection, source, settings } : undefined;
}

/** The kernel's publish receipts: each reaches only the module whose own subscriber filed the task it names. */
const OWNED_CORE = new Set(["code.pushed", "code.publish_refused"]);

/**
 * Delivery's ownership gate, applied to the events `moduleSelects()` takes: a `code.pushed` receipt or a
 * `code.publish_refused` refusal reaches only the module whose own subscriber filed the task it names. A taskless push,
 * an unknown task or another module's task reaches none. Every other event is unaffected.
 */
export async function moduleOwnsEvent(tx: Tx, ws: WorkspaceId, module: string, e: Logged): Promise<boolean> {
  if (e.source !== "core" || !OWNED_CORE.has(e.kind)) return true;
  if (!e.taskId) return false;
  const { rowCount } = await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and filed_by = $3", [ws, e.taskId, module]);
  return (rowCount ?? 0) > 0;
}

// Each subscription turns new log events into owed input on its standing task (agents) or into its handler's effects
// (modules), keyed by position so each is owed once, and advances its checkpoint in the same transaction.
// `route` is the router's pass, run first on every kick so subscribers read what it has just routed.
/** The module host's read ports a delivery gate needs, shared with the detector's waiting count. */
export type ModuleGate = Pick<ConsumerPorts, "readsOf" | "ownerOf" | "callsOf">;

/** An agent reads a source connection only while it holds one of that connection's designated read tools. */
async function grantedRead(tx: Tx, ws: WorkspaceId, agent: AgentId, connection: string, scope: string[] | null, reads: readonly string[]): Promise<boolean> {
  const allowed = scope ? reads.filter((t) => scope.includes(`${connection}.${t}`)) : [...reads];
  if (!allowed.length) return false;
  const { rowCount } = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = any($4)", [ws, agent, connection, allowed]);
  return (rowCount ?? 0) > 0;
}

/**
 * Module code's read gate, [R:core.routed-before-delivered]: the owning module, or its own enabled `calls.as` agent.
 * The detector applies this to the same events delivery does, so a subscription is not reported behind on an event it
 * would never be handed.
 */
export async function moduleReadable(tx: Tx, ws: WorkspaceId, module: string, connection: string, gate: ModuleGate): Promise<boolean> {
  return (await access(tx, ws, gate, connection, { module })) === "read";
}

// Who reads a source connection: an agent (within a recipe routine's scope), or module code.
type Reader = { agent: AgentId; scope: string[] | null } | { module: string };
// `off`: no loaded module serves the source now, or a module's `calls.as` agent holds the read grant but is disabled:
// temporary states that are no refusal.
type Access = "read" | "off" | "ungranted";
// An agent reads a source connection only while it holds one of that source's designated read tools (and, for a recipe's
// routine, only through the recipe's own tools); module code as the owning module, or as its own enabled `calls.as` agent.
async function access(tx: Tx, ws: WorkspaceId, gate: ModuleGate, connection: string, who: Reader): Promise<Access> {
  const reads = gate.readsOf?.(connection);
  const owner = gate.ownerOf?.(connection);
  if (reads === undefined || ("module" in who && owner === who.module)) return "read";
  if (!reads.length && owner === undefined) return "off";
  if ("agent" in who) return (await grantedRead(tx, ws, who.agent, connection, who.scope, reads)) ? "read" : "ungranted";
  const as = gate.callsOf?.(who.module)?.as;
  const agent = as ? await tx.query("select id, enabled from core.agents where workspace_id = $1 and key = $2 and module = $3", [ws, as, who.module]) : undefined;
  const row = agent?.rows[0];
  if (!row || !(await grantedRead(tx, ws, AgentId.parse(row.id), connection, null, reads))) return "ungranted";
  return row.enabled === true ? "read" : "off";
}

/**
 * A reader's read gate over one page: each connection's access read once, and the connections it was refused (one its
 * selector names), granted, or let pass unrecorded (one only a wildcard reached), for the transaction that moves its
 * checkpoint to record.
 */
function readGate(tx: Tx, ws: WorkspaceId, gate: ModuleGate, who: Reader, named: string | undefined) {
  const seen = new Map<string, Access>();
  const refused = new Set<string>();
  const granted = new Set<string>();
  const settled = new Set<string>();
  const reads = async (connection: string): Promise<boolean> => {
    const a = seen.get(connection) ?? (await access(tx, ws, gate, connection, who));
    seen.set(connection, a);
    if (a === "ungranted") (named === connection ? refused : settled).add(connection);
    if (a !== "read") return false;
    granted.add(connection);
    return true;
  };
  return { reads, refused, granted, settled };
}

/**
 * An agent subscription's row under its lock, with the live pass's guards: `gone` when there is no row (or, with `skip`,
 * another pass holds it), `off` when it is not active or its fixed standing task belongs to another agent now (nothing is
 * queued for a former assignee; the share lock orders this against a reassignment). A routine's lock is taken first
 * (without waiting; a slot or batch working the routine defers the delivery), then its standing task row, then the
 * subscription row, the order a module refresh takes them so a delivery refreshing the task body never deadlocks with
 * one. Both passes try the routine lock without waiting and return `busy` when a slot or a batch holds it, so one
 * routine's work never holds up delivery to the rest.
 */
async function lockedAgentSub(w: W, id: string, lock: "skip" | "wait"): Promise<z.infer<typeof AgentSub> | "gone" | "off" | "busy"> {
  const read = `select ${AGENT_COLS(modelWorkedSql(w, "s.workspace_id"))} from core.subscriptions s where s.workspace_id = $1 and s.id = $2`;
  // An unlocked look first, so the standing task can be locked before the subscription row.
  const pre = await w.tx.query("select s.schedule_id, s.routine, s.task_id from core.subscriptions s where s.workspace_id = $1 and s.id = $2", [w.ws, id]);
  if (!pre.rowCount) return "gone";
  const preSchedule = z.string().nullable().parse(pre.rows[0]?.schedule_id);
  const preRoutine = z.string().nullable().parse(pre.rows[0]?.routine);
  const preTask = TaskId.nullable().parse(pre.rows[0]?.task_id);
  // The lock key is the schedule row's own module and key: a slot's `#2` line locks the same routine as its base row. A
  // routine whose schedule row is gone is locked by its text, so a batch and a delivery still exclude each other.
  const held = preSchedule ? await tryLockRoutineFor(w.tx, w.ws, preSchedule) : preRoutine ? await tryLockRoutineText(w.tx, w.ws, preRoutine) : true;
  if (!held) return "busy";
  if (preRoutine && preTask) await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, preTask]);
  const locked = await w.tx.query(
    `select s.schedule_id, s.routine, s.task_id from core.subscriptions s where s.workspace_id = $1 and s.id = $2 for update of s${lock === "skip" ? " skip locked" : ""}`,
    [w.ws, id],
  );
  if (!locked.rowCount) return "gone";
  const schedule = z.string().nullable().parse(locked.rows[0]?.schedule_id);
  const routine = z.string().nullable().parse(locked.rows[0]?.routine);
  // A module refresh or another delivery may have moved the routine between the unlocked read and the row lock: the task
  // locked would not be the one this pass acts on, so the next pass reads the row again.
  if (schedule !== preSchedule || routine !== preRoutine || (preRoutine && TaskId.nullable().parse(locked.rows[0]?.task_id) !== preTask)) return "busy";
  const s = AgentSub.parse((await w.tx.query(read, [w.ws, id])).rows[0]);
  if (s.state !== "active") return "off";
  if (!s.routine && !(await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 for share", [w.ws, s.task_id, s.agent_id])).rowCount) return "off";
  return s;
}

// Whether a replay that answers a set-aside row finds it settled: the row exists (the event was poisoned) and a replay
// that ran first resolved it, so this one must deliver nothing. A position with no poison row is not a set-aside replay
// (the Board's eligibility checks decide it). In the module's lane two replays of one position run one after the other; an
// agent replay takes the row under this lock in the transaction that enqueues and resolves it.
const replaySettled = async (tx: Tx, ws: WorkspaceId, sub: string, at: bigint): Promise<boolean> => {
  const rows = await tx.query("select resolved_at from core.dispositions where workspace_id = $1 and subject = $2 and position = $3 and outcome = 'poison' for update", [ws, `subscription:${sub}`, at.toString()]);
  return rows.rows.length > 0 && rows.rows.every((r) => r.resolved_at !== null);
};

// `replayRoute`: the router's replay of an event it withheld (the router's own subscription's Replay).
export function startConsumer(store: Store, deps: WorkDeps, o: { clock?: DueClock; ports?: ConsumerPorts; route?: { pass(): Promise<void>; due: DueRows }; replayRoute?: (ws: WorkspaceId, at: bigint, by: Actor, still?: (tx?: Tx) => Promise<void | Refusal>) => Promise<void | Refusal> } = {}) {
  const ports = o.ports ?? {};

  const agentPass = async (listed: { workspace_id: WorkspaceId; id: string }) => {
    await store.tx(async (tx) => {
      const w: W = { ...deps, tx, ws: listed.workspace_id };
      const s = await lockedAgentSub(w, listed.id, "skip");
      if (typeof s === "string") return;
      const after = s.position;
      const sub = s;
      const through = await ceiling(tx, s.workspace_id);
      if (through === undefined || through <= after) return;
      const advance = (to: bigint) => tx.query("update core.subscriptions set position = $3 where workspace_id = $1 and id = $2", [s.workspace_id, s.id, to.toString()]);
      // A routine that may not run and opted into history keeps the retained backlog until it first runs. One the owner
      // paused passes its events unread, so it resumes with news. One whose agent is off, or a connection it requires is
      // not connected, keeps what it has not read and runs on it when it can; what the replay window no longer covers is
      // passed and recorded.
      // Before a model has worked, every routine is held as a paused one is: nothing piles up for later.
      // A task's own subscription still owes its events to that task.
      if (s.keeps) return;
      const noModel = s.routine !== null && (await awaitsModel(w));
      if ((s.held && s.paused) || noModel) return void (await advance(through));
      const sources = s.sources.length ? [...s.sources, ...s.sources.map((x) => `${RELEASE}${x}`)] : undefined;
      const narrow = { ...(s.kinds.length ? { kinds: s.kinds } : {}), ...(sources ? { sources } : {}) };
      // Whether events the routine would have read lie in (from, to]. A range retention already removed can't be told, and
      // one too long to read in this pass is not read: both count.
      const missed = async (from: bigint, to: bigint): Promise<boolean> => {
        for (let at = from, pages = 0; at < to; pages++) {
          if (pages === MISSED_PAGES) return true;
          const page = await read(tx, s.workspace_id, at, { ...narrow, limit: BATCH, through: to });
          if (page.gap) return true;
          if ((await agentInputs(w, s, page.rows)).owed.length) return true;
          const last = page.rows.at(-1)?.position;
          if (page.rows.length < BATCH || last === undefined) return false;
          at = last;
        }
        return false;
      };
      if (s.held) return void (await holdWithinWindow(tx, s.workspace_id, s.id, after, through, missed));
      // Running again: the gap a hold recorded is closed (its row stays as the record of what was passed).
      await tx.query("update core.dispositions set resolved_at = now() where workspace_id = $1 and subject = $2 and outcome = 'window_expired' and resolved_at is null and detail ? 'held'", [s.workspace_id, `subscription:${s.id}`]);
      const { rows, gap, prunedThrough } = await read(tx, s.workspace_id, after, { ...narrow, limit: BATCH, through });
      // A history routine that has not run yet reads whatever is still retained: retention moving past it is no gap.
      if (gap && s.history && s.task_id === null) return void (await advance(prunedThrough));
      if (gap) return void (await behind(tx, s.workspace_id, s.id, after, prunedThrough));
      const { owed, refused, granted, settled } = await agentInputs(w, s, rows);
      if (owed.length) {
        let task: TaskId | undefined;
        try {
          task = sub.routine ? await routineTask(w, sub) : (sub.task_id ?? undefined);
        } catch (err) {
          // Its standing task is held by another transaction: leave the page for a later pass.
          if (err instanceof RoutineBusy) return;
          throw err;
        }
        if (!task) return;
        // One page is one decision: every input is owed before the task's spawn is decided.
        for (const d of owed) await enqueue(w, { ...d, task, key: `event:${d.position}`, hold: true });
        await applyPending(w, { agent: s.agent_id, task }, { kind: "due", now: w.now() });
      }
      // A short page read everything the router routed (filters drop the rest), so the checkpoint moves to its ceiling.
      const to = rows.length < BATCH ? through : rows.at(-1)?.position;
      await refuseUngranted(tx, s.workspace_id, s.id, refused, granted, settled);
      if (to !== undefined) await advance(to);
    });
  };

  // What an agent subscription owes for each read event: the eligibility the live pass and a replay share (routes,
  // selector, designated read grants, a recipe's scope) and the input built from the logged sender.
  const agentInputs = async (w: W, s: z.infer<typeof AgentSub>, rows: Logged[]) => {
    const routes = await routesOf(w.tx, w.ws, rows);
    const originals = await originalsOf(w.tx, w.ws, rows);
    const gate = readGate(w.tx, w.ws, ports, { agent: s.agent_id, scope: s.tools }, s.filter?.connection);
    const out: { position: bigint; agent: AgentId; input: { sender: Actor; authority: Authority; body: unknown }; due?: Date; tools?: string[] }[] = [];
    for (const e of rows) {
      // Attempt, work and wake bookkeeping reaches only a subscription that names it, or two wildcard subscribers wake each other forever.
      // Its standing task's own lifecycle is bookkeeping too (a routine reading task.created would wake on its own filing).
      if (receipt(e) || (e.source === "core" && e.kind === ADDRESSED)) continue;
      if ((s.routine !== null && e.source === "core" && s.task_id !== null && e.taskId === s.task_id) || (e.actor.kind === "agent" && e.actor.agent === s.agent_id) || (!s.kinds.length && e.source === "core" && (e.kind.startsWith("attempt.") || e.kind.startsWith("work.") || e.kind.startsWith("wake.")))) continue;
      // Day 0 is history read back on a first connect: a `history: true` routine reads retained Day 0 history; for others it is context for a module's own judgment (Intake), never news that wakes a routine.
      if (s.routine !== null && !s.history && z.object({ day0: z.literal(true) }).safeParse(e.body).success) continue;
      const route = routes.get(e.position);
      // A summoned conversation's messages are its task's: routines never see them, only the hand-back.
      if (route === "held" || route === "pending" || (route !== undefined && UNREAD.has(route))) continue;
      const connection = connectionOf(e);
      // A selector reads a source by its connection; a module's emitted events, or the kernel's public task lifecycle,
      // only by naming that module or `core`.
      if (s.filter && connection === undefined && !(s.filter.connection === e.source && (emitted(e) || (e.source === "core" && PUBLIC_CORE.has(e.kind))))) continue;
      if (s.filter && !matches(s.filter, selected(e, connection ?? e.source))) continue;
      if (connection !== undefined && !(await gate.reads(connection))) continue;
      const copy = e.source.startsWith(RELEASE);
      const sender: Actor = copy ? (originals.get(e.position)?.actor ?? { kind: "system" }) : e.actor;
      const body = routineInput(s.due_at, { kind: "event", position: e.position.toString(), source: connection ?? e.source, event: e.kind, body: strip(e.body, connection !== undefined && deps.attests(connection)), ...(copy ? { released: true } : {}) });
      out.push({ position: e.position, agent: s.agent_id, input: { sender, authority: await authorityFor(w, sender), body }, ...(s.due_at ? { due: s.due_at } : {}), ...(s.tools ? { tools: s.tools } : {}) });
    }
    return { owed: out, refused: gate.refused, granted: gate.granted, settled: gate.settled };
  };

  // How far each module subscription's handler was handed the log. Its cursor moves only once the batch's effects commit, and by then
  // the handler's own rows may have woken other work. In memory: after a restart the batch is handed over again.
  const handed = new Map<string, bigint>();
  // What a module subscription is handed: its selector's events, held ones flagged, and a released summons' hand-back.
  const owns = (module: string) => (connection: string) => ports.ownerOf?.(connection) === module;
  // The actors of the source events an effect's `of` names: each must still be in the log and be one this module's own
  // subscriptions were handed (selector and grants pass it now), read as delivered (a released copy is its original sender's).
  // An event pruned or never this module's is missing: the caller runs it as external.
  const verifyOf = async (tx: Tx, ws: WorkspaceId, module: string, positions: string[]): Promise<{ actors: Actor[]; missing: string[]; files: { connection: string; key: string }[] }> => {
    const subs = (await tx.query("select id, position, filter, module from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = $2", [ws, module])).rows.map((r) => z.object({ id: z.string(), position: z.coerce.bigint(), filter: Selector, module: z.string() }).parse(r));
    const actors: Actor[] = [];
    const missing: string[] = [];
    const files: { connection: string; key: string }[] = [];
    for (const p of [...new Set(positions)]) {
      const at = BigInt(p);
      const r = await read(tx, ws, at - 1n, { limit: 1 });
      const row = r.rows[0]?.position === at ? r.rows[0] : undefined;
      let actor: Actor | undefined;
      for (const sub of row ? subs.filter((x) => x.position >= at || (handed.get(x.id) ?? -1n) >= at) : []) {
        const d = row ? (await moduleEvents(tx, ws, sub, [row])).events[0] : undefined;
        if (d) {
          actor = d.actor;
          if (d.connection) for (const key of eventFileKeys(d.body)) files.push({ connection: d.connection, key });
          break;
        }
      }
      if (actor) actors.push(actor);
      else missing.push(p);
    }
    const seen = new Set<string>();
    const unique: { connection: string; key: string }[] = [];
    for (const f of files) {
      const k = `${f.connection}\0${f.key}`;
      if (seen.has(k)) continue;
      seen.add(k);
      unique.push(f);
    }
    return { actors, missing, files: unique };
  };
  const applyCtx = (module: string, keyOf: KeyOf): ApplyCtx => ({
    keyOf,
    owns: owns(module),
    ...(ports.ownerOf ? { ownerOf: ports.ownerOf } : {}),
    ...(ports.tap ? { tap: ports.tap } : {}),
    ...(ports.answer ? { answer: ports.answer } : {}),
    ownerVoice: ports.ownerVoice?.(module) === true,
    closesLabelled: ports.closesLabelled?.(module) ?? [],
    verifyOf: (tx, ws, positions) => verifyOf(tx, ws, module, positions),
  });

  // Also the source connections it was never granted, for the transaction that moves its checkpoint to record.
  const moduleEvents = async (tx: Tx, ws: WorkspaceId, s: { filter: Selector; module: string }, rows: Logged[]): Promise<{ events: Delivered[]; refused: Set<string>; granted: Set<string>; settled: Set<string> }> => {
    const routes = await routesOf(tx, ws, rows);
    const originals = await originalsOf(tx, ws, rows);
    const events: Delivered[] = [];
    const gate = readGate(tx, ws, ports, { module: s.module }, s.filter.connection);
    for (const e of rows) {
      // A summons released without a task hands its held lines back once, as their original sender's: code readers get
      // that copy like any other event of its connection, flagged `released`. Only the host's release row makes a copy.
      const copy = e.source.startsWith(RELEASE);
      if (copy && routes.get(e.position) !== "released") continue;
      const routed = routes.get(e.position);
      if (routed !== undefined && UNREAD.has(routed)) continue;
      const selectedEvent = moduleSelects(e, s.filter, s.module);
      if (!selectedEvent) continue;
      if (!(await moduleOwnsEvent(tx, ws, s.module, e))) continue;
      const { connection, source, settings } = selectedEvent;
      if (source !== undefined && !(await gate.reads(source))) continue;
      const route = routes.get(e.position);
      events.push({
        position: e.position.toString(),
        source: e.source,
        sourceId: e.sourceId,
        connection,
        kind: e.kind,
        actor: copy ? (originals.get(e.position)?.actor ?? { kind: "system" }) : e.actor,
        body: settings ?? (e.source === "core" ? e.body : strip(e.body, source !== undefined && deps.attests(source))),
        at: (originals.get(e.position)?.at ?? e.at).toISOString(),
        ...(e.taskId ? { taskId: e.taskId } : {}),
        ...(route === "held" || route === "pending" ? { route } : {}),
        ...(copy ? { released: true as const } : {}),
      });
    }
    return { events, refused: gate.refused, granted: gate.granted, settled: gate.settled };
  };

  // Q2-Q3: the batch runs in the module's worker outside any transaction; its effects and the checkpoint then commit
  // together. A failure shrinks the batch to its first event, and a third failure on one event records it as poison and
  // moves past it, so a subscription never stalls.
  // Each parked subscription's resume time. In memory: a restart asks the module again, and a module that still knows the reset answers at once.
  const parked = new Map<string, number>();
  // Each subscription whose worker restarted: its backoff and the monotonic time it may retry, reset once a delivery commits.
  const restartParked = new Map<string, { delayMs: number; resumeAt: number }>();
  // Each subscription whose work pass met a transient plan fault: its backoff and the monotonic time it may retry.
  const planUnavailableParked = new Map<string, { delayMs: number; resumeAt: number }>();
  // After a failed batch, its rows are read one at a time until the cursor is past them: a batch that fails only as a whole (too
  // slow together) is worked through event by event, and one event failing alone is poisoned, instead of a full batch failing again
  // each time a single event succeeds. In memory: a restart meets the failure once more first.
  const shrunk = new Map<string, bigint>();
  // Handlers run side by side, but their effects commit one at a time: two batches writing the same tasks and the log's
  // head in different orders would otherwise deadlock and roll one back.
  let effectsTail: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = effectsTail.then(fn, fn);
    effectsTail = run.catch(() => undefined);
    return run;
  };
  // Each module's slowest handler of the last ten minutes, by handler, and when a delivery of it last broke the contract. In
  // memory: the incident a breach raises holds what was seen, and after a restart the slowest is measured afresh.
  const timings = new Map<string, Map<string, Timing>>();
  const lastBreach = new Map<string, Date>();
  // One timeout overrun can be a transient stall; a second within RECENT_MS, or one that sets the event aside, confirms it.
  const lastTimeout = new Map<string, number>();
  const confirmTimeout = (module: string): boolean => {
    const now = deps.now().getTime();
    const prev = lastTimeout.get(module);
    lastTimeout.set(module, now);
    return prev !== undefined && now - prev <= RECENT_MS;
  };
  const timed = (module: string, t: Timing) => {
    const by = timings.get(module) ?? new Map<string, Timing>();
    const cur = by.get(t.handler);
    if (!cur || t.ms >= cur.ms || t.at.getTime() - cur.at.getTime() > RECENT_MS) by.set(t.handler, t);
    timings.set(module, by);
  };
  const slowestOf = (module: string): Timing | undefined => {
    const now = deps.now().getTime();
    return [...(timings.get(module)?.values() ?? [])].filter((t) => now - t.at.getTime() <= RECENT_MS).sort((a, b) => b.ms - a.ms)[0];
  };
  // A broken delivery opens the module's incident at once (one while it is open), even when the batch then succeeds event by event.
  const breached = async (s: z.infer<typeof ModuleSub>, kind: DeliveryKind, b: { reason: HandlerBreach["reason"]; ms: number }, events: Delivered[]) => {
    lastBreach.set(s.module, deps.now());
    const budget = `${(kind === "event" ? EVENT_MS : (ports.workMs ?? WORK_MS)) / 1000} s budget`;
    const what = b.reason === "timeout" ? `ran past its ${budget}` : "made a host call or returned a call an event handler may not make (event handlers do database work only)";
    const slow = slowestOf(s.module);
    const body = [
      `Module ${s.module}'s handler ${s.handler} ${what}, on ${events.length} event(s) from position ${events[0]?.position ?? "?"} (${b.ms} ms).`,
      "Its batch is retried one event at a time; an event that fails three times is set aside (fleet_status dead_events) and the subscription moves on. Other modules are not held up.",
      slow ? `Its slowest recent handler: ${slow.handler} (${slow.kind}), ${slow.ms} ms for ${slow.events} event(s), ${slow.outcome}.` : "",
      `Fix it in the module: an event handler records what it owes and emits its own \`${s.module}.due\`; network, vendor and model calls, and the calls it makes, run in that work pass. Then replay the set-aside events on the Board.`,
    ].filter(Boolean).join("\n\n");
    await store
      .tx(async (tx) => {
        const w: W = { ...deps, tx, ws: s.workspace_id };
        if ((await openIncidents(w, DELIVERY)).some((i) => i.cause === deliveryCause(s.module))) return;
        await raiseIncident(w, DELIVERY, { cause: deliveryCause(s.module), episode: String(deps.now().getTime()), title: `${s.module}'s event delivery broke its contract`.slice(0, 200), body: body.slice(0, 4_000), facts: { module: s.module, handler: s.handler, reason: b.reason, position: events[0]?.position ?? "" } });
      })
      .catch((err: unknown) => log("error", "consumer", `raising ${s.module}'s delivery incident failed`, err));
  };
  // Resolves true when the subscription moved its cursor over a full page, so more may be waiting for it.
  const modulePass = async (s: z.infer<typeof ModuleSub>): Promise<boolean> => {
    const calls = ports.subscribers;
    if (!calls) return false;
    const resumeAt = parked.get(s.id);
    if (resumeAt !== undefined && resumeAt > deps.now().getTime()) return false;
    parked.delete(s.id);
    const restart = restartParked.get(s.id);
    if (restart && restart.resumeAt > performance.now()) return false;
    const planUnavailable = planUnavailableParked.get(s.id);
    if (planUnavailable && planUnavailable.resumeAt > performance.now()) return false;
    const single = s.tries > 0 || (shrunk.get(s.id) ?? -1n) > s.position;
    if (!single) shrunk.delete(s.id);
    const batch = await store.tx(async (tx) => {
      const through = await ceiling(tx, s.workspace_id);
      if (through === undefined || through <= s.position) return undefined;
      // The selector's kinds narrow the read in SQL (matches() takes no other kind), so the page holds only rows this
      // subscription may want, and a short page means nothing else is owed up to the router's ceiling.
      const limit = single ? 1 : MODULE_BATCH;
      const { rows, gap, prunedThrough } = await read(tx, s.workspace_id, s.position, { limit, through, ...(s.filter.kind ? { kinds: s.filter.kind } : {}) });
      if (gap) {
        const locked = await tx.query("select 1 from core.subscriptions where workspace_id = $1 and id = $2 and position = $3 and state = 'active' for update skip locked", [s.workspace_id, s.id, s.position.toString()]);
        if (locked.rowCount) await behind(tx, s.workspace_id, s.id, s.position, prunedThrough);
        return undefined;
      }
      const all = await moduleEvents(tx, s.workspace_id, s, rows);
      // One kind a delivery: the page is cut before the first event of the other kind, and the rest is read on the next run.
      const first = all.events[0];
      const kind = first ? kindOf(first, s.module) : "event";
      const cut = all.events.find((e) => kindOf(e, s.module) !== kind);
      if (cut) {
        const kept = rows.filter((r) => r.position < BigInt(cut.position));
        const events = all.events.filter((e) => BigInt(e.position) < BigInt(cut.position));
        return { rows: kept, events, refused: all.refused, granted: all.granted, settled: all.settled, kind, full: true, reached: kept.at(-1)?.position ?? s.position };
      }
      const full = rows.length === limit;
      return { rows, events: all.events, refused: all.refused, granted: all.granted, settled: all.settled, kind, full, reached: full ? (rows.at(-1)?.position ?? through) : through };
    });
    if (!batch) return false;
    const last = batch.rows.at(-1);
    const advance = async (tx: Tx) => {
      await refuseUngranted(tx, s.workspace_id, s.id, batch.refused, batch.granted, batch.settled);
      await tx.query("update core.subscriptions set position = $3, tries = 0 where workspace_id = $1 and id = $2", [s.workspace_id, s.id, batch.reached.toString()]);
    };
    if (!last || !batch.events.length) {
      const moved = await store.tx(async (tx) => {
        if (!(await stillAt(tx, s))) return false;
        await advance(tx);
        return true;
      });
      return moved && batch.full;
    }
    const failed = (error: string) =>
      oneAtATime(() => store.tx(async (tx) => {
        if (!(await stillAt(tx, s))) return false;
        if (last.position > (shrunk.get(s.id) ?? -1n)) shrunk.set(s.id, last.position);
        const tries = s.tries + 1;
        const first = batch.rows[0];
        if (tries >= POISON_TRIES && batch.rows.length === 1 && first) {
          await subscriptionDisposition(tx, s.workspace_id, s.id, { outcome: "poison", why: `${s.module}.${s.handler} failed ${tries} times: ${error}`, position: first.position, sourceId: first.sourceId, detail: { module: s.module, handler: s.handler } });
          await tx.query("update core.subscriptions set position = $3, tries = 0 where workspace_id = $1 and id = $2", [s.workspace_id, s.id, first.position.toString()]);
          return true;
        }
        await tx.query("update core.subscriptions set tries = $3 where workspace_id = $1 and id = $2", [s.workspace_id, s.id, tries]);
        return false;
      }));
    // A batch shrunk after a failure never takes back what the whole one handed over.
    if (last.position > (handed.get(s.id) ?? -1n)) handed.set(s.id, last.position);
    const done = await runHandler(s, batch.events, calls, batch.kind);
    if ("error" in done) {
      // A kernel-caused worker restart is not the handler's failure: the event stays owed with no try counted and no poison.
      if (done.workerRestarted) {
        const delayMs = restartParked.get(s.id)?.delayMs ?? RESTART_BACKOFF_MS;
        restartParked.set(s.id, { delayMs: Math.min(delayMs * 2, RESTART_BACKOFF_MAX_MS), resumeAt: performance.now() + delayMs });
        return false;
      }
      // A reset the module knows is waited out: running again before it meets the same refusal, and three of them would poison the
      // event. Only a work pass defers so: an event delivery that cannot finish now records what it owes for its work pass instead.
      if (done.retryAt !== undefined && batch.kind === "work") {
        parked.set(s.id, done.retryAt);
        return false;
      }
      const poisoned = await failed(done.error);
      if (done.breach) {
        // Every overrun counts toward the incident's quiet time, whether or not this timeout opens one.
        if (done.breach.reason === "timeout") lastBreach.set(s.module, deps.now());
        // A timeout opens the module's incident only when confirmed: a second overrun of its delivery within RECENT_MS, or an
        // attempt that sets the event aside. db_only is deterministic and opens it at once.
        const confirmed = done.breach.reason !== "timeout" || poisoned || confirmTimeout(s.module);
        if (confirmed) await breached(s, batch.kind, done.breach, batch.events);
      }
      return false;
    }
    // A call another process is still sending (a claim not yet abandoned) has no outcome yet: the batch is held as it is, with no
    // try counted, and runs again on a later pass, when the write has settled (delivered, failed, or found by its claim's sweep).
    if (done.effects.some((k) => k.result?.kind === "refused" && k.result.code === "plan_unavailable")) {
      const delayMs = planUnavailableParked.get(s.id)?.delayMs ?? PLAN_UNAVAILABLE_BACKOFF_MS;
      const now = deps.now().getTime();
      const retryAt = Math.max(
        0,
        ...done.effects.flatMap((k) =>
          k.result?.kind === "refused" && k.result.code === "plan_unavailable" && k.result.retryAt !== undefined ? [k.result.retryAt - now] : [],
        ),
      );
      planUnavailableParked.set(s.id, { delayMs: Math.min(delayMs * 2, PLAN_UNAVAILABLE_BACKOFF_MAX_MS), resumeAt: performance.now() + Math.max(delayMs, retryAt) });
      return false;
    }
    if (done.effects.some((k) => k.result?.kind === "refused" && k.result.code === "in_flight")) return false;
    try {
      const moved = await oneAtATime(() => store.tx(async (tx) => {
        if (!(await stillAt(tx, s))) return false;
        await applyEffects({ ...deps, tx, ws: s.workspace_id }, s, done.effects, batch.events, applyCtx(s.module, (p, n) => `sub:${s.id}:${p}:${n}`));
        await advance(tx);
        return true;
      }));
      restartParked.delete(s.id);
      planUnavailableParked.delete(s.id);
      return moved && batch.full;
    } catch (err) {
      // A routine a slot is filing runs the batch again on a later pass, with no try counted.
      if (err instanceof EffectDeferred) return false;
      // An effect the database refuses as data (class 22) or integrity (class 23) fails the same way every time: it counts
      // as the handler's failure, so the batch shrinks and the event is poisoned; anything else is retried as is.
      const code = z.object({ code: z.string() }).safeParse(err);
      if (!code.success || !/^2[23]/.test(code.data.code)) throw err;
      await failed(err instanceof Error ? err.message.slice(0, 500) : code.data.code);
      return false;
    }
  };

  // The handler's answer, checked whole before anything is applied; its calls are filed under their effect keys before the
  // checkpoint commits, so a re-run batch files each once. `recheck` (a replay's caller authority) runs at each call's claim.
  const runHandler = async (s: Pick<z.infer<typeof ModuleSub>, "id" | "workspace_id" | "module" | "handler">, events: Delivered[], calls: SubscriberCalls, kind: DeliveryKind, keyOf: KeyOf = (p, n) => `sub:${s.id}:${p}:${n}`, recheck?: () => Promise<void | Refusal>): Promise<Handled> => {
    const started = performance.now();
    let outcome = "ok";
    try {
      return await answer();
    } finally {
      // The delivery's cost per handler, its calls filed included, to find the ones doing slow work on the event path.
      const took = Math.round(performance.now() - started);
      timed(s.module, { handler: s.handler, kind, ms: took, events: events.length, outcome, at: deps.now() });
      if (took >= SLOW_HANDLER_MS) log("warn", "consumer", `${kind === "work" ? "work pass" : "handler"} ${s.module}.${s.handler} took ${took} ms for ${events.length} events (${Math.round(took / events.length)} ms/event)`);
    }
    // A call's own failure to be filed is not the handler's: it is thrown, and the batch runs again with no try counted.
    async function answer(): Promise<Handled> {
      // An event delivery is database work only, in EVENT_MS; a work pass may call out, in WORK_MS.
      const dbOnly = kind === "event";
      let raw: unknown;
      try {
        raw = await calls.handle(s.module, s.handler, events, { deadlineMs: dbOnly ? EVENT_MS : (ports.workMs ?? WORK_MS), dbOnly });
      } catch (err) {
        if (err instanceof WorkerRestarted) {
          outcome = "worker_restarted";
          return { error: err.message.slice(0, 500), workerRestarted: true };
        }
        outcome = err instanceof HandlerBreach ? err.reason : "failed";
        return { error: err instanceof Error ? err.message.slice(0, 500) : String(err), ...(err instanceof HandlerRetry ? { retryAt: err.at } : {}), ...(err instanceof HandlerBreach ? { breach: { reason: err.reason, ms: Math.round(performance.now() - started) } } : {}) };
      }
      const parsed = z.array(Effect).max(500).safeParse(raw);
      if (!parsed.success) return { error: `the handler answered something that is not a list of effects: ${parsed.error.issues[0]?.message ?? "invalid"}` };
      // An event delivery is database work only, and a call is a host call: refused whole, as the host refuses any other.
      const filing = dbOnly ? parsed.data.find((e) => e.kind === "call") : undefined;
      if (filing?.kind === "call") {
        outcome = "db_only";
        return { error: `db_only: an event delivery returned a call (${filing.connection} ${filing.tool}); a call is made from the module's work pass`, breach: { reason: "db_only", ms: Math.round(performance.now() - started) } };
      }
      const inBatch = new Set(events.map((e) => e.position));
      const allowed = ports.callsOf?.(s.module);
      for (const e of parsed.data) {
        if (!inBatch.has(e.position)) return { error: `an effect names position ${e.position}, which is not in its batch` };
        if (e.kind === "call" && !allowed?.tools[e.connection]?.includes(e.tool)) return { error: `${e.connection} ${e.tool} is not in module ${s.module}'s calls` };
      }
      // Each effect's ordinal counts within its own event, so a differently composed batch keys it the same.
      const seen = new Map<string, number>();
      const keyed: Keyed[] = parsed.data.map((e) => {
        const n = seen.get(e.position) ?? 0;
        seen.set(e.position, n + 1);
        return { effect: e, n };
      });
      for (const k of keyed) {
        if (k.effect.kind !== "call") continue;
        const ev = events.find((x) => x.position === k.effect.position);
        if (!ev) continue;
        const gone = await recheck?.();
        if (gone) return { error: gone.why, refused: gone };
        k.result = await fileCall(s, k.effect, ev, keyOf(k.effect.position, k.n)).catch((err: unknown) => {
          outcome = "call_unfiled";
          throw err;
        });
      }
      return { effects: keyed };
    }
  };

  const fileCall = async (s: Pick<z.infer<typeof ModuleSub>, "id" | "workspace_id" | "module" | "handler">, e: Extract<Effect, { kind: "call" }>, ev: Delivered, key: string): Promise<ToolResult> => {
    const as = ports.callsOf?.(s.module)?.as;
    if (!ports.moduleCall || !as) return refusedResult(refuse("no_identity", `module ${s.module} declares no calls.as agent`));
    // The authority of the event the call names, or with `of`, of the source events it is for (a work pass acts for the owner's word it recorded).
    const authority = await store.tx((tx) => effectAuthority({ ...deps, tx, ws: s.workspace_id }, s, ev, e.of, applyCtx(s.module, () => key)));
    // A call caused by someone other than the owner names the events it is for, so their policy goes with it (fails closed).
    if (!e.of && (await store.tx((tx) => policyOfPositions(tx, s.workspace_id, [ev.position]))).policy !== null) return refusedResult(refuse("policy_mismatch", "a call made from someone else's message names the events it is for (`of`)"));
    return ports.moduleCall(s.workspace_id, { module: s.module, agent: as, connection: e.connection, tool: e.tool, args: e.args, authority, key: e.key ?? key, ...(e.of ? { of: e.of } : {}) });
  };

  // A step slow enough to hold up the rest of the pass names itself.
  const timedStep = async (what: string, fn: () => Promise<void>) => {
    const t0 = performance.now();
    await fn();
    const ms = Math.round(performance.now() - t0);
    if (ms >= SLOW_PASS_MS) log("warn", "consumer", `${what} took ${ms} ms`);
  };
  // Only modules with a subscription behind the router's checkpoint: a caught-up lane has nothing to read, and one waiting out a
  // reset or a restart backoff is read when that ends.
  const modulesBehind: DueRows = (bind) => {
    if (!ports.workspace || !ports.subscribers) return undefined;
    const waiting = [
      ...[...parked].flatMap(([id, at]) => (at > deps.now().getTime() ? [id] : [])),
      ...[...restartParked].flatMap(([id, r]) => (r.resumeAt > performance.now() ? [id] : [])),
      ...[...planUnavailableParked].flatMap(([id, r]) => (r.resumeAt > performance.now() ? [id] : [])),
    ];
    return `select distinct s.module from core.subscriptions s join core.subscriptions r on r.workspace_id = s.workspace_id and r.owner_kind = 'router'
      where s.owner_kind = 'module' and s.state = 'active' and s.workspace_id = ${bind(ports.workspace)} and s.position < r.position and not (s.id = any(${bind(waiting)}))`;
  };
  // Each module's lanes run on their own: the pass kicks them and never waits for a handler.
  const kickLanes = async (rows: Record<string, unknown>[]) => {
    const ws = ports.workspace;
    if (ws && !closed) for (const r of rows) laneOf(ws, z.string().parse(r.module)).kick();
  };
  // Only subscriptions behind the router's checkpoint that would move or deliver: every branch of an agent pass needs something routed past its cursor.
  const agentsBehind: DueRows = () => `select s.workspace_id, s.id from core.subscriptions s join core.subscriptions r on r.workspace_id = s.workspace_id and r.owner_kind = 'router'
    where (s.task_id is not null or s.routine is not null) and s.owner_kind = 'agent' and s.state = 'active' and s.position < r.position and not ${KEEPS_CHECKPOINT(modelWorkedSql(deps, "s.workspace_id"))}`;
  const agentPasses = async (rows: Record<string, unknown>[]) => {
    // One subscription's failure is logged and the rest go on.
    for (const s of rows.map((r) => z.object({ workspace_id: WorkspaceId, id: z.string() }).parse(r))) await agentPass(s).catch((err: unknown) => log("error", "consumer", `subscription ${s.id} failed`, err));
  };
  const route = o.route;
  // Module lanes read only to the router's checkpoint, so they may run before its catch-up too: a long route then
  // never holds work that is already routed, and the second kick picks up what the route just routed.
  const steps: DueStep[] = [
    { name: "routed modules", due: modulesBehind, run: kickLanes },
    // A routing failure never stops delivery of what is already routed.
    ...(route ? [{ name: "route", due: route.due, run: () => timedStep("routing", route.pass) }] : []),
    { name: "agents", due: agentsBehind, run: (rows) => timedStep("agent delivery", () => agentPasses(rows)) },
    { name: "modules", due: modulesBehind, run: kickLanes },
  ];
  // One lane a module: its subscriptions in turn, one invocation at a time, as module code expects (a work pass never runs beside
  // the handler that records its work); the lanes of different modules run side by side.
  const lanes = new Map<string, ReturnType<typeof serialLane>>();
  let closed = false;
  const laneOf = (ws: WorkspaceId, module: string) => {
    const known = lanes.get(module);
    if (known) return known;
    const lane = serialLane(`consumer ${module}`, async () => {
      const { rows } = await store.pool.query(
        "select workspace_id, id, module, handler, position, filter, state, tries from core.subscriptions where owner_kind = 'module' and state = 'active' and workspace_id = $1 and module = $2 order by handler",
        [ws, module],
      );
      let more = false;
      // One plain read of the router's checkpoint for the whole lane: a subscription with nothing routed past its cursor needs no
      // transaction. It is only a hint; a pass that goes on reads the checkpoint again inside its transaction.
      const through = rows.length ? await ceiling(store.pool, ws) : undefined;
      for (const s of rows.map((r) => ModuleSub.parse(r))) {
        if (through === undefined || through <= s.position) continue;
        // A subscription still behind after a full page goes again at once, rather than one page per kick.
        if (await modulePass(s).catch((err: unknown) => (log("error", "consumer", `subscription ${s.id} failed`, err), false))) more = true;
      }
      return more;
    });
    lanes.set(module, lane);
    return lane;
  };
  const loop = (o.clock ?? dueClock(store.pool)).lane("consumer", steps);
  const listening = store.listen("events", { notify: loop.kick, reconnected: loop.kick });
  return {
    // A drain: one consumer pass, then every lane until it has caught up.
    pass: async () => {
      await loop.run();
      await Promise.all([...lanes.values()].map((l) => l.idle()));
    },
    /** What the delivery health check reads of a module: its slowest recent handler and its last broken delivery. */
    delivery: {
      slowest: (module: string) => slowestOf(module),
      breachAt: (module: string) => lastBreach.get(module),
      // The module's episode ended: its timings and breach start afresh.
      settled: (module: string) => {
        timings.delete(module);
        lastBreach.delete(module);
        lastTimeout.delete(module);
      },
    },
    // Q6: one poisoned or skipped event delivered again under fresh keys, with the live pass's eligibility: an event this
    // subscription would not be handed is refused. The `replayed` record commits with the delivery. `still` is the caller's
    // authority recheck at delivery ([R:core.policy-one-check]): once where the handler starts, and again in the transaction
    // that commits its effects, with that transaction's `tx`.
    replay: async (ws: WorkspaceId, sub: string, at: bigint, ...rest: [by: Actor, still?: (tx?: Tx) => Promise<void | Refusal>]): Promise<void | Refusal> => {
      const [by, still] = rest;
      const row = await store.pool.query("select s.* from core.subscriptions s where s.workspace_id = $1 and s.id = $2", [ws, sub]);
      const kind = z.enum(["agent", "module", "router"]).safeParse(row.rows[0]?.owner_kind);
      if (!kind.success) return refuse("unknown_subscription", "no such subscription");
      // The router's Replay drains the withheld event's connection, in its own order.
      if (kind.data === "router") {
        if (closed) return refuse("unavailable", "the consumer is shutting down");
        return o.replayRoute ? o.replayRoute(ws, at, by, still) : refuse("not_wired", "no router replay in this build");
      }
      if (at > z.coerce.bigint().parse(row.rows[0]?.position)) return refuse("not_reached", "the subscription has not reached that event yet");
      // Each replay request gets its own key, so two concurrent requests are two deliveries, each recorded once.
      const k = randomUUID();
      // A delivered replay settles the poison it answers, so the Board stops offering the same replay.
      const record = async (tx: Tx) => {
        await tx.query("update core.dispositions set resolved_at = now() where workspace_id = $1 and subject = $2 and position = $3 and outcome = 'poison' and resolved_at is null", [ws, `subscription:${sub}`, at.toString()]);
        await subscriptionDisposition(tx, ws, sub, { outcome: "replayed", why: `replayed by ${by.kind}`, position: at, detail: { resolved: true } });
      };
      // Only what the router has routed, as the live pass reads.
      const one = async (tx: Tx) => {
        const through = await ceiling(tx, ws);
        if (through === undefined || at > through) return undefined;
        const r = await read(tx, ws, at - 1n, { limit: 1 });
        const e = r.rows[0];
        return e && e.position === at ? e : undefined;
      };
      if (kind.data === "agent") {
        return store.tx(async (tx) => {
          const e = await one(tx);
          if (!e) return refuse("pruned", "the event is not in the routed log");
          // Another replay of the same poisoned event may have delivered it while this one waited: the row lock orders the two.
          if (await replaySettled(tx, ws, sub, at)) return refuse("settled", "the set-aside event was already replayed");
          // The live pass's guards, and a routine that may run now, and its own kind and source filters.
          const w: W = { ...deps, tx, ws };
          const s = await lockedAgentSub(w, sub, "wait");
          if (s === "gone") return refuse("unknown_subscription", "no such subscription");
          if (s === "busy") return refuse("busy", "the routine's slot is filing; replay it again");
          if (s === "off" || s.held) return refuse("not_deliverable", "this subscription is not handed that event");
          const conn = connectionOf(e);
          const kindOk = !s.kinds.length || s.kinds.includes(e.kind);
          const sourceOk = !s.sources.length || s.sources.includes(e.source) || (conn !== undefined && e.source.startsWith(RELEASE) && s.sources.includes(conn));
          if (!kindOk || !sourceOk) return refuse("not_deliverable", "this subscription is not handed that event");
          const [d] = (await agentInputs(w, s, [e])).owed;
          if (!d) return refuse("not_deliverable", "this subscription is not handed that event");
          let task: TaskId | undefined;
          try {
            task = s.routine ? await routineTask(w, s) : (s.task_id ?? undefined);
          } catch (err) {
            if (err instanceof RoutineBusy) return refuse("busy", "the routine's standing task is locked; replay it again");
            throw err;
          }
          if (!task) return refuse("not_deliverable", "this subscription is not handed that event");
          await enqueue(w, { ...d, task, key: `sub:${sub}:${at}:r${k}`, input: { ...d.input, body: { ...(typeof d.input.body === "object" ? d.input.body : {}), replayed: true } } });
          await record(tx);
          return undefined;
        });
      }
      const calls = ports.subscribers;
      if (!calls) return refuse("not_wired", "no module subscribers in this build");
      const s = ModuleSub.parse(row.rows[0]);
      const events = await store.tx(async (tx) => {
        const e = await one(tx);
        return e ? (await moduleEvents(tx, ws, s, [e])).events : undefined;
      });
      if (!events) return refuse("pruned", "the event is not in the routed log");
      if (!events.length) return refuse("not_deliverable", "this subscription is not handed that event");
      const keyOf: KeyOf = (p, n) => `sub:${s.id}:${p}:r${k}:${n}`;
      const first = events[0];
      const delivery = first ? kindOf(first, s.module) : "event";
      // In the module's lane, so a replay never runs beside the module's live delivery.
      return laneOf(ws, s.module).exclusive(async () => {
        // Checked where it starts, so a replay queued behind a busy handler never begins once the consumer closes.
        if (closed) return refuse("unavailable", "the consumer is shutting down");
        // The lane may have waited on a busy handler while the caller's authority was revoked: recheck where the handler
        // starts. A replay that ran first has settled the row, so this one delivers nothing.
        const held = await still?.();
        if (held) return held;
        if (await store.tx((tx) => replaySettled(tx, ws, sub, at))) return refuse("settled", "the set-aside event was already replayed");
        const done = await runHandler(s, events, calls, delivery, keyOf, still);
        if ("error" in done) return done.refused ?? refuse("handler_failed", done.error);
        if (done.effects.some((k) => k.result?.kind === "refused" && k.result.code === "plan_unavailable")) return refuse("unavailable", "a call could not be planned for a transient fault; replay it again");
        try {
          // Recheck in the transaction that commits the effects: authority revoked while the handler ran is refused there.
          const atClaim = await oneAtATime(() =>
            store.tx(async (tx) => {
              const gone = await still?.(tx);
              if (gone) return gone;
              await applyEffects({ ...deps, tx, ws }, s, done.effects, events, applyCtx(s.module, keyOf));
              await record(tx);
              return undefined;
            }),
          );
          if (atClaim) return atClaim;
        } catch (err) {
          if (err instanceof EffectDeferred) return refuse("busy", "a routine's slot is filing; replay it again");
          // An effect the database refuses as data (class 22) or integrity (class 23) fails the same way every time: the
          // event stays set aside, as a handler failure does, rather than throwing out of the write that filed this replay.
          // Anything else is retried as is.
          const code = z.object({ code: z.string() }).safeParse(err);
          if (!code.success || !/^2[23]/.test(code.data.code)) throw err;
          return refuse("effects_failed", err instanceof Error ? err.message.slice(0, 500) : code.data.code);
        }
        restartParked.delete(s.id);
        planUnavailableParked.delete(s.id);
        return undefined;
      });
    },
    async close() {
      // Intake stops at once, before any wait: the loop, every lane, and any lane the running pass would add.
      closed = true;
      const stopping = [loop.close(), ...[...lanes.values()].map((l) => l.close())];
      await (await listening).close();
      await Promise.all(stopping);
    },
  };
}


async function stillAt(tx: Tx, s: { workspace_id: WorkspaceId; id: string; position: bigint }): Promise<boolean> {
  const { rowCount } = await tx.query("select 1 from core.subscriptions where workspace_id = $1 and id = $2 and position = $3 and state = 'active' for update", [s.workspace_id, s.id, s.position.toString()]);
  return rowCount === 1;
}

