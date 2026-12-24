// What a module subscriber returns (the `Effect` union) and how the kernel applies it, in the transaction that moves the
// subscription's checkpoint.
import { z } from "zod";
import { argsDigest } from "@aidenhq/core-sdk";
import { effectOf } from "../../../sdk/src/effects.ts";
import { append, lockHead, recordNotice } from "../../events/index.ts";
import { Actor, AgentId, Authority, CHECK_INPUT_PREFIX, isMap, TaskId, UNBOUND, UserId, WorkspaceId, type Provenance, type Refusal, OPEN_TASK } from "../../kinds/index.ts";
import { lockNumbering, type Tx } from "../../store/index.ts";
import type { ToolResult } from "../../writes/index.ts";
import { applyPending, attachFiling, attachFilingToTask, attachOnce, authorityFor, chatTask, close, comment, createTask, enqueue, eventConversation, filed, mismatched, notice, stop, type Conversation, type W } from "../tasks.ts";
import { claimEffect, recordEffect } from "../../engine/index.ts";
import { unarmedSql } from "../unarmed-sql.ts";
import { lowest, policyOfFiling } from "../../policy/index.ts";
import { agentByKey, ROUTINE_COLS, RoutineRow, routineInput, routineTask, RoutineBusy, standingTarget, subscriptionDisposition, tryLockRoutineFor, tryLockRoutineText } from "./routines.ts";
import { ownerId } from "../../identity/index.ts";

// An event as a subscriber receives it: owner fields from a connection that does not attest are stripped, and a held or
// pending event (a summoned conversation's) is flagged for module subscribers, which still see it.
// A module selector naming connection `core` reads the kernel's own events (`task.done`, `task.cancelled`, …).
export type Delivered = { position: string; source: string; sourceId: string; connection?: string; kind: string; actor: Actor; body: unknown; at: string; taskId?: string; route?: "held" | "pending"; released?: true };


// What an owner channel's button press says (the notify module decides it): one decision on its digest and the text it sat under, or every waiting one.
type ChannelTap = { answer: "approve" | "reject"; decision?: string | undefined; digest?: string | undefined; shown?: string | undefined; all?: boolean | undefined; before?: number | undefined; quoted?: { at: string; id: string } | undefined };
// Decides a channel button press as the owner, like a phone's tap; the words come back for the owner.
/** Answers a module's question as the owner, from its button on their channel; words come back only when it did not count. */
export type Answer = (tx: Tx, ws: WorkspaceId, connection: string, a: { question: string; option: number; label: string; shown: string }) => Promise<string | undefined>;
export type Tap = (tx: Tx, ws: WorkspaceId, connection: string, t: ChannelTap) => Promise<string>;

// What a module subscriber may return (the SDK's union), its task ids branded as the kernel parses them.
export const Effect = effectOf(TaskId);
export type Effect = z.infer<typeof Effect>;


// A module's reply, stop and call receipts reach only that module's own subscriptions.
export const RECEIPT = "reply.outcome";
export const STOP_RECEIPT = "stop.outcome";
export const CALL_RECEIPT = "call.outcome";
/** How a module's question to the owner ended (src/notify/question.ts). */
export const QUESTION_RECEIPT = "question.outcome";
export const COMMENT_RECEIPT = "comment.outcome";

// Calls whose subscriber retries an unknown outcome or a spend-limit refusal (`module:connection.tool`): only these skip
// the refused disposition that would make a retryable failure a dead event.
const RETRYABLE_CALLS = new Set(["github:github.github_product_issue"]);

export type Keyed = { effect: Effect; n: number; result?: ToolResult };
export type KeyOf = (position: string, n: number) => string;
export const refusedResult = (r: Refusal): ToolResult => ({ kind: "refused", code: r.code, why: r.why, ...(r.retryAt === undefined ? {} : { retryAt: r.retryAt }) });


export type ApplyCtx = {
  keyOf: KeyOf;
  owns: (connection: string) => boolean;
  tap?: Tap;
  answer?: Answer;
  // The module's words may reach the owner (a notice, an owner filing): TIER.ownerNotices.
  ownerVoice: boolean;
  closesLabelled: readonly string[];
  // The module that declares a source connection: the one whose bound run staged that source's files.
  ownerOf?: (connection: string) => string | undefined;
  verifyOf: (tx: Tx, ws: WorkspaceId, positions: string[]) => Promise<{ actors: Actor[]; missing: string[]; files: { connection: string; key: string }[] }>;
};

// The staged file keys a source event names in its data (`data.files`: `{ key, name }` for staged, `{ name, why }` for omitted).
export function eventFileKeys(body: unknown): string[] {
  const data = isMap(body) && isMap(body.data) ? body.data : undefined;
  const list = data && Array.isArray(data.files) ? data.files : [];
  return list.flatMap((f) => (isMap(f) && typeof f.key === "string" ? [f.key] : []));
}

// The task rows a batch's effects end or comment on, locked in one stable order before anything in the batch takes the
// event head: the order every transaction takes (a task, then the numbering, then the head). `close_keyed` and the
// marked effects resolve their tasks here, so the set is what they act on; each applying case asserts its task is in it.
class Prelocked {
  readonly #ids: Set<string>;
  // Only `prelock` makes one, right after taking the rows' locks.
  private constructor(ids: Set<string>) {
    this.#ids = ids;
  }
  static taken(ids: Set<string>): Prelocked {
    return new Prelocked(ids);
  }
  has(task: string): boolean {
    return this.#ids.has(task);
  }
  // A task this transaction inserted is its own from the insert on: a later marked effect in the batch may act on it.
  made(task: string): void {
    this.#ids.add(task);
  }
}
/** A batch that met a routine a slot was filing: nothing is applied and it runs again on a later pass. */
export class EffectDeferred extends Error {}

// The standing subscription each enqueue targets, read before its row or task is locked.
type Targets = Map<string, { id: string; task: TaskId | null; schedule: string | null; routine: string | null }>;

