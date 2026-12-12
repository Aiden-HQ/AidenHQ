// What a module subscriber returns (the `Effect` union) and how the kernel applies it, in the transaction that moves the
// subscription's checkpoint.
import { z } from "zod";
import { AgentNotice, append, lockHead, recordNotice } from "../../events/index.ts";
import { Actor, AgentId, Authority, CHECK_INPUT_PREFIX, TaskId, UserId, WorkspaceId, type Refusal, OPEN_TASK } from "../../kinds/index.ts";
import { lockNumbering, type Tx } from "../../store/index.ts";
import type { ToolResult } from "../../writes/index.ts";
import { applyPending, attachFiling, attachFilingToTask, attachOnce, authorityFor, chatTask, close, comment, createTask, enqueue, eventConversation, notice, stop, type Conversation, type W } from "../tasks.ts";
import { claimEffect, recordEffect } from "../../engine/index.ts";
import { unarmedSql } from "../unarmed-sql.ts";
import { lowest } from "../../policy/index.ts";
import { agentByKey, ROUTINE_COLS, RoutineRow, routineInput, routineTask, subscriptionDisposition } from "./routines.ts";
import { ownerId } from "../../identity/index.ts";

// An event as a subscriber receives it: owner fields from a connection that does not attest are stripped, and a held or
// pending event (a summoned conversation's) is flagged for module subscribers, which still see it.
// A module selector naming connection `core` reads the kernel's own events (`task.done`, `task.cancelled`, …).
export type Delivered = { position: string; source: string; sourceId: string; connection?: string; kind: string; actor: Actor; body: unknown; at: string; taskId?: string; route?: "held" | "pending"; released?: true };


// What an owner channel's button press says (the notify module decides it): one decision on its digest and the text it sat under, or every waiting one.
type ChannelTap = { answer: "approve" | "reject"; decision?: string | undefined; digest?: string | undefined; shown?: string | undefined; all?: boolean | undefined; before?: number | undefined; quoted?: { at: string; id: string } | undefined };
// Decides a channel button press as the owner, like a phone's tap; the words come back for the owner.
export type Tap = (tx: Tx, ws: WorkspaceId, connection: string, t: ChannelTap) => Promise<string>;