async function prelock(w: W, s: { module: string }, effects: Keyed[], ctx: ApplyCtx): Promise<{ locked: Prelocked; keyed: Map<string, TaskId[]>; targets: Targets }> {
  const ids = new Set<string>();
  const keyed = new Map<string, TaskId[]>();
  const targets: Targets = new Map();
  // A plain standing subscription (no routine) has no routine lock to order this batch against delivery: its row is
  // locked first, the order delivery takes. A routine's row is locked after its task, as a module refresh and a routine
  // delivery take them.
  const rows = new Set<string>();
  for (const { effect: e, n } of effects) {
    if (e.kind === "comment" || (e.kind === "enqueue" && e.task)) ids.add(e.task ?? "");
    if (e.kind === "create_task" && e.attach) for (const id of typeof e.attach === "string" ? await filingTasks(w, e.attach, false) : [e.attach.task]) ids.add(id);
    // A filing whose key a task already carries lands there and may carry its request policy onto it: that row is locked here too.
    if (e.kind === "create_task" && !e.attach && e.key) {
      const prior = await filed(w, { key: e.key, closed: e.dedupe_closed === true, filer: s.module });
      if (prior) ids.add(prior.id);
    }
    if (e.kind === "close_keyed") {
      const hit = await closableByKey(w, s.module, e.key, ctx.closesLabelled);
      keyed.set(e.key, hit);
      for (const id of hit) ids.add(id);
    }
    if (e.kind === "comment_marked" || e.kind === "close_marked") for (const id of await markedOpen(w, e.markers)) ids.add(id);
    // An enqueue to a routine's standing task locks that task here, with the batch's other task rows: its subscription
    // row is locked only later, in `applyEach`, so this batch takes a task before its subscription, the order a module
    // refresh and a routine delivery take them (`writeRoutines` locks standing tasks, then updates their subscriptions).
    if (e.kind === "enqueue" && !e.task) {
      const agent = await agentByKey(w, e.agent);
      const target = agent ? await standingTarget(w, agent, e.routine ?? null) : undefined;
      if (target) {
        targets.set(`${e.position}:${n}`, target);
        if (target.task) ids.add(target.task);
        if (target.routine === null) rows.add(target.id);
      }
    }
  }
  ids.delete("");
  if (rows.size) await w.tx.query("select 1 from core.subscriptions where workspace_id = $1 and id = any($2::uuid[]) order by id for update", [w.ws, [...rows].sort()]);
  await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = any($2::uuid[]) order by id for no key update", [w.ws, [...ids].sort()]);
  // The routine lock comes after the task rows and before the numbering lock: a slot, delivery or other batch working
  // the routine defers this one (all try it), and a slot's filing never waits on numbering this batch holds.
  for (const { effect: e, n } of effects) {
    if (e.kind !== "enqueue" || e.task) continue;
    const target = targets.get(`${e.position}:${n}`);
    const held = target ? (target.schedule ? await tryLockRoutineFor(w.tx, w.ws, target.schedule) : target.routine ? await tryLockRoutineText(w.tx, w.ws, target.routine) : true) : true;
    if (!held) throw new EffectDeferred("a routine's slot is filing");
  }
  // An adoption takes the numbering lock inside the batch: take it now, before any effect appends (a task, then the numbering, then the head).
  // A guarded close reads whether a child exists, which only the numbering lock orders against a child's creation.
  if (effects.some(({ effect: e }) => (e.kind === "create_task" && e.attach !== undefined) || (e.kind === "close_marked" && e.unarmed_item !== undefined))) await lockNumbering(w.tx, w.ws);
  const locked = Prelocked.taken(new Set(ids));
  return { locked, keyed, targets };
}

const assertLocked = (locked: Prelocked, task: string, what: string) => {
  if (!locked.has(task)) throw new Error(`${what}: task ${task} was not locked before the event head`);
};

const filingTasks = async (w: W, key: string, closed: boolean): Promise<string[]> =>
  (await w.tx.query(`select t.id from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id where m.workspace_id = $1 and m.marker = $2 and m.filer is not null and ($3::boolean or ${OPEN_TASK("t")})`, [w.ws, key, closed])).rows.map((r) => String(r.id));

const markedOpen = async (w: W, markers: string[]): Promise<string[]> =>
  (await w.tx.query(`select t.id from core.tasks t where t.workspace_id = $1 and ${OPEN_TASK("t")} and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($2::text[]))`, [w.ws, markers])).rows.map((r) => String(r.id));

// The open task carrying the filing `key` that this module may end: it filed it (role 'owner'), or its manifest closes one of
// the task's labels. A send whose delivery is unknown is the owner's to resolve first (as a stop refuses): that task stays.
async function closableByKey(w: W, module: string, key: string, labels: readonly string[]): Promise<TaskId[]> {
  const { rows } = await w.tx.query(
    `select t.id from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.marker = $2 and m.filer is not null and ${OPEN_TASK("t")}
       and ((m.filer = $3 and m.role = 'owner') or t.labels && $4::text[])
       and t.waiting_on->>'kind' is distinct from 'delivery'
     order by t.id`,
    [w.ws, key, module, [...labels]],
  );
  return rows.map((r) => TaskId.parse(r.id));
}