// What a module subscriber may return: a closed union, every member bound to the position of the event that caused it,
// whose sender and authority the kernel takes from the log, never from the module.
const position = z.string().regex(/^\d+$/);
const OfPositions = z.array(position).min(1).max(100);
const FilingKey = z.string().min(3).max(500);
export const Effect = z.discriminatedUnion("kind", [
  // Without `task`, the standing task of the agent's event routine `routine` (`<module>.<routine>`), or of its one event
  // subscription when it names none.
  // `of`: the source events this work is for (earlier deliveries to this module): it carries the lowest of their verified
  // authorities, read from the log, instead of the triggering event's (a dispatcher's tick or `.due` is the system's).
  z.strictObject({ kind: z.literal("enqueue"), position, agent: z.string().min(1), task: TaskId.optional(), routine: z.string().min(1).optional(), body: z.unknown(), of: OfPositions.optional() }),
  // `prefer: "fleet_ops"`: the agent of the module providing fleet_ops (the settler) while one is on, else `agent`.
  // `owner: true` in place of `agent`: the workspace owner's task. `key`: the module's filing (C4): a task already carrying it
  // as a filing comes back (open, or in any status with `dedupe_closed`) and nothing new is made; `evidence` rides on it.
  // `attach` (with `key`): the filing goes onto the open task carrying the filing `attach` instead, as evidence (`role`
  // 'owner' only for a module that closes that task's label). `labels`, `priority`: set with the task.
  z.strictObject({ kind: z.literal("create_task"), position, agent: z.string().min(1).optional(), owner: z.literal(true).optional(), prefer: z.literal("fleet_ops").optional(), title: z.string().min(1).max(500), body: z.string().max(100_000).optional(), markers: z.array(z.string().min(1).max(500)).max(20).optional(), key: FilingKey.optional(), dedupe_closed: z.literal(true).optional(), evidence: z.record(z.string(), z.unknown()).optional(), attach: z.union([FilingKey, z.strictObject({ task: TaskId })]).optional(), role: z.enum(["owner", "evidence"]).optional(), labels: z.array(z.string().trim().min(1).max(60)).max(20).optional(), priority: z.enum(["none", "low", "medium", "high", "urgent"]).optional(), of: OfPositions.optional() })
    .refine((e) => (e.agent === undefined) !== (e.owner === undefined), "a task names one assignee: `agent` or `owner: true`")
    .refine((e) => (e.attach === undefined && e.role === undefined) || e.key !== undefined, "`attach` and `role` go with a `key`"),
  // `open_only`: the note lands only while the task is open (checked under its lock); a closed task refuses it and the module
  // hears so as its own `comment.outcome` event (`{ position, task, outcome: "refused", why }`).
  // `wake`: a trusted module's own wait ended on this task, so a one-run task its run auto-closed reopens for the news it waited on.
  // A third-party module cannot reopen a closed task: its wait has no kernel-held record to check against, so its flag is ignored.
  z.strictObject({ kind: z.literal("comment"), position, task: TaskId, body: z.string().min(1).max(100_000), open_only: z.literal(true).optional(), wake: z.literal(true).optional() }),
  // The same words, once, on each open task (open or waiting on the owner) carrying any of `markers`, the module's own key for the work: none is no error.
  z.strictObject({ kind: z.literal("comment_marked"), position, markers: z.array(z.string().min(1).max(500)).min(1).max(20), body: z.string().min(1).max(100_000) }),
  // Ends each open task carrying any of `markers` that this module's own subscriber filed (create_task): cancelled, its run
  // superseded and its computer stopped, with `body` as a notice that wakes no one. Any other task with the marker is left be,
  // and so is one waiting on a delivery whose outcome is unknown. `unarmed_item` (the `item` of the `task.unarmed` event being
  // answered): each task closes only while that item is still its newest work item and still unarmed (finished idle, or parked), checked under the task's
  // lock; otherwise it stays open (no event, no error: input arrived since, and its run's start reaches the module).
  z.strictObject({ kind: z.literal("close_marked"), position, markers: z.array(z.string().min(1).max(500)).min(1).max(20), body: z.string().min(1).max(100_000), unarmed_item: z.string().min(1).max(500).optional() }),
  // Ends the open task carrying the filing `key`, when this module filed it (role 'owner') or its manifest's `closes_labelled`
  // names one of the task's labels; `body` is a notice that wakes no one. A delivery wait still unknown keeps it, as above.
  z.strictObject({ kind: z.literal("close_keyed"), position, key: FilingKey, as: z.enum(["done", "cancelled"]).default("cancelled"), body: z.string().min(1).max(100_000) }),
  // The owner's own reply from a source (a Slack tap), authored as the event's attested owner: refused unless that event
  // carries owner authority. With `wait`, it answers only that wait while the task still waits on it; without, it never
  // answers a question the task is waiting on the owner for. `exact` (a button's press): it answers that wait only while the task waits on it, and a question since answered refuses it. Its outcome comes back to the module alone, as its own `reply.outcome`
  // event (`{ position, task, outcome: "applied" | "refused", why? }`). With `agent` (a key) in place of `task`, it is the
  // owner's chat message to that agent, on its chat task, as the Board's chat posts it. `passed` is someone else's text
  // the owner passed on (a forward): it lands first, as its own comment from the connection, not the owner, so it is fenced.
  // `files`: keys of files this module's source staged for this message (`files.stage`), attached to the task with it.
  // `conversation`: where the message came from (the router's key, channel, thread root and link), which the chat it lands on
  // and the answer's notice both take; absent, the effect adds no conversation of its own.
  z.strictObject({ kind: z.literal("reply"), position, task: TaskId.optional(), agent: z.string().min(1).optional(), wait: z.string().min(1).optional(), exact: z.literal(true).optional(), body: z.string().min(1).max(100_000), passed: z.string().min(1).max(100_000).optional(), files: z.array(z.string().min(1).max(200)).min(1).max(10).optional(), conversation: z.object({ key: z.string().min(1).max(500), channel: z.string().min(1).max(200).optional(), thread: z.string().min(1).max(200).optional(), url: z.string().min(1).max(1_000).optional() }).optional() }),
  // A line to the owner where they wrote (the event's own connection, as a reply notice): a voice note's transcript, or
  // why a file didn't come through. Only for an attested owner's event, once per event and ordinal.
  z.strictObject({ kind: z.literal("say"), position, text: z.string().min(1).max(4_000) }),
  // The owner's own button on a decision the channel showed (Telegram's Approve and Reject): decided as the owner through the
  // same tap path a phone's is, bound to the decision's digest (its first 16 or more characters) and to the notification
  // text the button sat under (`shown`). `all`: every decision this channel delivered no later than `before` that still waits and showed its whole request, each on its own
  // digest. `quoted`: the owner quoted the notification itself (WhatsApp's group), which stands for the text the button would name. Refused unless the event carries owner authority; how it went is told to the owner on that channel.
  z.strictObject({ kind: z.literal("decide"), position, answer: z.enum(["approve", "reject"]), decision: z.uuid().optional(), digest: z.string().min(16).max(64).optional(), shown: z.string().max(8_000).optional(), all: z.literal(true).optional(), before: z.number().int().positive().optional(), quoted: z.strictObject({ at: z.string().regex(/^(\/[A-Za-z0-9_]{1,64}){1,6}$/), id: z.string().min(1).max(200) }).optional() }),
  // The owner's own `/stop` from a source: stops the live run on that agent's chat task (never another task), under the same
  // owner attestation as `reply`. Its outcome comes back to the module alone, as its own `stop.outcome` event
  // (`{ position, task, outcome: "stopped" | "idle" | "refused", why? }`).
  z.strictObject({ kind: z.literal("stop"), position, agent: z.string().min(1) }),
  z.strictObject({ kind: z.literal("emit"), position, event: z.string().min(1).max(200), body: z.unknown() }),
  // A line to the owner from the module itself (monitoring's critical alert), once per event and ordinal: legacy modules'
  // notify_owner. A module with no agent of its own has no `calls.as` to send `core.notify` as.
  z.strictObject({ kind: z.literal("notify"), position, notice: AgentNotice }),
  // With `ref`, how the call ended comes back to the module alone, as its own `call.outcome` event (`{ position, ref, connection,
  // tool, outcome: "delivered" | "failed" | "refused" | "unknown", why? }`), so the module records the outcome of that call.
  z.strictObject({ kind: z.literal("call"), position, connection: z.string().min(1), tool: z.string().min(1), args: z.unknown(), ref: z.string().min(1).max(200).optional(), of: OfPositions.optional() }),
]);
export type Effect = z.infer<typeof Effect>;


// A module's reply, stop and call receipts reach only that module's own subscriptions.
export const RECEIPT = "reply.outcome";
export const STOP_RECEIPT = "stop.outcome";
export const CALL_RECEIPT = "call.outcome";
export const COMMENT_RECEIPT = "comment.outcome";

export type Keyed = { effect: Effect; n: number; result?: ToolResult };
export type KeyOf = (position: string, n: number) => string;
export const refusedResult = (r: Refusal): ToolResult => ({ kind: "refused", code: r.code, why: r.why });


export type ApplyCtx = {
  keyOf: KeyOf;
  owns: (connection: string) => boolean;
  tap?: Tap;
  trusted: boolean;
  closesLabelled: readonly string[];
  verifyOf: (tx: Tx, ws: WorkspaceId, positions: string[]) => Promise<{ actors: Actor[]; missing: string[] }>;
};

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
async function prelock(w: W, s: { module: string }, effects: Keyed[], ctx: ApplyCtx): Promise<{ locked: Prelocked; keyed: Map<string, TaskId[]> }> {
  const ids = new Set<string>();
  const keyed = new Map<string, TaskId[]>();
  for (const { effect: e } of effects) {
    if (e.kind === "comment" || (e.kind === "enqueue" && e.task)) ids.add(e.task ?? "");
    if (e.kind === "create_task" && e.attach) for (const id of typeof e.attach === "string" ? await filingTasks(w, e.attach, false) : [e.attach.task]) ids.add(id);
    if (e.kind === "close_keyed") {
      const hit = await closableByKey(w, s.module, e.key, ctx.closesLabelled);
      keyed.set(e.key, hit);
      for (const id of hit) ids.add(id);
    }
    if (e.kind === "comment_marked" || e.kind === "close_marked") for (const id of await markedOpen(w, e.markers)) ids.add(id);
  }
  ids.delete("");
  await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = any($2::uuid[]) order by id for no key update", [w.ws, [...ids].sort()]);
  // An adoption takes the numbering lock inside the batch: take it now, before any effect appends (a task, then the numbering, then the head).
  // A guarded close reads whether a child exists, which only the numbering lock orders against a child's creation.
  if (effects.some(({ effect: e }) => (e.kind === "create_task" && e.attach !== undefined) || (e.kind === "close_marked" && e.unarmed_item !== undefined))) await lockNumbering(w.tx, w.ws);
  const locked = Prelocked.taken(new Set(ids));
  return { locked, keyed };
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
  const { locked, keyed } = await prelock(w, s, effects, ctx);
  // Enqueues and comments hold their spawn: each target decides it once, after the whole batch is owed, so one batch is one attempt.
  const targets = new Map<string, { agent: AgentId; task: TaskId }>();
  // A `say` goes after the rest: a reply locks its task before anything appends to the log (the order a finishing run
  // takes), and the line can then name the task its event's reply landed on.
  const ordered = [...effects.filter((k) => k.effect.kind !== "say"), ...effects.filter((k) => k.effect.kind === "say")];
  await applyEach(w, s, ordered, events, ctx, targets, locked, keyed);
  for (const t of targets.values()) await applyPending(w, t, { kind: "due", now: w.now() });
}