// A module's effect refused, as one disposition on its subscription naming the handler and the event.
const refuseEffect = (w: W, s: { id: string; module: string; handler: string }, position: string, why: string) =>
  subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: ${why}`, position: BigInt(position) });

// The owner told where they wrote: a reply notice on the connection their message came by, in its thread when it is one.
const replyToOwner = (w: W, via: string, o: { key: string; dedupe: string; text: string; task?: TaskId | undefined; where?: { channel?: string | undefined; thread?: string | undefined; entry?: string | undefined } | undefined }) =>
  recordNotice(w.tx, w.ws, {
    source: "core",
    key: o.key,
    actor: { kind: "system" },
    ...(o.task ? { task: o.task } : {}),
    notice: { kind: "reply", text: o.text, dedupe_key: o.dedupe, via, ...(o.where?.channel && o.where.thread ? { channel: o.where.channel, thread: o.where.thread, ...(o.where.entry ? { entry: o.where.entry } : {}) } : {}) },
  });

// The authority an effect acts with: the event it names, or with `of`, the lowest of the source events it is for (verified from
// the log). One missing (pruned, never delivered to this module) makes it external, and says so in a disposition.
export async function effectAuthority(w: W, s: { id: string; module: string; handler: string }, ev: Delivered, of: string[] | undefined, ctx: ApplyCtx): Promise<Authority> {
  if (!of) return authorityFor(w, ev.actor);
  const { actors, missing } = await ctx.verifyOf(w.tx, w.ws, of);
  if (missing.length) {
    await refuseEffect(w, s, ev.position, `the source event${missing.length > 1 ? "s" : ""} ${missing.slice(0, 5).join(", ")} it names (of) ${missing.length > 1 ? "are" : "is"} no longer in the log or not this module's: it runs as external`);
    return "external";
  }
  const as: Authority[] = [];
  for (const a of actors) as.push(await authorityFor(w, a));
  return lowest(as);
}

// Every effect acts with the authority of the event it names (or, with `of`, of the source events it is for); a module adds
// no authority of its own.
export async function applyEffects(w: W, s: { id: string; module: string; handler: string }, effects: Keyed[], events: Delivered[], ctx: ApplyCtx) {
  const { locked, keyed, targets: standing } = await prelock(w, s, effects, ctx);
  // Enqueues and comments hold their spawn: each target decides it once, after the whole batch is owed, so one batch is one attempt.
  const targets = new Map<string, { agent: AgentId; task: TaskId }>();
  // A `say` goes after the rest: a reply locks its task before anything appends to the log (the order a finishing run
  // takes), and the line can then name the task its event's reply landed on.
  const ordered = [...effects.filter((k) => k.effect.kind !== "say"), ...effects.filter((k) => k.effect.kind === "say")];
  await applyEach(w, s, ordered, events, ctx, standing, targets, locked, keyed);
  for (const t of targets.values()) await applyPending(w, t, { kind: "due", now: w.now() });
}

// The request policy a module's filing or note carries (an outsider's message makes it background), recorded for its assignee,
// else for the module's own agent. An install with no agent at all files nothing for anyone to run.
async function filingPolicy(w: W, module: string, src: { of: string[] | undefined; event: string; agent?: AgentId | null | undefined; note?: true }): Promise<Provenance> {
  const agent = src.agent ?? AgentId.optional().parse((await w.tx.query("select id from core.agents where workspace_id = $1 order by (module = $2) desc, key limit 1", [w.ws, module])).rows[0]?.id);
  return agent ? policyOfFiling(w, { of: src.of, event: src.event, agent, ...(src.note ? { note: true as const } : {}) }) : UNBOUND;
}
// A filing that joins a task already there (an adoption, a second origin) carries its item's policy onto it, so work on it is
// held to the most restrictive of what caused it. Only a task this batch prelocked: no row lock is taken after the numbering lock.
async function carryPolicy(w: W, task: TaskId, p: Provenance): Promise<void> {
  if (!p.policy) return;
  await w.tx.query("update core.tasks set policy_id = $3 where workspace_id = $1 and id = $2 and policy_id is null", [w.ws, task, p.policy]);
  // Work already queued there starts under it too (a run already under way is held off its new input, `codex-input.ts`).
  await w.tx.query("update core.work_items set policy_id = $3 where workspace_id = $1 and task_id = $2 and state = 'open' and policy_id is null and not exists (select 1 from core.attempts a where a.workspace_id = $1 and a.work_item = core.work_items.id)", [w.ws, task, p.policy]);
}