async function applyEach(w: W, s: { id: string; module: string; handler: string }, effects: Keyed[], events: Delivered[], ctx: ApplyCtx, targets: Map<string, { agent: AgentId; task: TaskId }>, locked: Prelocked, keyed: Map<string, TaskId[]>) {
  const { keyOf, owns, tap, trusted } = ctx;
  // The task each event's reply landed on, so a reply to that event's line (the voice echo) threads back to it.
  const landed = new Map<string, TaskId>();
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
        const standing = agent && !e.task
          ? await w.tx.query(`select ${ROUTINE_COLS} from core.subscriptions s
               where s.workspace_id = $1 and s.agent_id = $2 and s.owner_kind = 'agent' and (s.task_id is not null or s.routine is not null) and ($3::text is null or s.routine = $3) for update of s`, [w.ws, agent, e.routine ?? null])
          : undefined;
        const sub = standing?.rowCount === 1 ? RoutineRow.parse(standing.rows[0]) : undefined;
        if (sub?.held) {
          await refused(e, `routine ${sub.routine} may not run now (paused, its agent off, or a connection it needs disconnected)`);
          break;
        }
        const target = e.task ?? (sub ? (sub.routine ? await routineTask(w, sub) : (sub.task_id ?? undefined)) : undefined);
        const task = target ? await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3", [w.ws, target, agent]) : undefined;
        if (!agent || !target || !task?.rowCount) {
          await refused(e, `no ${e.task ? `task ${e.task}` : e.routine ? `routine ${e.routine} task` : "one standing task"} assigned to ${e.agent}`);
          break;
        }
        targets.set(`${agent}:${target}`, { agent, task: target });
        await enqueue(w, { agent, task: target, key: k, hold: true, merge: true, ...(sub?.due_at ? { due: sub.due_at } : {}), input: { sender: ev.actor, authority: await effectAuthority(w, s, ev, e.of, ctx), body: routineInput(sub?.due_at ?? null, { kind: "subscriber", module: s.module, position: e.position, body: e.body }) } });
        break;
      }
      case "create_task": {
        const authority = await effectAuthority(w, s, ev, e.of, ctx);
        const file = e.key ? { key: e.key, filer: s.module, ...(e.dedupe_closed ? { closed: true } : {}), ...(e.evidence ? { evidence: e.evidence } : {}) } : undefined;
        if (file && typeof e.attach === "object") {
          // An adoption: an owner filing on one open task that has none of this module's, allowed only for a label the module closes.
          assertLocked(locked, e.attach.task, "create_task attach");
          const r = e.role !== "owner" ? { why: "an adoption is an owner filing: pass role: owner" } : await attachFilingToTask(w, e.attach.task, file, { kind: "system" }, ctx.closesLabelled);
          if (typeof r === "object") await refused(e, r.why);
          break;
        }
        if (file && typeof e.attach === "string") {
          // A second filing on another producer's open task: evidence, or owner only for a module that closes its label.
          const onto = await filingTasks(w, e.attach, false);
          for (const t of onto) assertLocked(locked, t, "create_task attach");
          const role = e.role === "owner" && ctx.closesLabelled.length && onto.length && (await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and labels && $3::text[]", [w.ws, onto[0], [...ctx.closesLabelled]])).rowCount ? "owner" : "evidence";
          const r = await attachFiling(w, e.attach, { ...file, role }, { kind: "system" });
          if (typeof r === "object") await refused(e, r.why);
          break;
        }
        const owner = e.owner ? await ownerId(w.tx, w.ws) : undefined;
        const settler = e.prefer === "fleet_ops" ? (await w.tx.query("select id from core.agents where workspace_id = $1 and settler and enabled", [w.ws])).rows[0] : undefined;
        const agent = e.owner ? undefined : settler ? AgentId.parse(settler.id) : await agentByKey(w, e.agent ?? "");
        if (e.owner ? !owner : !agent) {
          await refused(e, `${e.owner ? "this install has no owner" : `no agent ${e.agent}`}`);
          break;
        }
        await createTask(w, {
          route: agent !== undefined,
          title: e.title,
          ...(e.body === undefined ? {} : { body: e.body }),
          assignee: agent ? { agent } : { user: UserId.parse(owner) },
          ...(e.markers ? { markers: e.markers } : {}),
          ...(file ? { file } : {}),
          filedBy: s.module,
          ...(e.labels ? { labels: e.labels } : {}),
          ...(e.priority ? { priority: e.priority } : {}),
          by: { kind: "system" },
          authority,
          effect: { key: k, item },
          input: { key: k, body: { kind: "subscriber", module: s.module, position: e.position } },
          // A key some task already carries comes back as that task, which this batch did not lock: only an insert is its own.
          inserted: (t) => locked.made(t),
        });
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
        await comment(w, e.task, { body: e.body, by: { kind: "system" }, effect: { key: k, item }, hold: true, ...(e.wake && trusted ? { wake: true } : {}) });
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
        for (const [i, row] of open.rows.entries()) {
          const task = TaskId.parse(row.id);
          assertLocked(locked, task, "comment_marked");
          const assignee = AgentId.nullable().parse(row.assignee_agent_id ?? null);
          if (assignee) targets.set(`${assignee}:${task}`, { agent: assignee, task });
          await comment(w, task, { body: e.body, by: { kind: "system" }, effect: { key: `${k}:${i}`, item }, hold: true });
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
        const why = !via
          ? "its event does not carry the owner's authority"
          : (e.task === undefined) === (e.agent === undefined) || (e.agent !== undefined && e.wait !== undefined)
            ? "a reply names one task, or one agent's chat without a wait"
            : !task || !row?.rowCount || (e.agent !== undefined && row.rows[0]?.assignee_agent_id !== chatAgent)
              ? e.agent !== undefined ? `agent ${e.agent} has no chat it is assigned` : `no task ${e.task}`
              : e.task !== undefined && waitingOn?.wait !== e.wait && waitingOn?.kind === "reply" && waitingOn.requester?.kind === "owner"
                ? `task ${task} waits on the owner's answer to another question`
                : e.exact === true && e.wait !== undefined && waitingOn?.wait !== e.wait
                  ? `that question is no longer open on task ${task}`
                  : undefined;
        // One reply per event and ordinal, whoever delivers it: a replay of an event whose reply already landed adds nothing.
        const rk = `sub:${s.id}:${e.position}:${n}:reply`;
        if ((await w.tx.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, rk])).rowCount) break;
        // The module hears how its reply ended (its own emitted event), so it can show it where the owner answered.
        const outcome = (o: { outcome: "applied" } | { outcome: "refused"; why: string }) =>
          toModule(RECEIPT, `${rk}:${o.outcome}`, { position: e.position, task: task ?? null, ...o });
        if (why || !task) {
          const reason = why ?? "no task";
          await refused(e, `reply refused: ${reason}`);
          await outcome({ outcome: "refused", why: reason });
          // The owner hears it where they wrote, so their words are never dropped without a word: in their thread when it is one.
          if (via) await replyToOwner(w, via, { key: `${rk}:refused`, dedupe: rk, task, text: "That didn't reach its task. Reply to the newest message about it, or write on the Board.", where: conversation });
          break;
        }
        const assignee = AgentId.nullable().parse(row?.rows[0]?.assignee_agent_id ?? null);
        if (assignee) targets.set(`${assignee}:${task}`, { agent: assignee, task });
        if (e.passed !== undefined && ev.actor.kind === "connector") await comment(w, task, { body: e.passed, by: { ...ev.actor, attestedOwner: false }, effect: { key: `${rk}:passed`, item }, hold: true });
        if (e.files) await attachStaged(w, task, s.module, e.files, { key: `${rk}:files`, item, by: ev.actor, conversation });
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
        if (!trusted) {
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
      case "call":
        if (result && result.kind !== "ok") await refused(e, `${e.connection} ${e.tool} ${result.kind === "refused" ? `refused (${result.code}): ${result.why}` : result.kind === "failed" ? `failed: ${result.error}` : "delivery unknown"}`);
        // The module hears how a call it named (`ref`) ended: its own emitted event, once per effect.
        if (result && e.ref !== undefined) {
          const outcome = result.kind === "ok" ? "delivered" : result.kind;
          const why = result.kind === "refused" ? result.why : result.kind === "failed" ? result.error : undefined;
          await toModule(CALL_RECEIPT, `${k}:call.outcome`, { position: e.position, ref: e.ref, connection: e.connection, tool: e.tool, outcome, ...(why ? { why: why.slice(0, 500) } : {}) });
        }
        break;
      default: {
        const never: never = e;
        return never;
      }
    }
  }
}


// The files a module's source staged under these keys, attached to the task once per effect and then let go. A key no
// longer staged (pruned after a day) attaches nothing, and the owner is told. A check input (`checks.input`) is never one.
async function attachStaged(w: W, task: TaskId, module: string, keys: string[], o: { key: string; item: string; by: Actor; conversation?: Conversation | undefined }): Promise<void> {
  const { rows } = await w.tx.query("select key, name, mime, bytes from core.staged_files where workspace_id = $1 and module = $2 and key = any($3) and not starts_with(key, $4) order by array_position($3, key)", [w.ws, module, keys, CHECK_INPUT_PREFIX]);
  const files = z.array(z.object({ key: z.string(), name: z.string(), mime: z.string(), bytes: z.instanceof(Buffer) })).parse(rows);
  const fresh = (await w.tx.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, o.key])).rowCount === 0;
  // A file no longer held (its message waited over a day): the owner hears so where they sent it, once.
  if (fresh && files.length < keys.length && o.by.kind === "connector") {
    await replyToOwner(w, o.by.connection, { key: `${o.key}:missing`, dedupe: `${o.key}:missing`, task, text: "A file you sent expired before it reached its task. Please send it again.", where: o.conversation });
  }
  await attachOnce(w, task, files, o);
  await w.tx.query("delete from core.staged_files where workspace_id = $1 and module = $2 and key = any($3) and not starts_with(key, $4)", [w.ws, module, keys, CHECK_INPUT_PREFIX]);
}