async function applyEach(w: W, s: { id: string; module: string; handler: string }, effects: Keyed[], events: Delivered[], ctx: ApplyCtx, standing: Targets, targets: Map<string, { agent: AgentId; task: TaskId }>, locked: Prelocked, keyed: Map<string, TaskId[]>) {
  const { keyOf, owns, tap, answer, ownerVoice } = ctx;
  // The task each event's reply landed on, so a reply to that event's line (the voice echo) threads back to it.
  const landed = new Map<string, TaskId>();
  // The standing subscriptions this batch has already locked: a later enqueue to one is the row's only writer, so a
  // target that moved since the prelock is this batch's own change (a first standing task it just filed).
  const lockedSubs = new Set<string>();
  const refused = (e: { position: string }, why: string) => refuseEffect(w, s, e.position, why);
  // The module's own event: a receipt of how its effect ended, or what it emitted.
  const toModule = (kind: string, sourceId: string, body: unknown) => append(w.tx, w.ws, { source: s.module, sourceId, kind, actor: { kind: "system" }, body });
  // The connection an attested owner's own message on a source came by, when it speaks as the owner: only through the
  // module that owns that connection (it already supplies those events' text and owner flag), so an effect adds no authority.
  const ownerVia = async (ev: Delivered): Promise<string | undefined> => (ev.actor.kind === "connector" && owns(ev.actor.connection) && (await authorityFor(w, ev.actor)) === "owner" ? ev.actor.connection : undefined);
  for (const { effect: e, n, result } of effects) {
    const ev = events.find((x) => x.position === e.position);
    if (!ev) continue;
    const k = keyOf(e.position, n);
    const item = `sub:${s.id}`;
    switch (e.kind) {
      case "enqueue": {
        const agent = await agentByKey(w, e.agent);
        // Without a task: the standing task of the named routine, or of the agent's one subscription. A routine that may
        // not run refuses it, and its slot is the input's due time.
        const row = agent && !e.task
          ? await w.tx.query(`select ${ROUTINE_COLS} from core.subscriptions s
               where s.workspace_id = $1 and s.agent_id = $2 and s.owner_kind = 'agent' and (s.task_id is not null or s.routine is not null) and ($3::text is null or s.routine = $3) for update of s`, [w.ws, agent, e.routine ?? null])
          : undefined;
        const sub = row?.rowCount === 1 ? RoutineRow.parse(row.rows[0]) : undefined;
        // The prelock locked this routine's task before its subscription row; a move since then (a refresh or another
        // delivery) runs the batch again on a later pass rather than acting on a row this transaction did not lock.
        const promised = row?.rowCount === 1 ? standing.get(`${e.position}:${n}`) : undefined;
        if (sub && !lockedSubs.has(sub.id) && (!promised || promised.schedule !== sub.schedule_id || (promised.task ?? null) !== (sub.task_id ?? null))) {
          throw new EffectDeferred("the routine's standing task moved");
        }
        if (!sub && promised) throw new EffectDeferred("the routine's standing task moved");
        if (sub) lockedSubs.add(sub.id);
        if (sub?.held) {
          await refused(e, `routine ${sub.routine} may not run now (paused, its agent off, or a connection it needs disconnected)`);
          break;
        }
        let target = e.task;
        if (!target && sub) {
          try {
            target = sub.routine ? await routineTask(w, sub) : (sub.task_id ?? undefined);
          } catch (err) {
            if (err instanceof RoutineBusy) throw new EffectDeferred("the routine's standing task is locked");
            throw err;
          }
        }
        const task = target ? await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3", [w.ws, target, agent]) : undefined;
        if (!agent || !target || !task?.rowCount) {
          await refused(e, `no ${e.task ? `task ${e.task}` : e.routine ? `routine ${e.routine} task` : "one standing task"} assigned to ${e.agent}`);
          break;
        }
        targets.set(`${agent}:${target}`, { agent, task: target });
        await enqueue(w, { agent, task: target, key: k, hold: true, merge: true, ...(sub?.due_at ? { due: sub.due_at } : {}), provenance: await filingPolicy(w, s.module, { of: e.of, event: ev.position, agent, note: true }), input: { sender: ev.actor, authority: await effectAuthority(w, s, ev, e.of, ctx), body: routineInput(sub?.due_at ?? null, { kind: "subscriber", module: s.module, position: e.position, body: e.body }) } });
        break;
      }
      case "create_task": {
        const authority = await effectAuthority(w, s, ev, e.of, ctx);
        const file = e.key ? { key: e.key, filer: s.module, ...(e.dedupe_closed ? { closed: true } : {}), ...(e.reconcile ? { reconcile: true } : {}), ...(e.evidence ? { evidence: e.evidence } : {}) } : undefined;
        if (file && typeof e.attach === "object") {
          // An adoption: an owner filing on one open task that has none of this module's, allowed only for a label the module closes.
          assertLocked(locked, e.attach.task, "create_task attach");
          const r = e.role !== "owner" ? { why: "an adoption is an owner filing: pass role: owner" } : !ctx.ownerVoice ? { why: "an adoption is an owner filing, which only an official or local module makes" } : await attachFilingToTask(w, e.attach.task, file, { kind: "system" }, ctx.closesLabelled);
          if (typeof r === "object") await refused(e, r.why);
          else if (r === e.attach.task) await carryPolicy(w, r, await filingPolicy(w, s.module, { of: e.of, event: ev.position }));
          break;
        }
        if (file && typeof e.attach === "string") {
          // A second filing on another producer's open task: evidence, or owner only for a module that closes its label.
          const onto = await filingTasks(w, e.attach, false);
          for (const t of onto) assertLocked(locked, t, "create_task attach");
          const role = e.role === "owner" && ctx.ownerVoice && ctx.closesLabelled.length && onto.length && (await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and labels && $3::text[]", [w.ws, onto[0], [...ctx.closesLabelled]])).rowCount ? "owner" : "evidence";
          const r = await attachFiling(w, e.attach, { ...file, role }, { kind: "system" });
          if (typeof r === "object") {
            await refused(e, r.why);
            break;
          }
          if (onto.includes(r)) await carryPolicy(w, r, await filingPolicy(w, s.module, { of: e.of, event: ev.position }));
          await attachTaskFiles(w, r, { ev, effect: e, ctx, key: k, item, created: false, targets });
          break;
        }
        const owner = e.owner ? await ownerId(w.tx, w.ws) : undefined;
        const settler = e.prefer === "fleet_ops" ? (await w.tx.query("select id from core.agents where workspace_id = $1 and settler and enabled", [w.ws])).rows[0] : undefined;
        const agent = e.owner ? undefined : settler ? AgentId.parse(settler.id) : await agentByKey(w, e.agent ?? "");
        if (e.owner ? !owner : !agent) {
          await refused(e, `${e.owner ? "this install has no owner" : `no agent ${e.agent}`}`);
          break;
        }
        const attachment = Boolean(e.files?.length || e.omitted?.length);
        let created = false;
        let otherReads = false;
        const task = await createTask(w, {
          route: agent !== undefined,
          title: e.title,
          ...(e.body === undefined ? {} : { body: e.body }),
          assignee: agent ? { agent } : { user: UserId.parse(owner) },
          ...(e.markers ? { markers: e.markers } : {}),
          ...(file ? { file } : {}),
          filedBy: s.module,
          ...(e.labels ? { labels: e.labels } : {}),
          ...(e.priority ? { priority: e.priority } : {}),
          ...(e.reads ? { tools: e.reads, readOnly: true } : {}),
          ...(attachment ? { hold: true } : {}),
          by: { kind: "system" },
          authority,
          effect: { key: k, item },
          input: { key: k, body: { kind: "subscriber", module: s.module, position: e.position } },
          provenance: await filingPolicy(w, s.module, { of: e.of, event: ev.position, agent }),
          otherReads: () => void (otherReads = true),
          // A key some task already carries comes back as that task, which this batch did not lock: only an insert is its own.
          inserted: (t) => {
            created = true;
            locked.made(t);
          },
        });
        if (otherReads) {
          await refused(e, `the filing key ${e.key} is already on a task that is not held to these reads`);
          break;
        }
        if (attachment) await attachTaskFiles(w, task, { ev, effect: e, ctx, key: k, item, created, targets });
        break;
      }
      case "comment": {
        assertLocked(locked, e.task, "comment");
        const task = await w.tx.query("select status from core.tasks where workspace_id = $1 and id = $2", [w.ws, e.task]);
        if (!task.rowCount) {
          await refused(e, `no task ${e.task}`);
          break;
        }
        const status = String(task.rows[0]?.status);
        if (e.open_only && status !== "open" && status !== "waiting_owner") {
          // Read under the lock taken before the head, so the module hears the task's state as the note would have met it.
          await toModule(COMMENT_RECEIPT, `${k}:comment:refused`, { position: e.position, task: e.task, outcome: "refused", why: `the task is ${status}` });
          break;
        }
        // The module's own words: never the triggering sender's authority.
        const owner = await w.tx.query("select assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [w.ws, e.task]);
        const assignee = AgentId.nullable().parse(owner.rows[0]?.assignee_agent_id ?? null);
        if (assignee) targets.set(`${assignee}:${e.task}`, { agent: assignee, task: e.task });
        const provenance = await filingPolicy(w, s.module, { of: e.of, event: ev.position, agent: assignee, note: true });
        // A note one conversation caused never lands on a task bound to another: refused before its text is on the task.
        const why = provenance.policy ? await mismatched(w, e.task, provenance.policy) : undefined;
        if (why) {
          await refused(e, why);
          break;
        }
        if (e.files?.length || e.omitted?.length) {
          const pairs = await stagedFilesOf(w, ev, e.of, ctx);
          const attached = e.files?.length ? await attachStaged(w, e.task, { pairs, keys: e.files, key: `${k}:files`, item, by: ev.actor }) : { missing: [], attached: [] };
          const omitted = e.omitted ?? [];
          if (omitted.length || attached.missing.length) {
            await comment(w, e.task, { body: attachmentNote(omitted, attached.missing), by: { kind: "system" }, effect: { key: `${k}:files:note`, item }, attach: true });
          }
        }
        await comment(w, e.task, { body: e.body, by: { kind: "system" }, effect: { key: k, item }, hold: true, ...(e.wake ? { wake: true } : {}), provenance });
        break;
      }
      case "comment_marked": {
        // Every task row is locked, in one order, before the first comment takes the event head's lock (the order an attempt's transaction takes them).
        const open = await w.tx.query(
          `select t.id, t.assignee_agent_id from core.tasks t
           where t.workspace_id = $1 and ${OPEN_TASK("t")}
             and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($2::text[]))
           order by t.id for no key update`,
          [w.ws, e.markers],
        );
        const provenance = await filingPolicy(w, s.module, { of: e.of, event: ev.position, note: true });
        for (const [i, row] of open.rows.entries()) {
          const task = TaskId.parse(row.id);
          assertLocked(locked, task, "comment_marked");
          const assignee = AgentId.nullable().parse(row.assignee_agent_id ?? null);
          if (provenance.policy && (await mismatched(w, task, provenance.policy))) continue;
          if (assignee) targets.set(`${assignee}:${task}`, { agent: assignee, task });
          await comment(w, task, { body: e.body, by: { kind: "system" }, effect: { key: `${k}:${i}`, item }, hold: true, provenance });
        }
        break;
      }
      case "close_marked": {
        // Rows locked in one order, as comment_marked takes them; each close is keyed by its task, so a redelivery closes nothing twice.
        const open = await w.tx.query(
          `select t.id from core.tasks t
           where t.workspace_id = $1 and ${OPEN_TASK("t")}
             and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($2::text[]))
             and t.filed_by = $3
             -- A send whose delivery is unknown is the owner's to resolve first (as a stop refuses): that task stays.
             and t.waiting_on->>'kind' is distinct from 'delivery'
           order by t.id for no key update`,
          [w.ws, e.markers, s.module],
        );
        for (const row of open.rows) {
          const task = TaskId.parse(row.id);
          assertLocked(locked, task, "close_marked");
          if (e.unarmed_item !== undefined) {
            // The head lock first: it waits out any input another transaction is enqueueing to this task, so the recheck reads it.
            await lockHead(w.tx, w.ws);
            if ((await w.tx.query(`select 1 from (${unarmedSql("$1", "$2", true)} union all ${unarmedSql("$1", "$2", true, true)}) u where u.item = $3`, [w.ws, task, e.unarmed_item])).rowCount === 0) continue;
          }
          await notice(w, task, { body: e.body, by: { kind: "system" }, effectKey: `${k}:notice:${task}`, item });
          await close(w, task, "cancelled", { kind: "system" }, { key: `${k}:close:${task}`, item });
        }
        break;
      }
      case "close_keyed": {
        // Resolved and locked before the head (prelock); rechecked here, under that lock, since an earlier effect may have closed it.
        for (const task of keyed.get(e.key) ?? []) {
          assertLocked(locked, task, "close_keyed");
          // Still open, and still this module's to end (its own filing, or a label it closes the owner may have removed since).
          if (!(await closableByKey(w, s.module, e.key, ctx.closesLabelled)).includes(task)) continue;
          await notice(w, task, { body: e.body, by: { kind: "system" }, effectKey: `${k}:notice:${task}`, item });
          await close(w, task, e.as, { kind: "system" }, { key: `${k}:close:${task}`, item });
        }
        break;
      }
      case "reply": {
        const via = await ownerVia(ev);
        const chat = via !== undefined && e.task === undefined && e.agent !== undefined ? await w.tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled", [w.ws, e.agent]) : undefined;
        const chatAgent = chat?.rows[0] ? AgentId.parse(chat.rows[0].id) : undefined;
        // The module that owns the connection names the conversation its message came by; the event's own body supplies it
        // when the effect does not.
        const conversation = e.conversation ?? (ev.actor.kind === "connector" ? eventConversation(ev.actor.connection, ev.body) : undefined);
        const task = e.task ?? (chatAgent && e.wait === undefined ? await chatTask(w, chatAgent, ev.actor, conversation) : undefined);
        const row = task ? await w.tx.query("select assignee_agent_id, waiting_on from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task]) : undefined;
        const waitingOn = z.object({ kind: z.string(), wait: z.string(), requester: z.object({ kind: z.string() }).optional() }).nullable().catch(null).parse(row?.rows[0]?.waiting_on ?? null);
        const ownerWaiting = waitingOn?.kind === "reply" && waitingOn.requester?.kind === "owner";
        const badTarget = !via
          ? "its event does not carry the owner's authority"
          : (e.task === undefined) === (e.agent === undefined) || (e.agent !== undefined && e.wait !== undefined)
            ? "a reply names one task, or one agent's chat without a wait"
            : !task || !row?.rowCount || (e.agent !== undefined && row.rows[0]?.assignee_agent_id !== chatAgent)
              ? e.agent !== undefined ? `agent ${e.agent} has no chat it is assigned` : `no task ${e.task}`
              : undefined;
        // An exact press answering a question the task no longer waits on is a stale button, not a failed reply.
        const staleExact = badTarget === undefined && e.exact === true && e.wait !== undefined && (!ownerWaiting || waitingOn?.wait !== e.wait);
        const otherQuestion = ownerWaiting && e.task !== undefined && waitingOn?.wait !== e.wait;
        const why = badTarget ?? (otherQuestion
          ? `task ${task} waits on the owner's answer to another question`
          : staleExact
            ? `that question is no longer open on task ${task}`
            : undefined);
        // One reply per event and ordinal, whoever delivers it: a replay of an event whose reply already landed adds nothing.
        const rk = `sub:${s.id}:${e.position}:${n}:reply`;
        if ((await w.tx.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, rk])).rowCount) break;
        // The module hears how its reply ended (its own emitted event), so it can show it where the owner answered.
        const outcome = (o: { outcome: "applied" } | { outcome: "refused"; why: string }) =>
          toModule(RECEIPT, `${rk}:${o.outcome}`, { position: e.position, task: task ?? null, ...o });
        if (why || !task) {
          const reason = why ?? "no task";
          if (!staleExact) await refused(e, `reply refused: ${reason}`);
          await outcome({ outcome: "refused", why: reason });
          // The owner hears it where they wrote, so their words are never dropped without a word: in their thread when it is one.
          if (via) await replyToOwner(w, via, {
            key: `${rk}:refused`,
            dedupe: rk,
            task,
            text: staleExact
              ? "That question is no longer open, so your reply wasn't applied. Reply to the newest message about it, or write on the Board."
              : "That didn't reach its task. Reply to the newest message about it, or write on the Board.",
            where: conversation,
          });
          break;
        }
        const assignee = AgentId.nullable().parse(row?.rows[0]?.assignee_agent_id ?? null);
        if (assignee) targets.set(`${assignee}:${task}`, { agent: assignee, task });
        if (e.passed !== undefined && ev.actor.kind === "connector") await comment(w, task, { body: e.passed, by: { ...ev.actor, attestedOwner: false }, effect: { key: `${rk}:passed`, item }, hold: true });
        if (e.files) await attachStaged(w, task, { pairs: e.files.map((key) => ({ module: s.module, key })), keys: e.files, key: `${rk}:files`, item, by: ev.actor, conversation });
        await comment(w, task, { body: e.body, by: ev.actor, effect: { key: rk, item }, hold: true });
        landed.set(e.position, task);
        await outcome({ outcome: "applied" });
        break;
      }
      case "say": {
        const via = await ownerVia(ev);
        const yk = `sub:${s.id}:${e.position}:${n}:say`;
        if (!via) {
          await refused(e, `say refused: its event does not carry the owner's authority`);
          break;
        }
        await replyToOwner(w, via, { key: yk, dedupe: yk, task: landed.get(e.position), text: e.text, where: eventConversation(via, ev.body) });
        break;
      }
      case "notify": {
        if (!ownerVoice) {
          await refused(e, `notify refused: only an official or local module tells the owner`);
          break;
        }
        const nk = `sub:${s.id}:${e.position}:${n}:notify`;
        await recordNotice(w.tx, w.ws, { source: s.module, key: nk, actor: { kind: "system" }, notice: { ...e.notice, dedupe_key: e.notice.dedupe_key ?? nk } });
        break;
      }
      case "decide": {
        const via = await ownerVia(ev);
        const dk = `sub:${s.id}:${e.position}:${n}:decide`;
        if (!via || !tap) {
          await refused(e, `decide refused: ${!via ? "its event does not carry the owner's authority" : "no decision path is wired"}`);
          break;
        }
        // One decision per event and ordinal: a replayed tap decides nothing twice.
        if (!(await claimEffect(w, dk, item, "decide")).fresh) break;
        const said = await tap(w.tx, w.ws, via, { answer: e.answer, decision: e.decision, digest: e.digest, shown: e.shown, all: e.all, before: e.before, quoted: e.quoted });
        await recordEffect(w, dk, "done");
        await replyToOwner(w, via, { key: `${dk}:said`, dedupe: dk, text: said.slice(0, 3_900) });
        break;
      }
      case "answer": {
        const via = await ownerVia(ev);
        const ak = `sub:${s.id}:${e.position}:${n}:answer`;
        if (!via || !answer) {
          await refused(e, `answer refused: ${!via ? "its event does not carry the owner's authority" : "no question path is wired"}`);
          break;
        }
        if (!(await claimEffect(w, ak, item, "answer")).fresh) break;
        const why = await answer(w.tx, w.ws, via, e);
        await recordEffect(w, ak, "done");
        if (why) await replyToOwner(w, via, { key: `${ak}:said`, dedupe: ak, text: why });
        break;
      }
      case "stop": {
        const via = await ownerVia(ev);
        // One stop per event and ordinal: a replay of an event whose stop already ran stops nothing newer.
        const sk = `sub:${s.id}:${e.position}:${n}:stop`;
        if (!(await claimEffect(w, sk, item, "stop")).fresh) break;
        const chat = via ? await w.tx.query("select id, chat_task from core.agents where workspace_id = $1 and key = $2 and enabled", [w.ws, e.agent]) : undefined;
        const agent = AgentId.nullable().catch(null).parse(chat?.rows[0]?.id ?? null);
        // In a thread, the run to stop is that thread's chat's, not the DM's: a thread with no chat of its own has no run to stop.
        const where = ev.actor.kind === "connector" ? eventConversation(ev.actor.connection, ev.body) : undefined;
        const inThread = where?.thread !== undefined;
        // A `/stop` written in a thread without a mention carries no entry, so its key lacks the `|slack:bot` a bot mention's
        // chat was opened with. Match the thread's chat by its conversation's base (the key without the entry), so the stop
        // reaches the chat the mention made; the base is an exact key or one with an entry after it, never another thread's.
        const base = where === undefined || where.thread === undefined ? undefined : where.key.split("|").slice(0, 4).join("|");
        const saidChat = agent && where
          ? (await w.tx.query(
              `select id, conversation from core.tasks where workspace_id = $1 and chat_agent = $2
                 and (conversation = $3 or ($4::text is not null and starts_with(conversation, $4 || '|')))
               order by conversation = $3 desc limit 1 for no key update`,
              [w.ws, agent, where.key, base ?? null],
            )).rows[0]
          : undefined;
        // The agent's own DM chat is the fallback only for a message on the main timeline, never for a thread: a thread with no chat
        // of its own has nothing running to stop, so it must not fall back to the DM's and stop that unrelated run.
        const target = inThread ? saidChat?.id : (saidChat?.id ?? chat?.rows[0]?.chat_task);
        const task = TaskId.nullable().catch(null).parse(target ?? null);
        const emptyThread = inThread && !target;
        // The answer goes back through the chat's own conversation, so a thread chat opened by a bot mention is answered as that
        // entry; a thread with no chat of its own answers with the words' own conversation.
        const saidEntry = typeof saidChat?.conversation === "string" ? saidChat.conversation.split("|")[4] : undefined;
        // Still that agent's chat (a chat task reassigned on the Board is not), read under the task's lock.
        const mine = agent && task ? (await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 for no key update", [w.ws, task, agent])).rowCount === 1 : false;
        // An earlier message in this batch whose run start was deferred starts first, so the stop sees it, as it would
        // have in separate batches.
        const deferred = agent && task ? targets.get(`${agent}:${task}`) : undefined;
        if (mine && deferred) {
          await applyPending(w, deferred, { kind: "due", now: w.now() });
          targets.delete(`${agent}:${task}`);
        }
        const done = mine && task ? await stop(w, task, ev.actor) : undefined;
        const why = !via ? "its event does not carry the owner's authority" : emptyThread ? undefined : !mine ? `agent ${e.agent} has no chat it is assigned` : typeof done === "object" ? done.why : undefined;
        const outcome = why ? "refused" : done ? "stopped" : "idle";
        if (why) await refused(e, `stop refused: ${why}`);
        await recordEffect(w, sk, outcome);
        // The owner hears how it went where they asked, as a reply on that channel, in the thread they asked in.
        if (via) {
          const said = outcome === "stopped" ? "Stopped." : outcome === "idle" ? "Nothing was running to stop." : `Couldn't stop it: ${why ?? "refused"}.`;
          await replyToOwner(w, via, { key: `${sk}:said`, dedupe: sk, task: task ?? undefined, text: said, where: where && { channel: where.channel, thread: where.thread, entry: saidEntry } });
        }
        await toModule(STOP_RECEIPT, `${sk}:${outcome}`, { position: e.position, task, outcome, ...(why ? { why } : {}) });
        break;
      }
      case "emit":
        await toModule(e.event, k, e.body ?? null);
        break;
      case "call": {
        // A retryable result for a named call stays with the module that hears `call.outcome`; any other failure leaves its
        // refused disposition for operators.
        const tracked = RETRYABLE_CALLS.has(`${s.module}:${e.connection}.${e.tool}`);
        const retryable = (result?.kind === "refused" && result.code === "plan_unavailable")
          || (e.ref !== undefined && tracked && (result?.kind === "unknown" || (result?.kind === "refused" && result.code === "spend_limit")));
        if (result && result.kind !== "ok" && !retryable) await refused(e, `${e.connection} ${e.tool} ${result.kind === "refused" ? `refused (${result.code}): ${result.why}` : result.kind === "failed" ? `failed: ${result.error}` : "delivery unknown"}`);
        // The module hears how a call it named (`ref`) ended: its own emitted event, once per effect.
        if (result && e.ref !== undefined) {
          const outcome = result.kind === "ok" ? "delivered" : result.kind;
          const code = result.kind === "refused" ? result.code : undefined;
          const why = result.kind === "refused" ? result.why : result.kind === "failed" ? result.error : undefined;
          const digest = tracked && e.args !== undefined ? argsDigest(e.args) : undefined;
          if (result.kind === "ok" && tracked && digest) {
            await w.tx.query(
              "update core.upgrade_problems set told = true, filed = true where workspace_id = $1 and fingerprint = $2 and filing_digest = $3 and position < $4::bigint",
              [w.ws, e.ref, digest, e.position],
            );
          }
          await toModule(CALL_RECEIPT, `${k}:call.outcome`, { position: e.position, ref: e.ref, connection: e.connection, tool: e.tool, outcome, ...(code ? { code } : {}), ...(why ? { why: why.slice(0, 500) } : {}), ...(digest ? { args_digest: digest } : {}) });
        }
        break;
      }
      default: {
        const never: never = e;
        return never;
      }
    }
  }
}


type StagedPair = { module: string; key: string };
type StagedFile = StagedPair & { name: string; mime: string; bytes: Buffer };

// The staging modules and staged file keys the verified source events name: the only module/key pairs `create_task` and
// `comment` may attach. Derived by the kernel from the source connections and the events' `data.files`, never from the effect.
async function stagedFilesOf(w: W, ev: Delivered, of: string[] | undefined, ctx: ApplyCtx): Promise<StagedPair[]> {
  if (of?.length) {
    const v = await ctx.verifyOf(w.tx, w.ws, of);
    return v.files.flatMap((f) => {
      const module = ctx.ownerOf?.(f.connection);
      return module ? [{ module, key: f.key }] : [];
    });
  }
  const owner = ev.connection ? ctx.ownerOf?.(ev.connection) : undefined;
  return owner ? eventFileKeys(ev.body).map((key) => ({ module: owner, key })) : [];
}

// One visible line per file that did not reach the task: the ones the source omitted, and staged keys no longer held.
function attachmentNote(omitted: readonly { name: string; why: string }[], missing: readonly string[]): string {
  const lines = [
    ...omitted.map((f) => `- ${f.name}: ${f.why}`),
    ...missing.map((key) => `- ${key}: the file was no longer available when the task was filed`),
  ];
  return lines.length ? `Attachments not included on this task:\n${lines.join("\n")}` : "";
}

// A create_task's files: attached once per effect, with the limitation comment (or the arrival notice on an existing task).
async function attachTaskFiles(
  w: W,
  task: TaskId,
  o: {
    ev: Delivered;
    effect: { files?: string[] | undefined; omitted?: readonly { name: string; why: string }[] | undefined; of?: string[] | undefined };
    ctx: ApplyCtx;
    key: string;
    item: string;
    created: boolean;
    targets: Map<string, { agent: AgentId; task: TaskId }>;
  },
): Promise<void> {
  const omitted = o.effect.omitted ?? [];
  if (!o.effect.files?.length && !omitted.length) return;
  const pairs = await stagedFilesOf(w, o.ev, o.effect.of, o.ctx);
  const attached = o.effect.files?.length ? await attachStaged(w, task, { pairs, keys: o.effect.files, key: `${o.key}:files`, item: o.item, by: o.ev.actor }) : { missing: [], attached: [] };
  const note = attachmentNote(omitted, attached.missing);
  if (!o.created && (attached.attached.length || omitted.length || attached.missing.length)) {
    // A new filing onto an existing task wakes its assignee and names what arrived (or why it did not).
    const arrived = attached.attached.length ? `Files attached: ${attached.attached.join(", ")}` : "";
    await comment(w, task, {
      body: [arrived, omitted.length || attached.missing.length ? note : ""].filter(Boolean).join("\n\n"),
      by: { kind: "system" },
      effect: { key: `${o.key}:files:note`, item: o.item },
    });
  } else if (o.created && (omitted.length || attached.missing.length)) {
    await comment(w, task, {
      body: note,
      by: { kind: "system" },
      effect: { key: `${o.key}:files:note`, item: o.item },
      hold: true,
    });
  }
  // The held first input (and the limitation comment, when there is one) runs together once the batch is in. The task
  // may have been routed to another member of a team address, so wake its actual assignee.
  if (o.created) {
    const assignee = AgentId.nullable().parse((await w.tx.query("select assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0]?.assignee_agent_id);
    if (assignee) o.targets.set(`${assignee}:${task}`, { agent: assignee, task });
  }
}

// The files a module's source staged under these keys, attached to the task once per effect and then let go. A key no
// longer staged (pruned after a day) attaches nothing; the caller records the missing keys. A check input (`checks.input`)
// is never one. `pairs` are the kernel's own owner/module and key for each verified event file, never an effect's choice.
async function attachStaged(w: W, task: TaskId, o: { pairs: readonly StagedPair[]; keys: string[]; key: string; item: string; by: Actor; conversation?: Conversation | undefined }): Promise<{ missing: string[]; attached: string[] }> {
  const requested = [...new Set(o.keys)];
  const allowed = new Map<string, StagedPair>();
  for (const pair of o.pairs) if (requested.includes(pair.key)) allowed.set(`${pair.module}\0${pair.key}`, pair);
  const wantedPairs = [...allowed.values()];
  let rows: Record<string, unknown>[] = [];
  if (wantedPairs.length) {
    const r = await w.tx.query(
      `select module, key, name, mime, bytes from core.staged_files
       where workspace_id = $1 and not starts_with(key, $4)
         and (module, key) in (select * from unnest($2::text[], $3::text[]))`,
      [w.ws, wantedPairs.map((p) => p.module), wantedPairs.map((p) => p.key), CHECK_INPUT_PREFIX],
    );
    rows = r.rows;
  }
  const parsed = z.array(z.object({ module: z.string(), key: z.string(), name: z.string(), mime: z.string(), bytes: z.instanceof(Buffer) })).parse(rows);
  const byPair = new Map(parsed.map((f) => [`${f.module}\0${f.key}`, f]));
  const files: StagedFile[] = [];
  const used: StagedPair[] = [];
  for (const key of requested) {
    if (key.startsWith(CHECK_INPUT_PREFIX)) continue;
    for (const pair of wantedPairs) {
      if (pair.key !== key) continue;
      const f = byPair.get(`${pair.module}\0${key}`);
      if (!f) continue;
      files.push(f);
      used.push({ module: f.module, key: f.key });
      break;
    }
  }
  const found = new Set(files.map((f) => f.key));
  const missing = (fresh: boolean) => (fresh ? requested.filter((key) => !key.startsWith(CHECK_INPUT_PREFIX) && !found.has(key)) : []);
  const fresh = (await w.tx.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, o.key])).rowCount === 0;
  // A file no longer held (its message waited over a day): the owner hears so where they sent it, once.
  if (fresh && missing(true).length && o.by.kind === "connector") {
    await replyToOwner(w, o.by.connection, { key: `${o.key}:missing`, dedupe: `${o.key}:missing`, task, text: "A file you sent expired before it reached its task. Please send it again.", where: o.conversation });
  }
  await attachOnce(w, task, files, o);
  if (used.length) {
    await w.tx.query(
      "delete from core.staged_files where workspace_id = $1 and (module, key) in (select * from unnest($2::text[], $3::text[])) and not starts_with(key, $4)",
      [w.ws, used.map((p) => p.module), used.map((p) => p.key), CHECK_INPUT_PREFIX],
    );
  }
  return { missing: missing(fresh), attached: files.map((f) => f.name) };
}

