import { createHash, randomUUID } from "node:crypto";
import { NEVER, nextSlot } from "../schedule/index.ts";
import { z } from "zod";
import type { Engine } from "../engine/index.ts";
import { conversationKey } from "../conversation/index.ts";
import { append, lockHead, NOTICE_EVENT, recordNotice } from "../events/index.ts";
import { Actor as ActorSchema, AgentId, Authority, refuse, TaskId, UserId, WorkspaceId, WriteId, type Actor, type AttemptRef, type Input, type Refusal } from "../kinds/index.ts";
import { authorityOf, isOwnerPrincipal, scopeOf } from "../policy/index.ts";
import { maskSecrets, taskTitle } from "../text/index.ts";
import type { Tx } from "../store/index.ts";
import type { TaskWaits } from "../writes/index.ts";
import { routeTo } from "./teams.ts";
import { pendingStep, taskStep, type Assignee, type Filer, type PendingEvent, type PendingState, type Requester, type TaskEffect, type TaskEvent, type TaskState, type WaitOn } from "./decide.ts";
import { requesterOf } from "./requester.ts";
import { issueRefs, type OnlyIf } from "@aidenhq/core-sdk";

export const ATTEMPT_CONTRACT = 1;
export type WorkDeps = {
  engine: Engine;
  now(): Date;
  attests(connection: string): boolean;
  // A6/P4's reply after the engine's last retry (the loop answers a chat task); absent or undefined, nothing is posted.
  failedReply?(tx: Tx, ref: AttemptRef): Promise<string | undefined>;
  // A task's page on the Board (its number), for a notice that points there; absent, notices say "on the Board".
  taskLink?(number: number): string;
  // A scheduled slot's pre-check (`only_if: { tool, nonempty }`), made as the routine's agent: whether the routine has anything to do.
  // False only when the tool answered, and every key it names is empty; any failure files the run. Absent, every slot files.
  due?(agent: AgentId, check: Exclude<OnlyIf, "open_work">): Promise<boolean>;
  // Whether a loaded module holds a wait for the task in its own tables (a module's `hook:waits`); a module that cannot say counts as holding one.
  // Asked outside any transaction (the unarmed check). Absent, no module holds one.
  waits?(task: TaskId): Promise<boolean>;
};
export type W = WorkDeps & { tx: Tx; ws: WorkspaceId };
export const AttemptInput = z.object({ ws: WorkspaceId, agent: AgentId, task: TaskId, item: z.string() });

const big = z.coerce.bigint();
const PendingRow = z.object({
  revision: big,
  acked: big,
  due_at: z.date(),
  live_run: z.string().nullable(),
  seq: z.number(),
  fails: z.number(),
  failed_rev: big.nullable(),
  item: z.string().nullable(),
  from_rev: big.nullish().transform((v) => v ?? null),
  to_rev: big.nullish().transform((v) => v ?? null),
  origin_key: z.string().nullish().transform((v) => v ?? null),
  exec_gen: z.number().nullish().transform((v) => v ?? 0),
  at_cap: z.boolean(),
  agent_off: z.boolean(),
  target_gone: z.boolean(),
});
export const RequesterRow = z.discriminatedUnion("kind", [z.object({ kind: z.literal("agent"), agent: AgentId, task: TaskId }), z.object({ kind: z.literal("owner") })]);
const WaitOnRow = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reply"), run: z.string().optional(), wait: z.string(), requester: RequesterRow }),
  z.object({ kind: z.literal("decision"), run: z.string().optional(), wait: z.string(), decision: z.string(), write: WriteId.optional() }),
  z.object({ kind: z.literal("delivery"), run: z.string().optional(), wait: z.string(), write: WriteId }),
]);
const TaskRow = z.object({
  status: z.enum(["open", "waiting_owner", "done", "cancelled"]),
  assignee_agent_id: AgentId.nullable(),
  assignee_user_id: UserId.nullable(),
  waiting_on: WaitOnRow.nullable(),
  live_run: z.string().nullable(),
  parked: z.boolean(),
  created_by: ActorSchema,
});

export async function emit(w: Pick<W, "tx" | "ws">, kind: string, o: { actor?: Actor; task?: TaskId; body?: unknown; sourceId?: string } = {}) {
  await append(w.tx, w.ws, {
    source: "core",
    sourceId: o.sourceId ?? `${kind}:${randomUUID()}`,
    kind,
    actor: o.actor ?? { kind: "system" },
    ...(o.task ? { taskId: o.task } : {}),
    body: o.body ?? {},
  });
}

// Claims a local step's effect key; on a rerun returns the recorded reference instead, so the step acts once.
export async function claimEffect(w: Pick<W, "tx" | "ws">, key: string, item: string, kind: string): Promise<{ fresh: true } | { fresh: false; ref: string; result: unknown }> {
  const ins = await w.tx.query(
    "insert into core.effects (workspace_id, effect_key, work_item, kind) values ($1, $2, $3, $4) on conflict do nothing",
    [w.ws, key, item, kind],
  );
  if (ins.rowCount) return { fresh: true };
  const { rows } = await w.tx.query("select ref_id, result from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, key]);
  return { fresh: false, ref: z.string().parse(rows[0]?.ref_id), result: rows[0]?.result };
}
/** True the first time `key` is claimed: an act that may happen once, whatever run asks. */
export const claimOnce = async (w: Pick<W, "tx" | "ws">, key: string, item: string, kind: string) =>
  ((await w.tx.query("insert into core.effects (workspace_id, effect_key, work_item, kind) values ($1, $2, $3, $4) on conflict do nothing", [w.ws, key, item, kind])).rowCount ?? 0) > 0;
export const recordEffect = (w: Pick<W, "tx" | "ws">, key: string, ref: string, result: unknown = null) =>
  w.tx.query("update core.effects set ref_id = $3, result = $4 where workspace_id = $1 and effect_key = $2", [w.ws, key, ref, JSON.stringify(result)]);

// Files attached to a task once per effect key (`attach` for each): a replay returns the ids the first call stored.
export async function attachOnce(w: Pick<W, "tx" | "ws">, task: TaskId, files: { name: string; mime: string; bytes: Uint8Array }[], o: { key: string; item: string; by: Actor }): Promise<string[]> {
  const claim = await claimEffect(w, o.key, o.item, "attach");
  if (!claim.fresh) return z.array(z.string()).parse(claim.result);
  const ids: string[] = [];
  for (const f of files) ids.push(await attach(w, task, { name: f.name, mime: f.mime, bytes: Buffer.from(f.bytes), by: o.by }));
  await recordEffect(w, o.key, task, ids);
  return ids;
}

async function loadPending(w: W, agent: AgentId, task: TaskId): Promise<PendingState> {
  // One lock order everywhere: the event head, then the pending row, because most pending transitions emit an event.
  await lockHead(w.tx, w.ws);
  await w.tx.query("insert into core.pending (workspace_id, agent_id, task_id) values ($1, $2, $3) on conflict do nothing", [w.ws, agent, task]);
  const locked = await w.tx.query(
    "select revision, acked, due_at, live_run, seq, fails, failed_rev, item from core.pending where workspace_id = $1 and agent_id = $2 and task_id = $3 for no key update",
    [w.ws, agent, task],
  );
  // The item is read in a fresh statement, after the lock, so it sees the row the lock waited for.
  const held = await w.tx.query("select from_rev, to_rev, origin_key, exec_gen from core.work_items where workspace_id = $1 and id = $2", [w.ws, locked.rows[0]?.item ?? null]);
  // max_parallel counts the agent's runs on its other tasks that hold a slot: spawned and not yet started, or running. A
  // run parked on a reply, decision, delivery or timer is sleeping and holds none, as a waiting job held none before.
  // Every spawn transition holds the event head (above), so this count and the spawn it allows are serialised.
  const cap = await w.tx.query(
    `select (select count(*) from core.pending p join core.engine_runs r on r.run = p.live_run
             where p.workspace_id = $1 and p.agent_id = $2 and p.task_id <> $3 and r.holds_slot)
            >= (select max_parallel from core.agents where workspace_id = $1 and id = $2) as at_cap,
           not coalesce((select enabled from core.agents where workspace_id = $1 and id = $2), false) as agent_off,
           not exists (select 1 from core.tasks where workspace_id = $1 and id = $3 and assignee_agent_id = $2 and status not in ('done', 'cancelled')) as target_gone`,
    [w.ws, agent, task],
  );
  const r = PendingRow.parse({ ...locked.rows[0], ...held.rows[0], ...cap.rows[0] });
  const item = r.item && r.from_rev !== null && r.to_rev !== null && r.origin_key ? { id: r.item, fromRev: r.from_rev, toRev: r.to_rev, originKey: r.origin_key, gen: r.exec_gen } : null;
  return { agent, task, revision: r.revision, acked: r.acked, dueAt: r.due_at, liveRun: r.live_run, item, seq: r.seq, fails: r.fails, failedRev: r.failed_rev, atCap: r.at_cap, agentOff: r.agent_off, targetGone: r.target_gone };
}

// Applies one pending-work row (P1-P6) under the row lock; a spawn joins this transaction.
export async function applyPending(w: W, row: { agent: AgentId; task: TaskId }, e: PendingEvent, o: { loaded?: PendingState; actor?: Actor } = {}): Promise<PendingState> {
  const { agent, task } = row;
  const loaded = o.loaded ?? (await loadPending(w, agent, task));
  const { state, effects } = pendingStep(loaded, e);
  let liveRun = state.liveRun;
  for (const fx of effects) {
    if (fx.kind === "open_item") {
      await w.tx.query(
        "insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, $5, $6, $7)",
        [w.ws, fx.item.id, agent, task, fx.item.fromRev.toString(), fx.item.toRev.toString(), fx.item.originKey],
      );
    } else if (fx.kind === "extend_item") {
      await w.tx.query("update core.work_items set to_rev = $3, exec_gen = $4 where workspace_id = $1 and id = $2", [w.ws, fx.item.id, fx.item.toRev.toString(), fx.item.gen]);
      // A range that grew is rendered again (its tools narrowed by the input added); the same range replays the same bytes. A box an
      // earlier execution left running is stopped: it never acts for the new one.
      if (fx.grew) await w.tx.query("delete from core.contexts where workspace_id = $1 and work_item = $2", [w.ws, fx.item.id]);
      await w.tx.query("update core.sandboxes set stop_reason = 'superseded', updated_at = now() where workspace_id = $1 and work_item = $2 and kind = 'session' and state in ('launching', 'running')", [w.ws, fx.item.id]);
    } else if (fx.kind === "end_item") {
      await w.tx.query("update core.work_items set state = $3, ended_at = $4 where workspace_id = $1 and id = $2 and state = 'open'", [w.ws, fx.item, fx.as, w.now()]);
    } else if (fx.kind === "spawn") {
      const input = { ws: w.ws, agent, task, item: fx.item };
      liveRun = await w.engine.spawn(w.tx, { kind: "attempt", key: fx.key, input, contract: ATTEMPT_CONTRACT, origKey: fx.origKey });
    } else if (fx.kind === "event") {
      await emit(w, fx.event, { task, body: { agent, ...fx.body }, ...(o.actor ? { actor: o.actor } : {}) });
    } else {
      const never: never = fx;
      return never;
    }
  }
  await w.tx.query(
    `update core.pending set revision = $4, acked = $5, due_at = $6, live_run = $7, item = $8, seq = $9, fails = $10, failed_rev = $11
     where workspace_id = $1 and agent_id = $2 and task_id = $3`,
    [w.ws, agent, task, state.revision.toString(), state.acked.toString(), state.dueAt, liveRun, state.item?.id ?? null, state.seq, state.fails, state.failedRev?.toString() ?? null],
  );
  // A freed slot goes to the agent's oldest eligible row in this transaction, so work held at max_parallel starts at once.
  if (loaded.liveRun !== null && liveRun === null) {
    const now = w.now();
    const { rows } = await w.tx.query(
      `select task_id from core.pending where workspace_id = $1 and agent_id = $2 and task_id <> $3
         and live_run is null and revision > acked and due_at <= $4 and (failed_rev is null or revision > failed_rev)
       order by due_at, task_id limit 1`,
      [w.ws, agent, task, now],
    );
    const next = TaskId.optional().parse(rows[0]?.task_id);
    if (next) await applyPending(w, { agent, task: next }, { kind: "due", now });
  }
  return { ...state, liveRun };
}

// P1: records independent input (owed once per key) and spawns the attempt in this transaction when the row is eligible.
// Input only ever reaches the open task's current assignee: anything else is dropped here (`wake.dropped`), so no run is
// spawned for a closed or reassigned task.
// `tools`: a recipe scope the input carries (an event routine's), intersected with the sender's own run scope.
// `hold`: the input is owed but no attempt spawns until the caller applies `due` (a batch decides its spawn once).
// `merge`: a module's news (a `subscriber` input): the same news still unclaimed on the row (no run has taken it) is not owed
// twice; its key is claimed instead, so a replay of it stays a no-op. Once a run has taken it, new news is owed again.
export async function enqueue(w: W, b: { agent: AgentId; task: TaskId; due?: Date; key?: string; input: Input; comment?: string; tools?: string[]; hold?: boolean; merge?: boolean }): Promise<{ revision: bigint; spawn?: string }> {
  const p = await loadPending(w, b.agent, b.task);
  if (p.targetGone) {
    await emit(w, "wake.dropped", { task: b.task, body: { agent: b.agent, why: "task_gone", ...(b.key ? { key: b.key } : {}) } });
    return { revision: p.revision };
  }
  const mergedKey = b.merge && b.key ? `merged:${b.agent}:${b.task}:${b.key}` : undefined;
  if (mergedKey && (await w.tx.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, mergedKey])).rowCount) return { revision: p.revision };
  // Work a scoped run starts (a comment, `child.done`, a question, an assignment) wakes its reader inside the same scope. A
  // subscription's delivery (an event, a module subscriber's input) is news its reader asked for, not work the event's actor
  // started: only the subscription's own tools scope it.
  const actorScope = delivered(b.input.body) ? null : await scopeOfActor(w, b.input.sender);
  const given = b.tools;
  const tools = given && actorScope ? given.filter((t) => actorScope.includes(t)) : (given ?? actorScope);
  if (mergedKey) {
    const news = z.object({ module: z.string(), body: z.unknown() }).safeParse(b.input.body);
    const claimed = p.item && p.item.toRev > p.acked ? p.item.toRev : p.acked;
    const same = news.success
      ? await w.tx.query(
          `select 1 from core.inputs where workspace_id = $1 and agent_id = $2 and task_id = $3 and revision > $4 and body->>'kind' = 'subscriber'
             and body->>'module' = $5 and body->'body' is not distinct from $6::jsonb and authority = $7 and tools is not distinct from $8 limit 1`,
          [w.ws, b.agent, b.task, claimed.toString(), news.data.module, JSON.stringify(news.data.body ?? null), b.input.authority, tools],
        )
      : undefined;
    if (same?.rowCount) {
      await claimOnce(w, mergedKey, `merged:${b.task}`, "merged_input");
      return { revision: p.revision };
    }
  }
  const ins = await w.tx.query(
    `insert into core.inputs (workspace_id, agent_id, task_id, revision, key, sender, authority, body, comment_id, tools) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (workspace_id, agent_id, task_id, key) do nothing`,
    [w.ws, b.agent, b.task, (p.revision + 1n).toString(), b.key ?? null, JSON.stringify(b.input.sender), b.input.authority, JSON.stringify(b.input.body ?? null), b.comment ?? null, tools],
  );
  if (!ins.rowCount) return { revision: p.revision };
  const now = w.now();
  const next = await applyPending(w, { agent: b.agent, task: b.task }, { kind: "enqueue", due: b.due ?? now, now, ...(b.hold ? { hold: true } : {}) }, { loaded: p });
  return next.liveRun && next.liveRun !== p.liveRun ? { revision: next.revision, spawn: next.liveRun } : { revision: next.revision };
}

// Who filed the task, for the owner's answer to reach: an agent's `task_create`, or a module's subscriber (the first
// subscriber input names it, as box-ops reads it). Anything else (the owner, a connector, a schedule) has no filer.
async function filerOf(w: Pick<W, "tx" | "ws">, task: TaskId, by: Actor): Promise<Filer | undefined> {
  if (by.kind === "agent") return { kind: "agent", agent: by.agent };
  if (by.kind !== "system") return undefined;
  // A module's filing makes the task its own, whatever input it carries (an owner task gets none).
  const owner = await w.tx.query("select filer from core.task_markers where workspace_id = $1 and task_id = $2 and role = 'owner' order by marker limit 1", [w.ws, task]);
  const filer = z.string().optional().parse(owner.rows[0]?.filer);
  if (filer) return { kind: "module", module: filer };
  const { rows } = await w.tx.query(
    `select i.body->>'module' as module from core.inputs i
     where i.workspace_id = $1 and i.task_id = $2 and i.body->>'kind' = 'subscriber' order by i.revision limit 1`,
    [w.ws, task],
  );
  const module = z.string().optional().parse(rows[0]?.module);
  return module ? { kind: "module", module } : undefined;
}

async function loadTask(w: W, task: TaskId): Promise<TaskState> {
  const { rows } = await w.tx.query(
    `select t.status, t.assignee_agent_id, t.assignee_user_id, t.waiting_on, p.live_run, t.created_by,
            exists (select 1 from core.team_routes r where r.workspace_id = t.workspace_id and r.task_id = t.id and r.blocked) as parked
     from core.tasks t left join core.pending p on p.workspace_id = t.workspace_id and p.task_id = t.id and p.agent_id = t.assignee_agent_id
     where t.workspace_id = $1 and t.id = $2 for no key update of t`,
    [w.ws, task],
  );
  const r = TaskRow.parse(rows[0]);
  const assignee: Assignee = r.assignee_agent_id ? { agent: r.assignee_agent_id } : { user: UserId.parse(r.assignee_user_id) };
  // Only an owner-held task needs its filer: an agent assignee is woken on the task itself.
  const filer = r.assignee_agent_id ? undefined : await filerOf(w, task, r.created_by);
  return { status: r.status, assignee, waiting: r.waiting_on, run: r.live_run, ...(r.parked ? { parked: true } : {}), ...(filer ? { filer } : {}) };
}

// Applies one task row under the task lock, with every effect in the caller's transaction.
// `due` defers the input an effect owes (a summons files its lines together, due after its debounce).
export async function applyTask(w: W, task: TaskId, e: TaskEvent, actor?: Actor, due?: Date, hold?: boolean): Promise<TaskState> {
  const loaded = await loadTask(w, task);
  // Children are locked before any effect takes the event head, the order a child's own transitions use.
  if (e.kind === "assign" || e.kind === "close") await expireQuestions(w, task);
  const { state, effects } = taskStep(loaded, e);
  await w.tx.query(
    // An agent's task has no owner bucket, and a task that is open again no longer reads merged.
    `update core.tasks set status = $3, waiting_on = $4, assignee_agent_id = $5, assignee_user_id = $6, updated_at = now(),
       bucket = case when $6::uuid is null then null else bucket end, bucket_rank = case when $6::uuid is null then null else bucket_rank end,
       bucket_since = case when $6::uuid is null then null else bucket_since end, merged_into = case when $3 in ('done', 'cancelled') then merged_into else null end,
       closed_at = case when $3 in ('done', 'cancelled') then coalesce(closed_at, now()) end
     where workspace_id = $1 and id = $2`,
    [w.ws, task, state.status, state.waiting ? JSON.stringify(state.waiting) : null, "agent" in state.assignee ? state.assignee.agent : null, "user" in state.assignee ? state.assignee.user : null],
  );
  for (const fx of effects) await applyTaskEffect(w, task, fx, actor, due, hold);
  return state;
}

// Locks the tasks waiting on a question to `parent` (its children, or the tasks whose question the settler took on `parent`):
// a transaction that may close `parent` takes these before the event head, the order a child's own transitions use.
export const lockQuestions = (w: W, parent: TaskId) =>
  w.tx.query(
    `select id, waiting_on->>'wait' as wait from core.tasks
     where workspace_id = $1 and waiting_on->>'kind' = 'reply' and waiting_on->'requester'->>'task' = $2::uuid::text
     order by id for no key update`,
    [w.ws, parent],
  );

// A child's question waits for the requester who was asked; once that task is reassigned or closed nobody can answer it
// as asked, so the child's wait ends as expired and its attempt decides what to do next.
async function expireQuestions(w: W, parent: TaskId) {
  const { rows } = await lockQuestions(w, parent);
  for (const r of rows) {
    const wait = z.string().parse(r.wait);
    await applyTask(w, TaskId.parse(r.id), { kind: "wait_expired", wait });
    await resumeWait(w, wait, { expired: true });
  }
}

// The one resume path for a suspended attempt: the row in core.wait_results is the result and the engine event only a
// wake hint (Absurd prunes events by age), so the first result wins and a later one changes nothing.
export async function resumeWait(w: Pick<W, "tx" | "ws" | "engine">, wait: string, payload: unknown): Promise<"resumed" | "already"> {
  if (!isWaitName(wait)) throw new Error(`malformed wait name ${wait}`);
  const json = JSON.stringify(payload);
  const put = await w.tx.query("insert into core.wait_results (workspace_id, wait, payload) values ($1, $2, $3) on conflict do nothing", [w.ws, wait, json]);
  // Signalled either way, as the reply path always was: a duplicate wake is harmless.
  await w.engine.signal(w.tx, wait, JSON.parse(json));
  return put.rowCount ? "resumed" : "already";
}

// One agent's part of one owner task at a time: two runs looking for it at once find, or make, the same one.
export const onePart = (w: Pick<W, "tx">, parent: TaskId, agent: AgentId) =>
  w.tx.query("select pg_advisory_xact_lock(hashtext('core.part:' || $1 || ':' || $2))", [parent, agent]);

async function applyTaskEffect(w: W, task: TaskId, fx: TaskEffect, actor?: Actor, due?: Date, hold?: boolean) {
  switch (fx.kind) {
    case "enqueue":
      await enqueue(w, { agent: fx.agent, task, input: fx.input, ...(fx.comment ? { comment: fx.comment } : {}), ...(due ? { due } : {}), ...(hold ? { hold } : {}) });
      return;
    case "redirect": {
      const { rows } = await w.tx.query(
        `select t.number, ca.name as asker from core.tasks t
         left join core.agents ca on ca.workspace_id = t.workspace_id and t.created_by->>'kind' = 'agent' and ca.id::text = t.created_by->>'agent'
         where t.workspace_id = $1 and t.id = $2`,
        [w.ws, task],
      );
      const r = z.object({ number: z.coerce.number(), asker: z.string().nullable() }).parse(rows[0]);
      await notice(w, task, { body: redirectNote(r.number, r.asker), by: { kind: "system" }, effectKey: `redirect:${task}:${fx.agent}` });
      return;
    }
    case "filer_part": {
      await onePart(w, task, fx.agent);
      const key = `owner-reply:${fx.comment ?? randomUUID()}`;
      // The whole effect happens once per comment: a retried shell or a replay that reaches this again changes nothing.
      if (!(await claimOnce(w, key, `owner-reply:${task}`, "owner_reply"))) return;
      // The number lock before the part's row and the head, the order a part's own assignment and close take them: a part
      // made below emits task.created, and a concurrent creation holding the number must never wait on a head taken here.
      await w.tx.query("select pg_advisory_xact_lock(hashtext('core.tasks.number:' || $1))", [w.ws]);
      const parent = z.object({ number: z.coerce.number(), title: z.string() }).parse(
        (await w.tx.query("select number, title from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0],
      );
      // Lock the part before reading it: a close or reassignment that ran first has retired its pending row, so this
      // transaction sees the new state and makes a fresh part instead of enqueuing into a retired one.
      const found = await w.tx.query(
        "select id from core.tasks where workspace_id = $1 and parent_id = $2 and assignee_agent_id = $3 and status not in ('done', 'cancelled') order by number limit 1 for no key update",
        [w.ws, task, fx.agent],
      );
      const part = TaskId.optional().parse(found.rows[0]?.id)
        ?? (await createTask(w, {
          title: parent.title.slice(0, 200),
          body: `Your part of the owner's task #${parent.number}.`,
          assignee: { agent: fx.agent },
          parent: task,
          by: { kind: "system" },
          authority: "owner",
          quiet: true,
          effect: { key: `${key}:${task}`, item: `owner-reply:${task}` },
        }));
      const words = z.object({ body: z.string(), operator: z.literal(true).optional() }).parse(fx.input.body);
      // A part that asked the owner a question is suspended on their answer: the owner's words are that answer, so they
      // resume its wait (a live run, or the detached wait's next input) instead of queueing behind the still-live run.
      const { waiting } = await loadTask(w, part);
      if (waiting?.kind === "reply" && waiting.requester.kind === "owner") {
        await applyTask(w, part, {
          kind: "comment",
          ...(fx.comment ? { id: fx.comment } : {}),
          from: fx.input.sender,
          authority: fx.input.authority,
          ownerPrincipal: true,
          body: words.body,
          ...(words.operator ? { operator: true } : {}),
        });
        return;
      }
      // The words are the wake, so they are not posted as a comment on the part (which would wake it twice).
      await enqueue(w, { agent: fx.agent, task: part, key, input: fx.input, ...(fx.comment ? { comment: fx.comment } : {}) });
      return;
    }
    case "owner_replied":
      await emit(w, "task.owner_replied", {
        task,
        body: { task, module: fx.module, ...(fx.comment ? { comment: fx.comment } : {}), ...(await filingFacts(w, task)) },
        ...(fx.comment ? { sourceId: `task.owner_replied:${fx.comment}` } : {}),
      });
      return;
    case "signal":
      await resumeWait(w, fx.wait, fx.payload);
      return;
    case "supersede":
      await supersede(w, fx.run);
      return;
    case "retire_pending":
      await applyPending(w, { agent: fx.agent, task }, { kind: "retire" });
      // Its timed wakes go with it, under the task lock fireWake takes first. A chat's follow the agent's chat as it is now, so they stay.
      const gone = await w.tx.query("delete from core.wakes where workspace_id = $1 and task_id = $2 and agent_id = $3 and not chat returning key, kind", [w.ws, task, fx.agent]);
      if (gone.rowCount) {
        const t = await w.tx.query("select status from core.tasks where workspace_id = $1 and id = $2", [w.ws, task]);
        const why = t.rows[0]?.status === "done" || t.rows[0]?.status === "cancelled" ? "task_closed" : "reassigned";
        for (const r of gone.rows) await emit(w, "wake.dropped", { task, body: { key: r.key, agent: fx.agent, kind: r.kind, why } });
      }
      return;
    case "notice":
      await recordNotice(w.tx, w.ws, { source: "core", key: `${task}:${fx.key}`, actor: actor ?? { kind: "system" }, task, notice: fx.notice });
      return;
    case "event": {
      // A task's end and a reassignment name its number too, for subscribers that track tasks by the number people see;
      // a reassignment also names its new assignee (an agent's key, or the owner) and the task's markers.
      const end = fx.event === "task.done" || fx.event === "task.cancelled";
      if (fx.event === "task.reopened") return void (await emit(w, fx.event, { task, ...(actor ? { actor } : {}), body: await filingFacts(w, task) }));
      if (!end && fx.event !== "task.assigned") return void (await emit(w, fx.event, { task, ...(actor ? { actor } : {}) }));
      const { rows } = await w.tx.query(
        `select t.number, a.key as agent, array(select m.marker from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id order by m.marker) as markers
         from core.tasks t left join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id where t.workspace_id = $1 and t.id = $2`,
        [w.ws, task],
      );
      const row = z.object({ number: z.coerce.number(), agent: z.string().nullable(), markers: z.array(z.string()) }).parse(rows[0]);
      const body = end ? { number: row.number, data: await endFacts(w, task), ...(await filingFacts(w, task)) } : { number: row.number, to: row.agent ?? "owner", markers: row.markers, ...(await filingFacts(w, task)) };
      await emit(w, fx.event, { task, ...(actor ? { actor } : {}), body });
      return;
    }
    default: {
      const never: never = fx;
      return never;
    }
  }
}

const isWaitName = (w: string): w is `${string}:${string}` => w.includes(":");

const FilingRow = z.object({ key: z.string(), filer: z.string(), role: z.enum(["owner", "evidence"]) });
/** A task's labels and filings (keys and filers only: evidence is read through `tasks.find`), for its lifecycle events. */
async function filingFacts(w: Pick<W, "tx" | "ws">, task: TaskId): Promise<{ labels: string[]; filings: FilingRef[] }> {
  const { rows } = await w.tx.query(
    `select t.labels, coalesce((select jsonb_agg(jsonb_build_object('key', m.marker, 'filer', m.filer, 'role', m.role) order by m.marker)
       from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.filer is not null), '[]'::jsonb) as filings
     from core.tasks t where t.workspace_id = $1 and t.id = $2`,
    [w.ws, task],
  );
  const r = z.object({ labels: z.array(z.string()), filings: z.array(FilingRow) }).parse(rows[0] ?? { labels: [], filings: [] });
  return { labels: r.labels, filings: r.filings };
}

const EndFacts = z.object({ holds_write: z.boolean(), reported: z.boolean(), last_run: z.string(), last_why: z.string().nullable() });
/**
 * What a task's end says of how it went, as facts a subscriber's selector can match (`data`): whether it is a self-task holding
 * a write (a delivery or a decision, not work), whether its agent left any comment on it, and how that agent's latest run on it
 * ended (`none` when it never ran), with why when it failed.
 */
async function endFacts(w: W, task: TaskId): Promise<z.infer<typeof EndFacts>> {
  const { rows } = await w.tx.query(
    `select exists (select 1 from core.writes x where x.workspace_id = t.workspace_id and x.wait_task = t.id) as holds_write,
       exists (select 1 from core.comments c where c.workspace_id = t.workspace_id and c.task_id = t.id and c.author->>'kind' = 'agent' and c.author->>'agent' = t.assignee_agent_id::text) as reported,
       coalesce(r.state, 'none') as last_run, r.why as last_why
     from core.tasks t
     left join lateral (select a.state, a.why from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.agent_id = t.assignee_agent_id
                        order by a.started_at desc, a.id desc limit 1) r on true
     where t.workspace_id = $1 and t.id = $2`,
    [w.ws, task],
  );
  const f = EndFacts.parse(rows[0]);
  // Cut on a whole character: the event's JSON refuses half a surrogate pair.
  return { ...f, last_why: f.last_why === null ? null : Array.from(f.last_why).slice(0, 500).join("") };
}

// A7: whether or not the run has started, it is cancelled with its open decisions and parked writes.
async function supersede(w: W, run: string, why = "reassigned or closed") {
  await w.tx.query("update core.attempts set state = 'superseded', waiting = null, ended_at = $3, why = $4 where workspace_id = $1 and id = $2 and state = 'running'", [w.ws, run, w.now(), why]);
  await cancelRun(w, run);
}

/** Cancels a run's engine task, its pending decisions and its parked writes (a supersede, the owner's Stop). */
export async function cancelRun(w: W, run: string) {
  await w.engine.cancel(w.tx, run);
  await w.tx.query(
    "update core.decisions d set state = 'cancelled' from core.writes x where d.workspace_id = $1 and x.workspace_id = $1 and x.id = d.write_id and x.attempt_id = $2 and d.state = 'pending' and x.wait_task is null",
    [w.ws, run],
  );
  // A decision a self-task holds outlives the run that made the write: the owner still decides it there.
  await w.tx.query("update core.writes set state = 'cancelled', updated_at = now() where workspace_id = $1 and attempt_id = $2 and state = 'awaiting_decision' and wait_task is null", [w.ws, run]);
}

/**
 * The one Stop (the owner's, from the task or the run, or the fleet's settler through its reviewed fleet_operate): the task's
 * live run ends as superseded (A7, with its open decisions and parked writes), its wait on the owner goes with it, and the input
 * it was handling is acked: a stopped item is never resumed by itself. Input that arrived during the run stays owed and runs
 * next. It never closes the task, so no result is delivered. With no live run, an item waiting to resume after an interruption
 * is acked the same way. `only`: the runs the stopper saw; another run is not stopped. Its in-flight spend settles the way every
 * superseded run's does. False when nothing was running; refused while the run waits on a delivery.
 */
export async function stop(w: W, task: TaskId, by: Actor, why = "stopped by the owner", only?: string[]): Promise<boolean | Refusal> {
  const t = await loadTask(w, task);
  const agent = agentOf(t.assignee);
  if (!agent) return false;
  // The run is read again under the pending row's lock (after the event head, the usual order): an engine replacement
  // moves `live_run` under that lock, so the run stopped is the one that owns the row now.
  await lockHead(w.tx, w.ws);
  const held = await w.tx.query("select live_run, item, failed_rev from core.pending where workspace_id = $1 and agent_id = $2 and task_id = $3 for no key update", [w.ws, agent, task]);
  const run = z.string().nullable().catch(null).parse(held.rows[0]?.live_run);
  if (!run) {
    const resuming = held.rows[0]?.item && held.rows[0]?.failed_rev === null && only === undefined;
    if (!resuming) return false;
    await applyPending(w, { agent, task }, { kind: "stopped", run: null, now: w.now() });
    await emit(w, "attempt.stopped", { actor: by, task, body: { agent }, sourceId: `attempt.stopped:${String(held.rows[0]?.item)}:resume` });
    return true;
  }
  if (only && !only.includes(run)) return false;
  // A delivery the run waits on is the owner's to resolve first: stopping would hide a send whose outcome is unknown.
  if (t.waiting?.kind === "delivery") return refuse("delivery_pending", "resolve the delivery this task waits on first");
  await supersede(w, run, why);
  // Its question to the owner goes with it (a decision's card is cancelled with the run).
  await w.tx.query(
    // A wait an engine replacement left naming the predecessor run is the stopped run's too: no live run can answer it.
    `update core.tasks set waiting_on = null, status = case when status = 'waiting_owner' then 'open' else status end, updated_at = now()
     where workspace_id = $1 and id = $2 and waiting_on->>'kind' in ('reply', 'decision') and waiting_on ? 'run'
       and (waiting_on->>'run' = $3 or not exists (select 1 from core.attempts a where a.workspace_id = $1 and a.id = waiting_on->>'run' and a.state = 'running'))`,
    [w.ws, task, run],
  );
  await applyPending(w, { agent, task }, { kind: "stopped", run, now: w.now() });
  await emit(w, "attempt.stopped", { actor: by, task, body: { agent }, sourceId: `attempt.stopped:${run}` });
  return true;
}
const agentOf = (a: Assignee): AgentId | undefined => ("agent" in a ? a.agent : undefined);

/** "Not right": the owner's word on the task (which wakes its agent, or reopens it) and a correction the evals read, tied to the reply it corrects. */
export async function correct(w: W, task: TaskId, b0: { text: string; reply?: string; user: UserId }): Promise<string | Refusal> {
  const b = { ...b0, text: maskSecrets(b0.text) };
  if (b.reply) {
    const r = await w.tx.query("select 1 from core.comments where workspace_id = $1 and id = $2 and task_id = $3 and author->>'kind' = 'agent'", [w.ws, b.reply, task]);
    if (!r.rowCount) return refuse("not_found", "no such agent reply on this task");
  }
  const by: Actor = { kind: "user", user: b.user };
  const id = await comment(w, task, { body: `Not right: ${b.text}`, by });
  await w.tx.query("insert into core.corrections (workspace_id, task_id, reply_id, comment_id, body, by_user) values ($1, $2, $3, $4, $5, $6)", [w.ws, task, b.reply ?? null, id, b.text, b.user]);
  return id;
}

// `due` delays the assignee's first input (a reminder); `markers` let a source conversation find the task later; `tools`
// is a recipe scope (`<connection>.<tool>`), inherited from a scoped agent run when absent.
// `needsRequest`: the Board or an agent's tool made it, so one with no body starts nothing and its asker is told (`greetEmpty`).
export type NewTask = { title: string; body?: string; assignee: Assignee; parent?: TaskId; project?: string; due?: Date; markers?: string[]; tools?: string[]; needsRequest?: boolean; labels?: string[]; priority?: "none" | "low" | "medium" | "high" | "urgent"; ownerDecision?: boolean };

// A filing (C4): the producer's own key for the work, on the task it filed. `role` 'owner' (the producer, which may close it) or
// 'evidence' (attached to another producer's task). `closed`: a closed task carrying the key also counts, so nothing the owner
// closed is filed again. The key is opaque to the kernel; its evidence (origin, counterparty, due, action) is the producer's.
export type Filing = { key: string; filer: string; closed?: boolean; evidence?: Record<string, unknown> };
export type FilingRef = { key: string; filer: string; role: "owner" | "evidence" };

// The recipe scope of the run an agent acts in: work it starts (a task, a comment's input) is narrowed the same way.
const delivered = (body: unknown): boolean => {
  const kind = z.object({ kind: z.string() }).safeParse(body).data?.kind;
  return kind === "event" || kind === "subscriber";
};

async function scopeOfActor(w: W, by: Actor): Promise<string[] | null> {
  if (by.kind !== "agent") return null;
  const { rows } = await w.tx.query("select work_item from core.attempts where workspace_id = $1 and id = $2", [w.ws, by.attempt]);
  const item = z.string().optional().parse(rows[0]?.work_item);
  return item ? scopeOf(w.tx, w.ws, item) : null;
}

// Where a chat lives in its source: the conversation key the router uses, and the channel, thread root and permalink it
// names (a Slack DM's main timeline has no thread). A chat made for one conversation answers there.
export type Conversation = { key: string; channel?: string | undefined; thread?: string | undefined; url?: string | undefined };

// The conversation an event came in by: the router's key, from the connection and account the event carries and the body's
// resource, thread and entry. Both the chat and the answer's notice take it from here, never re-deriving it apart.
export function eventConversation(connection: string, body: unknown): Conversation | undefined {
  const b = z.looseObject({ account: z.string().optional(), ns: z.string().optional(), resource: z.string().optional(), thread: z.string().optional(), entry: z.unknown().optional(), url: z.string().optional() }).safeParse(body);
  if (!b.success || b.data.resource === undefined) return undefined;
  return {
    key: conversationKey(connection, b.data.ns ?? b.data.account ?? "", b.data.resource, b.data.thread, b.data.entry),
    channel: b.data.resource,
    ...(b.data.thread === undefined ? {} : { thread: b.data.thread }),
    ...(b.data.url === undefined ? {} : { url: b.data.url }),
  };
}

/** Whether a conversation is its source's main timeline (a Slack DM's top-level messages): that chat is the agent's own. */
export const onMainTimeline = (c: Conversation): boolean => c.thread === undefined;

// An enabled agent's chat task, made the first time the owner writes to it: without a conversation, the Board chat and the
// DM's main timeline land there. With one, its own chat, found or made once per conversation: a second message in the same
// Slack thread lands on it.
export async function chatTask(w: W, agent: AgentId, by: Actor, conversation?: Conversation): Promise<TaskId | undefined> {
  if (conversation && !onMainTimeline(conversation)) return threadChat(w, agent, by, conversation);
  // Only the first message locks the agent's row (to make one chat); later ones take only the task's lock, as runs do.
  const row = (lock: string) => w.tx.query(`select name, chat_task from core.agents where workspace_id = $1 and id = $2 and enabled and not internal ${lock}`, [w.ws, agent]);
  let { rows } = await row("");
  if (rows[0] && !rows[0].chat_task) {
    // The event head first, as every pending transition takes it. The row is locked without its key, so an attempt's insert (a foreign key share on it) never waits on this lock.
    await lockHead(w.tx, w.ws);
    ({ rows } = await row("for no key update"));
  }
  if (!rows[0]) return undefined;
  const current = TaskId.nullable().catch(null).parse(rows[0].chat_task ?? null);
  if (current) return current;
  const task = await createTask(w, { title: `Chat with ${z.string().parse(rows[0].name)}`, assignee: { agent }, by, authority: await authorityFor(w, by), hold: true, chat: agent });
  await w.tx.query("update core.agents set chat_task = $3 where workspace_id = $1 and id = $2", [w.ws, agent, task]);
  return task;
}

// The chat of one conversation (a Slack thread), found or made, once however many messages arrive at once: the
// conversation's own lock serialises the find-and-make, and the partial unique index at `core.tasks` refuses a second.
async function threadChat(w: W, agent: AgentId, by: Actor, conversation: Conversation): Promise<TaskId | undefined> {
  const found = await findConversationChat(w, agent, conversation, "for no key update");
  if (found) return found;
  const { rows } = await w.tx.query("select name from core.agents where workspace_id = $1 and id = $2 and enabled and not internal", [w.ws, agent]);
  if (!rows[0]) return undefined;
  return createTask(w, { title: `Chat with ${z.string().parse(rows[0].name)}`, assignee: { agent }, by, authority: await authorityFor(w, by), hold: true, chat: agent, conversation });
}

async function findConversationChat(w: W, agent: AgentId, conversation: Conversation, lock: "" | "for no key update"): Promise<TaskId | undefined> {
  await w.tx.query("select pg_advisory_xact_lock(hashtextextended('core.chat:' || $1 || ':' || $2 || ':' || $3, 0))", [w.ws, agent, conversation.key]);
  const hit = await w.tx.query(`select id, settled_at, assignee_agent_id from core.tasks where workspace_id = $1 and chat_agent = $2 and conversation = $3 ${lock}`, [w.ws, agent, conversation.key]);
  if (!hit.rows[0]) return undefined;
  // The chat is the agent's again: the owner may have reassigned it to themselves (which keeps `chat_agent`), and a summons
  // to that agent is its next message. One chat per conversation keeps it that chat, never a second with the same key.
  // A settled chat comes back with the message that names it, as any chat the owner says something on does.
  await w.tx.query("update core.tasks set assignee_agent_id = $3, assignee_user_id = null, settled_at = null where workspace_id = $1 and id = $2 and (assignee_agent_id is distinct from $3 or settled_at is not null)", [w.ws, hit.rows[0].id, agent]);
  return TaskId.parse(hit.rows[0].id);
}

/**
 * The chat an owner's own message lands on, found or made: a thread is a chat of its own, and the DM's main timeline is the
 * agent's channel chat (`chatTask`, `agents.chat_task`), so a non-threaded message keeps the chat it always had. A new
 * chat's first input is held so the message the caller adds beside it is in the same run: nothing starts on the placeholder,
 * as a Board chat's first line starts its own. `input` carries the source's own conversation (a summoned thread) to that run.
 */
export async function conversationChat(w: W, agent: AgentId, by: Actor, conversation: Conversation, title?: string, input?: { key?: string; body: unknown }): Promise<TaskId | undefined> {
  if (onMainTimeline(conversation)) return chatTask(w, agent, by);
  const found = await findConversationChat(w, agent, conversation, "for no key update");
  if (found) return found;
  const { rows } = await w.tx.query("select name from core.agents where workspace_id = $1 and id = $2 and enabled and not internal", [w.ws, agent]);
  if (!rows[0]) return undefined;
  return createTask(w, { title: title ?? `Chat with ${z.string().parse(rows[0].name)}`, assignee: { agent }, by, authority: await authorityFor(w, by), hold: true, chat: agent, conversation, ...(input ? { input } : {}) });
}

/**
 * The task-numbering lock every new task takes: `createTask`, `priorFiling`, an assignment's note and a filing. Take it
 * after a task's own row lock and before any sign-in page lock, so a filing and a question that files for the settler take
 * their locks in the same order and two reporters of one outage never wait on each other's locks.
 */
export async function lockNumbering(tx: Pick<Tx, "query">, ws: WorkspaceId): Promise<void> {
  await tx.query("select pg_advisory_xact_lock(hashtext('core.tasks.number:' || $1))", [ws]);
}

export async function createTask(
  w: W,
  b: NewTask & {
    by: Actor;
    authority: Authority;
    effect?: { key: string; item: string };
    input?: { key?: string; body: unknown };
    // Created already waiting on the owner, with no input for its assignee: nothing runs until the wait ends.
    waiting?: WaitOn;
    // Its first input is owed but runs with the next input that spawns (a routine's standing task waits for events).
    hold?: boolean;
    // A chat with this agent (an owner chat: never a task), and the task a side chat is about (work/chats.ts).
    chat?: AgentId;
    // The source conversation a chat is for (a Slack thread, a DM's timeline) and where it lives: its answer goes back
    // there and the Board links to it (`chatTask`).
    conversation?: Conversation;
    asideOf?: TaskId;
    // No first input at all: the assignee is woken by the first comment or assignment that follows (a thread made for a message
    // that may still be refused must owe nothing meanwhile).
    quiet?: boolean;
    // Work delegated to an agent (a task filed for it, a routine's run): one given to a team's address goes to a member.
    // Self-tasks, chats and conversations stay with the agent they name.
    route?: boolean;
    // A filing: the task already carrying `file.key` as a filing (open, or in any status with `closed`) is returned instead of
    // a new one; a new task carries the key as its filing row.
    file?: Filing;
    // Told the task's id only when this call inserted it (not when an effect replay or a filing returned an earlier one).
    inserted?: (task: TaskId) => void;
  },
): Promise<TaskId> {
  if (b.effect) {
    const c = await claimEffect(w, b.effect.key, b.effect.item, "create_task");
    if (!c.fresh) return TaskId.parse(c.ref);
  }
  const tools = b.tools ?? (await scopeOfActor(w, b.by));
  // The owner's own typed words are masked; an agent's or a schedule's task text is not the owner's.
  const owned = b.authority === "owner" && (b.by.kind === "user" || b.by.kind === "connector");
  if (owned) b = { ...b, title: maskSecrets(b.title), ...(b.body === undefined ? {} : { body: maskSecrets(b.body) }) };
  const t = taskTitle(b.title, b.body);
  b = { ...b, title: t.title, ...(t.body === undefined ? {} : { body: t.body }) };
  const routed = b.route && "agent" in b.assignee && !(b.by.kind === "agent" && b.by.agent === b.assignee.agent) ? await routeTo(w.tx, w.ws, b.assignee.agent, { title: b.title, body: b.body ?? "", parent: b.parent ?? null }) : undefined;
  const assignee: Assignee = routed ? { agent: routed.agent } : b.assignee;
  await lockNumbering(w.tx, w.ws);
  // Under the workspace's numbering lock, which every new task takes, so two filings of one key cannot both pass.
  if (b.file) {
    const prior = await filed(w, { key: b.file.key, closed: b.file.closed === true, filer: b.file.filer });
    if (prior) {
      if (b.effect) await recordEffect(w, b.effect.key, prior.id);
      return prior.id;
    }
  }
  const labels = [...new Set((b.labels ?? []).map((l) => l.trim()).filter(Boolean))].sort();
  for (const name of labels) await w.tx.query("insert into core.labels (workspace_id, name) values ($1, $2) on conflict do nothing", [w.ws, name]);
  const { rows } = await w.tx.query(
    `insert into core.tasks (workspace_id, number, title, body, project_id, parent_id, assignee_agent_id, assignee_user_id, created_by, created_authority, status, waiting_on, tools, chat_agent, aside_of, conversation, conversation_channel, conversation_thread, conversation_url, labels, priority, owner_decision)
     values ($1, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), $2, $3,
             (select id from core.projects where workspace_id = $1 and name = $4), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
     returning id, number`,
    [
      w.ws,
      b.title,
      b.body ?? "",
      b.project ?? null,
      b.parent ?? null,
      "agent" in assignee ? assignee.agent : null,
      "user" in assignee ? assignee.user : null,
      JSON.stringify(b.by),
      b.authority,
      b.waiting ? "waiting_owner" : "open",
      b.waiting ? JSON.stringify(b.waiting) : null,
      tools,
      b.chat ?? null,
      b.asideOf ?? null,
      b.conversation?.key ?? null,
      b.conversation?.channel ?? null,
      b.conversation?.thread ?? null,
      b.conversation?.url ?? null,
      labels,
      b.priority ?? "none",
      b.ownerDecision === true,
    ],
  );
  const id = TaskId.parse(rows[0]?.id);
  b.inserted?.(id);
  // Work made from an untrusted task is untrusted too, whoever files it: the creating run's task and the parent it files under
  // hold code from outside the repository, and a task made from that say-so (a part the system files after the owner's reply, too)
  // must not start trusted. Legacy marked only the task itself.
  await w.tx.query(
    `insert into core.code_untrusted (workspace_id, task_id, why)
     select $1, $2, 'filed from an untrusted task' from core.code_untrusted u
     where u.workspace_id = $1 and u.task_id in ($4::uuid, (select task_id from core.attempts where workspace_id = $1 and id = $3)) limit 1
     on conflict do nothing`,
    [w.ws, id, b.by.kind === "agent" ? b.by.attempt : null, b.parent ?? null],
  );
  // A task that names a GitHub issue tracks it: `issue:<owner/name>#<n>` lets a module find every task on that issue.
  const markers = [...new Set([...(b.markers ?? []), ...issueRefs(`${b.title}\n${b.body ?? ""}`).map((r) => `issue:${r}`)])];
  for (const m of markers) if (m !== b.file?.key) await w.tx.query("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3) on conflict do nothing", [w.ws, m, id]);
  if (b.file) await w.tx.query("insert into core.task_markers (workspace_id, marker, task_id, filer, role, evidence) values ($1, $2, $3, $4, 'owner', $5)", [w.ws, b.file.key, id, b.file.filer, b.file.evidence ? JSON.stringify(b.file.evidence) : null]);
  const filings: FilingRef[] = b.file ? [{ key: b.file.key, filer: b.file.filer, role: "owner" }] : [];
  // The number people see, the markers a source conversation finds the task by, its labels and its filings, for subscribers that map them.
  await emit(w, "task.created", { actor: b.by, task: id, body: { number: z.coerce.number().parse(rows[0]?.number), markers, labels, filings } });
  if (routed?.decision) await notice(w, id, { body: routed.decision, by: b.by, effectKey: `routed:${id}` });
  if ((routed?.placed || routed?.blocked) && "agent" in assignee) await w.tx.query("insert into core.team_routes (workspace_id, task_id, member, blocked) values ($1, $2, $3, $4)", [w.ws, id, assignee.agent, routed.blocked === true]);
  // No member can take it: it stays on the address, quiet, and whoever asked is told (legacy parked it blocked).
  if (routed?.blocked) await tellBlocked(w, id, routed.decision ?? "");
  if (b.waiting) await emit(w, "task.waiting_owner", { actor: b.by, task: id });
  else if ("agent" in assignee && !b.quiet && !routed?.blocked) {
    const input = { sender: b.by, authority: b.authority, body: b.input?.body ?? { kind: "assigned" } };
    // A person's or an agent's task with no request in it starts nothing; its asker is told once (greetEmpty).
    const greeted = b.needsRequest === true && !b.input && !b.hold && !b.chat && (await greetEmpty(w, id));
    if (!greeted) await enqueue(w, { agent: assignee.agent, task: id, ...(b.input?.key ? { key: b.input.key } : {}), ...(b.due ? { due: b.due } : {}), ...(b.hold ? { hold: true } : {}), input });
  }
  if (b.effect) await recordEffect(w, b.effect.key, id);
  return id;
}

/**
 * The owner is told once, through the notice queue, when an agent's task first blocks on one of theirs (`task_block`, whenever the
 * edge is added): that is the moment a wait on them begins. A task the owner was already paged about (an ask's own notice is one)
 * counts as told; each task claims `owner-wait:<task>` once, so a re-block pushes nothing. An owner task merely filed under an
 * agent's task pushes nothing; the daily digest's "still waiting on you" line (notify/index.ts) counts it.
 */
export async function ownerWaitStarts(w: Pick<W, "tx" | "ws">, task: TaskId): Promise<void> {
  const { rows } = await w.tx.query(
    `select t.number, t.title from core.tasks t where t.workspace_id = $1 and t.id = $2 and t.assignee_user_id is not null and t.status in ('open', 'waiting_owner')
       and exists (select 1 from core.task_blockers b where b.workspace_id = t.workspace_id and b.blocker_id = t.id)`,
    [w.ws, task],
  );
  const t = z.object({ number: z.coerce.number(), title: z.string() }).optional().parse(rows[0]);
  if (!t || !(await claimOnce(w, `owner-wait:${task}`, "", "owner_wait"))) return;
  const paged = await w.tx.query("select 1 from events.log where workspace_id = $1 and task_id = $2 and kind = $3 and (body->>'kind' in ('alert', 'decision') or body ? 'questions') limit 1", [w.ws, task, NOTICE_EVENT]);
  if (paged.rowCount) return;
  const title = t.title.replace(/\s+/g, " ").trim().slice(0, 120);
  await recordNotice(w.tx, w.ws, { source: "core", key: `owner-wait:${task}`, actor: { kind: "system" }, task, notice: { kind: "decision", text: `Waiting on you: #${t.number} ${title}. Work is blocked until you act on it.` } });
}

// The sender's authority, loaded fresh: an agent's is that of the attempt that acted.
/** SQL over task `t`: nothing is armed to wake it (no reminder, blocker, open child task, subscription or open fact wait). A wait a module holds is not here. */
export const UNARMED = `not exists (select 1 from core.wakes k where k.workspace_id = t.workspace_id and k.task_id = t.id)
  and not exists (select 1 from core.task_blockers b where b.workspace_id = t.workspace_id and b.task_id = t.id)
  and not exists (select 1 from core.tasks c where c.workspace_id = t.workspace_id and c.parent_id = t.id and c.status not in ('done', 'cancelled'))
  and not exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id and s.task_id = t.id)
  and not exists (select 1 from core.fact_waits f where f.workspace_id = t.workspace_id and f.task_id = t.id and f.ended_at is null)`;

export async function authorityFor(w: W, actor: Actor): Promise<Authority> {
  let role: "owner" | "member" | undefined;
  let attempt: Authority = "external";
  if (actor.kind === "user") {
    const { rows } = await w.tx.query("select role from core.users where workspace_id = $1 and id = $2 and disabled_at is null", [w.ws, actor.user]);
    role = z.enum(["owner", "member"]).optional().parse(rows[0]?.role);
  } else if (actor.kind === "agent") {
    const { rows } = await w.tx.query("select authority from core.attempts where workspace_id = $1 and id = $2", [w.ws, actor.attempt]);
    attempt = Authority.optional().parse(rows[0]?.authority) ?? "external";
  }
  return authorityOf(actor, { userRole: () => role, attests: w.attests, attemptAuthority: () => attempt, scheduleAuthority: "owner" });
}

// A comment's authority comes from its verified author, never from its caller.
/** `operator`: the owner's operator (their own Claude, through the owner MCP) posted it for them; only code that knows how it came in sets it. */
export async function comment(w: W, task: TaskId, b: { body: string; by: Actor; operator?: boolean; effect?: { key: string; item: string }; due?: Date; hold?: boolean; attach?: boolean }): Promise<string> {
  if (b.effect) {
    const c = await claimEffect(w, b.effect.key, b.effect.item, "comment");
    if (!c.fresh) return c.ref;
  }
  const authority = await authorityFor(w, b.by);
  const role = b.by.kind === "user" ? await userRole(w, b.by.user) : undefined;
  const ownerPrincipal = isOwnerPrincipal(b.by, { userRole: () => role, attests: w.attests });
  // The task lock comes before the event head's, the order every attempt transaction takes; it comes before the part's too,
  // the order a parent's close takes them (the parent, then the children waiting on it).
  await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task]);
  // The owner's answer may make a filer's part. createTask takes the task-number lock and then the event head, so take
  // both before this comment's head (in the part-join order: the part lock, then the number), or a concurrent creation
  // holding the number would wait on the head this transaction holds. `created_by`'s kind and agent never change (only a
  // standing mark is dropped when a task is reassigned), so it decides safely here.
  const filed = ownerPrincipal
    ? z.object({ kind: z.string().nullable(), agent: AgentId.nullable(), assignee: AgentId.nullable() }).parse(
        (await w.tx.query("select created_by->>'kind' as kind, created_by->>'agent' as agent, assignee_agent_id as assignee from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0],
      )
    : undefined;
  if (filed?.kind === "agent" && filed.agent && !filed.assignee) {
    await onePart(w, task, filed.agent);
    // Lock the filer's open part before the number and the head: a part's own assignment or close takes its row first,
    // then the number, so waiting for the row after taking either would deadlock with it. A close or reassignment that
    // ran first has retired its pending row, so the effect below sees the new state and makes a fresh part.
    await w.tx.query(
      "select 1 from core.tasks where workspace_id = $1 and parent_id = $2 and assignee_agent_id = $3 and status not in ('done', 'cancelled') order by number limit 1 for no key update",
      [w.ws, task, filed.agent],
    );
    await w.tx.query("select pg_advisory_xact_lock(hashtext('core.tasks.number:' || $1))", [w.ws]);
  }
  // A key the owner types or pastes never becomes task or model content.
  const body = ownerPrincipal ? maskSecrets(b.body) : b.body;
  // Only a person's comment is relayed by their operator.
  const operator = b.operator === true && b.by.kind === "user";
  const { rows } = await w.tx.query(
    "insert into core.comments (workspace_id, task_id, author, authority, body, operator) values ($1, $2, $3, $4, $5, $6) returning id",
    [w.ws, task, JSON.stringify(b.by), authority, body, operator],
  );
  const id = z.string().parse(rows[0]?.id);
  // Anything said on a settled chat brings it back to the active list.
  if (!b.attach) await w.tx.query("update core.tasks set settled_at = null where workspace_id = $1 and id = $2 and settled_at is not null", [w.ws, task]);
  await emit(w, "comment.added", { actor: b.by, task, body: { comment: id }, sourceId: `comment:${id}` });
  const fromTask = b.by.kind === "agent" ? await attemptTask(w, b.by.attempt) : undefined;
  const starts = b.by.kind !== "agent" || (await startsWork(w, task, b.by.agent));
  // Only a routine's run (a check-in) wakes its own agent's other tasks: a run a comment woke never does, so nothing loops.
  const scheduled = fromTask && fromTask !== task ? (await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and created_by->>'kind' = 'schedule'", [w.ws, fromTask])).rowCount === 1 : false;
  // The work it wakes keeps the authority it was asked with: a check-in lends it none.
  const resumed = scheduled ? z.object({ created_authority: Authority }).parse((await w.tx.query("select created_authority from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0]).created_authority : undefined;
  await applyTask(w, task, { kind: "comment", id, from: b.by, ...(fromTask ? { fromTask } : {}), ...(scheduled ? { fromRoutine: true } : {}), authority: resumed === "external" ? "external" : authority, ownerPrincipal, body, ...(operator ? { operator } : {}), ...(starts ? {} : { starts: false }), ...(b.attach ? { attach: true } : {}) }, b.by, b.due, b.hold);
  if (b.effect) await recordEffect(w, b.effect.key, id);
  return id;
}

/**
 * A stalled-work check: a self-task assigned to `agent` under `parent`, due at `due`, with its own pending row so nothing
 * on the parent (owner chat) runs it early, marked `check:<task>` so it closes unrun once that task is closed. Once per
 * `key`.
 */
export function remind(
  w: W,
  o: { agent: AgentId; parent: TaskId; due: Date; note: string; key: string; item?: string; body: string; check: TaskId; by?: Actor; authority?: Authority },
): Promise<TaskId> {
  return createTask(w, {
    title: o.note.slice(0, 200),
    body: o.body,
    assignee: { agent: o.agent },
    parent: o.parent,
    due: o.due,
    markers: [`check:${o.check}`],
    by: o.by ?? { kind: "system" },
    authority: o.authority ?? "owner",
    effect: { key: o.key, item: o.item ?? o.key },
  });
}

/**
 * A timed wake (`core__remind_at`): at `due` the agent runs again on `task`, the note its run's input, from the sender
 * and with the authority that set it. Once per `key`, and once per task, agent and minute: a second wake for the same minute
 * keeps the first (and its note). Answers whether this one was armed. The scheduler's `fireWakes` delivers it.
 */
export async function wake(w: W, o: { agent: AgentId; task: TaskId; due: Date; note: string; key: string; sender: Actor; authority: Authority }): Promise<boolean> {
  const same = await w.tx.query("select 1 from core.wakes where workspace_id = $1 and task_id = $2 and agent_id = $3 and (key = $4 or date_trunc('minute', due_at) = date_trunc('minute', $5::timestamptz))", [w.ws, o.task, o.agent, o.key, o.due]);
  if (same.rowCount) return false;
  const tools = await scopeOfActor(w, o.sender);
  const ins = await w.tx.query(
    `insert into core.wakes (workspace_id, key, agent_id, task_id, due_at, sender, authority, note, tools, chat, kind)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, exists (select 1 from core.agents where workspace_id = $1 and id = $3 and chat_task = $4), 'reminder')
     on conflict (workspace_id, key) do nothing`,
    [w.ws, o.key, o.agent, o.task, o.due, JSON.stringify(o.sender), o.authority, o.note, tools],
  );
  // A wake's life is in the log (set, fired, dropped), so an audit sees whether one was armed and what became of it.
  if (ins.rowCount) await emit(w, "wake.set", { actor: o.sender, task: o.task, body: { key: o.key, agent: o.agent, due: o.due.toISOString(), kind: "reminder" } });
  return true;
}

const WakeRow = z.object({ key: z.string(), agent_id: AgentId, task_id: TaskId, sender: z.unknown(), authority: Authority, note: z.string(), tools: z.array(z.string()).nullable(), chat: z.boolean(), kind: z.enum(["reminder", "retry"]), due_at: z.date() });

/**
 * One wake due by `now`, delivered once: input on its task while the task is open and still its agent's, else dropped.
 * One wake per transaction, so the task lock is never taken after another task's enqueue holds the event head.
 */
export async function fireWake(w: W, key: string, now: Date): Promise<void> {
  const seen = await w.tx.query("select agent_id, task_id, chat from core.wakes where workspace_id = $1 and key = $2 and due_at <= $3", [w.ws, key, now]);
  const at = z.object({ agent_id: AgentId, task_id: TaskId, chat: z.boolean() }).optional().parse(seen.rows[0]);
  if (!at) return;
  // A wake set on the chat goes to the agent's chat as it is now (a rollover may have replaced the task).
  const chat = at.chat ? TaskId.nullable().parse((await w.tx.query("select chat_task from core.agents where workspace_id = $1 and id = $2", [w.ws, at.agent_id])).rows[0]?.chat_task ?? null) : null;
  const task = chat ?? at.task_id;
  // The task lock first, then the wake (the order a close or reassignment deletes it in), so neither waits on the other.
  await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task]);
  const { rows } = await w.tx.query("delete from core.wakes where workspace_id = $1 and key = $2 and due_at <= $3 returning *", [w.ws, key, now]);
  for (const r of rows.map((x) => WakeRow.parse(x))) {
    const said = { key: r.key, agent: r.agent_id, kind: r.kind };
    // `due` beside the event's own time: how late the scheduler fired it.
    await emit(w, "wake.fired", { task, body: { ...said, due: r.due_at.toISOString() } });
    const sender = ActorSchema.parse(r.sender);
    // The wake keeps the scope it was set with; `null` narrows nothing, so it is left out and the sender's scope applies.
    // A chat's target is checked like any input's: one that closed or moved since is dropped there.
    await enqueue(w, { agent: r.agent_id, task, key: `wake:${r.key}`, ...(r.tools ? { tools: r.tools } : {}), input: { sender, authority: r.authority, body: { kind: "reminder", note: r.note } } });
  }
}

async function attemptTask(w: W, attempt: string) {
  const { rows } = await w.tx.query("select task_id from core.attempts where workspace_id = $1 and id = $2", [w.ws, attempt]);
  return TaskId.optional().parse(rows[0]?.task_id);
}

async function userRole(w: W, user: UserId) {
  const { rows } = await w.tx.query("select role from core.users where workspace_id = $1 and id = $2 and disabled_at is null", [w.ws, user]);
  return z.enum(["owner", "member"]).optional().parse(rows[0]?.role);
}

export const reopen = (w: W, task: TaskId, b: { by: Actor; authority: Authority }) => applyTask(w, task, { kind: "reopen", ...b }, b.by);
/**
 * `withNote`: a note follows in the same transaction (the Board's reassignment), so the assignment's input is held for it: the note is
 * the request. `needsRequest`: an entry point handed it over, so an empty task is greeted (its asker told) and the input held until
 * someone writes the request, which runs with it. The greeting comes before the assignment's own locks (task number, then event head).
 */
export async function assign(w: W, task: TaskId, b: { to: Assignee; by: Actor; authority: Authority; withNote?: boolean; needsRequest?: boolean }) {
  const event = (to: Assignee, quiet?: true) => ({ kind: "assign" as const, to, by: b.by, authority: b.authority, ...(quiet ? { quiet } : {}) });
  let hold = b.withNote ? true : undefined;
  if (!hold && b.needsRequest && "agent" in b.to && (await greetEmpty(w, task))) hold = true;
  // A reassignment ends the router's placement (or its parking); routing to a team's address makes a new one. The routing locks
  // come before the route row's, the order the rebalance takes them in.
  // The task's own lock first: its route and its assignee change under one lock, so a concurrent assignment never leaves a stale route.
  await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task]);
  const was = z.object({ assignee_agent_id: AgentId.nullable(), assignee_user_id: UserId.nullable() }).parse(
    (await w.tx.query("select assignee_agent_id, assignee_user_id from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0],
  );
  // The task-number lock before any effect takes the event head, the order createTask takes them: a note follows this
  // assignment in the same transaction (the Board's reassignment), and its owner-reply path may make a part, which takes
  // the number lock too; holding the head while waiting for it would deadlock with a concurrent creation.
  await w.tx.query("select pg_advisory_xact_lock(hashtext('core.tasks.number:' || $1))", [w.ws]);
  const ended = () => w.tx.query("delete from core.team_routes where workspace_id = $1 and task_id = $2", [w.ws, task]);
  if (!("agent" in b.to)) {
    await ended();
    const out = await applyTask(w, task, event(b.to), b.by, undefined, hold);
    await dropStandingMark(w.tx, w.ws, task, was, out.assignee);
    return out;
  }
  // Work given to a team's address goes to one of its members.
  const t = z.object({ title: z.string(), body: z.string(), parent_id: TaskId.nullable(), chat: z.boolean() }).parse((await w.tx.query("select title, body, parent_id, chat_agent is not null as chat from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0]);
  // A chat stays with the agent it is with.
  if (t.chat) {
    await ended();
    return applyTask(w, task, event(b.to), b.by, undefined, hold);
  }
  const routed = await routeTo(w.tx, w.ws, b.to.agent, { title: t.title, body: t.body, parent: t.parent_id, task });
  await ended();
  const out = await applyTask(w, task, event({ agent: routed.agent }, routed.blocked ? true : undefined), b.by, undefined, hold);
  await dropStandingMark(w.tx, w.ws, task, was, out.assignee);
  if (routed.decision) await notice(w, task, { body: routed.decision, by: b.by, effectKey: `routed:${task}:${routed.agent}` });
  if (routed.placed || routed.blocked) await w.tx.query("insert into core.team_routes (workspace_id, task_id, member, blocked) values ($1, $2, $3, $4)", [w.ws, task, routed.agent, routed.blocked === true]);
  if (routed.blocked) await tellBlocked(w, task, routed.decision ?? "");
  return out;
}

// A routine's standing task moved to another agent, or to the owner, is theirs now: it is no longer the routine's to adopt
// or retire, so the marker goes with the move. A standing task the routine keeps (an unchanged assignee) stays marked.
async function dropStandingMark(
  tx: Pick<Tx, "query">,
  ws: WorkspaceId,
  task: TaskId,
  was: { assignee_agent_id: AgentId | null; assignee_user_id: UserId | null },
  now: Assignee,
): Promise<void> {
  const moved = "agent" in now ? was.assignee_agent_id !== now.agent || was.assignee_user_id !== null : was.assignee_user_id !== now.user || was.assignee_agent_id !== null;
  if (!moved) return;
  await tx.query(
    `update core.tasks set created_by = created_by - 'standing' where workspace_id = $1 and id = $2
       and created_by->>'kind' = 'schedule' and created_by->>'standing' = 'true'`,
    [ws, task],
  );
}

/** A task no team member can take: the requester hears it once (the agent that asked, else the settler or the owner), as legacy told its delegator. */
async function tellBlocked(w: W, task: TaskId, record: string): Promise<void> {
  const { rows } = await w.tx.query("select number, title from core.tasks where workspace_id = $1 and id = $2", [w.ws, task]);
  const number = z.coerce.number().parse(rows[0]?.number);
  const why = record.split("\n")[0]?.replace(/\*\*/g, "") ?? "No member can take this task.";
  const text = `Task #${number} is blocked: ${why.replace(/^Blocked: /, "")} Enable a member, or give it to someone else.`;
  await tellRequester(w, task, { key: `team-blocked:${task}`, item: "", title: `Team has no member for task #${number}`, body: { kind: "child.blocked", child: task, number, why: text }, notice: { kind: "alert", text }, by: { kind: "system" }, authority: "external", noticeDirectOwner: true });
}
/** SQL: task `t` was filed by module `param`'s own subscriber: a create_task effect names it, either through the input that
 *  filing put on it (the effect's own key) or through the subscription id in that key. Only the effect that inserted the task
 *  counts: it shares its transaction with the task row, so `fx.at = t.created_at`, while an effect that merely deduplicated
 *  onto another filer's task (an attached evidence key filed again as a create_task) runs later and proves no ownership.
 *  Input a module later enqueues on a task never makes the task its own; an agent's task_create may set any marker, so its
 *  tasks never count. */
export const filedByModule = (param: string) =>
  `exists (select 1 from core.effects fx
     where fx.workspace_id = t.workspace_id and fx.kind = 'create_task' and fx.ref_id = t.id::text and fx.at = t.created_at
       and (exists (select 1 from core.inputs fi where fi.workspace_id = fx.workspace_id and fi.task_id = t.id and fi.key = fx.effect_key
              and fi.body->>'kind' = 'subscriber' and fi.body->>'module' = ${param})
         -- A parked filing enqueues no input; its key still names the subscription that filed it (sub:<subscription>:<position>:<n>).
         or exists (select 1 from core.subscriptions s where s.workspace_id = fx.workspace_id and s.owner_kind = 'module' and s.module = ${param}
              and fx.effect_key like 'sub:' || s.id::text || ':%')))`;

/** The module whose own subscriber filed `task` (the create_task effect that inserted it, whose input or key names the
 *  module), or undefined. A deduplicated filing's effect runs later than the task row and names no filer. */
export async function filerModule(w: Pick<W, "tx" | "ws">, task: TaskId): Promise<string | undefined> {
  const { rows } = await w.tx.query(
    `select coalesce(fi.body->>'module', s.module) as module
     from core.effects fx
     join core.tasks t on t.workspace_id = fx.workspace_id and t.id::text = fx.ref_id
     left join core.inputs fi on fi.workspace_id = fx.workspace_id and fi.task_id = $2 and fi.key = fx.effect_key and fi.body->>'kind' = 'subscriber'
     left join core.subscriptions s on s.workspace_id = fx.workspace_id and s.owner_kind = 'module' and fx.effect_key like 'sub:' || s.id::text || ':%'
     where fx.workspace_id = $1 and fx.kind = 'create_task' and fx.ref_id = $2::text and t.id = $2 and fx.at = t.created_at
       and coalesce(fi.body->>'module', s.module) is not null
     order by fx.at, fx.effect_key limit 1`,
    [w.ws, task],
  );
  return z.string().optional().parse(rows[0]?.module ?? undefined);
}

const EARLIER_MAX = 10;
/** What a task's agents said on it (their comments and notices), with the authority and run each was said under, oldest first (the newest EARLIER_MAX). */
export async function saidOn(w: Pick<W, "tx" | "ws">, task: TaskId): Promise<{ body: string; authority: Authority; by: Actor }[]> {
  const { rows } = await w.tx.query(
    `select body, authority, author from core.comments c
     where c.workspace_id = $1 and c.task_id = $2 and c.kind in ('comment', 'notice') and c.author->>'kind' = 'agent'
       and exists (select 1 from core.attempts a where a.workspace_id = c.workspace_id and a.task_id = c.task_id and a.agent_id::text = c.author->>'agent')
     order by c.at desc, c.id desc limit ${EARLIER_MAX}`,
    [w.ws, task],
  );
  return rows.map((r) => z.object({ body: z.string(), authority: Authority, author: ActorSchema }).parse(r)).map((r) => ({ body: r.body, authority: r.authority, by: r.author })).reverse();
}
const rank = (a: Authority) => (a === "owner" ? 1 : 0);
const lowestOf = (xs: Authority[]): Authority => (xs.some((x) => rank(x) === 0) ? "external" : "owner");

/**
 * Closes a task and supersedes its live run (A7). With `effect`, a rerun of the same step changes nothing.
 * A real close (open or waiting, to done or cancelled) delivers its result once to whoever asked for it, whoever closed it.
 * `said`: the closing run's own answer and what the task's runs said before it (finish reads them before posting its reply).
 */
export async function close(w: W, task: TaskId, as: "done" | "cancelled", by: Actor, effect?: { key: string; item: string }, said?: { reply?: string; earlier: { body: string; authority: Authority; by: Actor }[] }): Promise<void> {
  if (effect && !(await claimEffect(w, effect.key, effect.item, "close")).fresh) return;
  const before = z.string().parse((await w.tx.query("select status from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task])).rows[0]?.status);
  // A closed task stays as it closed: a second close is no transition (reopen it first), so its end is said once.
  if (before === "done" || before === "cancelled") {
    if (effect) await recordEffect(w, effect.key, task);
    return;
  }
  await applyTask(w, task, { kind: "close", as }, by);
  const freed = await releaseEdges(w, task);
  const told = await deliverClose(w, task, as, by, freed, said);
  // What this close was holding up is looked at right after commit: a dependent left with nothing armed is reported, once.
  await requestUnarmed(w, [...freed.map((f) => f.task), ...(await parentOf(w, task))]);
  for (const f of freed) {
    if (f.still || f.task === told || !f.agent) continue;
    const number = z.coerce.number().parse((await w.tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0]?.number);
    // The wake carries the authority of the run that parked the task, and is keyed to this block, so a later one wakes again.
    await enqueue(w, { agent: f.agent, task: f.task, key: `unblocked:${f.task}:${task}:${f.since.toISOString()}`, input: { sender: by, authority: f.authority, body: { kind: "unblocked", last: number } } });
  }
  if (effect) await recordEffect(w, effect.key, task);
}

const parentOf = async (w: Pick<W, "tx" | "ws">, task: TaskId): Promise<TaskId[]> =>
  (await w.tx.query("select parent_id from core.tasks where workspace_id = $1 and id = $2 and parent_id is not null", [w.ws, task])).rows.map((r) => TaskId.parse(r.parent_id));

/** Asks for the unarmed check of these tasks in the transaction that may have left them so; the scheduler drains it right after commit (`work/unarmed.ts`). */
export async function requestUnarmed(w: Pick<W, "tx" | "ws">, tasks: TaskId[]): Promise<void> {
  if (tasks.length) await w.tx.query("insert into core.unarmed_checks (workspace_id, task_id) select $1, unnest($2::uuid[]) on conflict do nothing", [w.ws, tasks]);
}

/**
 * Drops every blocker `task` waits on (the settler's unblock): the results its blockers already delivered, held until the last
 * one closed, are due now. Answers how many edges went.
 */
export async function unblock(w: W, task: TaskId): Promise<number> {
  // The event head before the edges, the order a close takes them.
  await lockHead(w.tx, w.ws);
  const gone = (await w.tx.query("delete from core.task_blockers where workspace_id = $1 and task_id = $2", [w.ws, task])).rowCount ?? 0;
  const { rows } = await w.tx.query("select assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [w.ws, task]);
  const agent = AgentId.nullable().optional().parse(rows[0]?.assignee_agent_id);
  if (gone && agent) {
    await loadPending(w, agent, task);
    await w.tx.query("update core.pending set due_at = $4 where workspace_id = $1 and agent_id = $2 and task_id = $3 and due_at = $5", [w.ws, agent, task, w.now(), NEVER]);
    await applyPending(w, { agent, task }, { kind: "due", now: w.now() });
  }
  return gone;
}

type Freed = { task: TaskId; agent: AgentId | null; authority: Authority; since: Date; still: boolean };
// The close of `closed`: its own waits go, and every edge it held goes; `still` says whether that task waits on another open task.
async function releaseEdges(w: W, closed: TaskId): Promise<Freed[]> {
  await w.tx.query("delete from core.task_blockers where workspace_id = $1 and task_id = $2", [w.ws, closed]);
  const freed = await w.tx.query("delete from core.task_blockers where workspace_id = $1 and blocker_id = $2 returning task_id, authority, since", [w.ws, closed]);
  const out: Freed[] = [];
  for (const f of freed.rows.map((r) => z.object({ task_id: TaskId, authority: Authority, since: z.date() }).parse(r)).sort((a, b) => a.task_id.localeCompare(b.task_id))) {
    const { rows } = await w.tx.query(
      `select t.assignee_agent_id, t.status, exists (select 1 from core.task_blockers b where b.workspace_id = t.workspace_id and b.task_id = t.id) as still
       from core.tasks t where t.workspace_id = $1 and t.id = $2`,
      [w.ws, f.task_id],
    );
    const t = z.object({ assignee_agent_id: AgentId.nullable(), status: z.string(), still: z.boolean() }).parse(rows[0]);
    if (t.status === "done" || t.status === "cancelled") continue;
    out.push({ task: f.task_id, agent: t.assignee_agent_id, authority: f.authority, since: f.since, still: t.still });
  }
  return out;
}

/**
 * The one result of a real close, to the agent that asked for the task (never to the run that closed it from that same task). A
 * requester still blocked on other open tasks keeps it owed, not due (NEVER): its last edge, or any other wake, runs it once with
 * every result so far. It carries the lowest authority of the closer, what the task was asked with and every reply it includes, and
 * the scope those runs share. Answers the requester task it went to.
 */
async function deliverClose(w: W, task: TaskId, as: "done" | "cancelled", by: Actor, freed: Freed[], said?: { reply?: string; earlier: { body: string; authority: Authority; by: Actor }[] }): Promise<TaskId | undefined> {
  const r = await requesterOf(w, task);
  if (r.kind !== "agent") return undefined;
  if (by.kind === "agent" && (await attemptTask(w, by.attempt)) === r.task) return undefined;
  const words = said ?? { earlier: await saidOn(w, task) };
  const t = z.object({ number: z.coerce.number(), created_authority: Authority }).parse((await w.tx.query("select number, created_authority from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0]);
  const edge = freed.find((f) => f.task === r.task);
  // Held while the requester waits on any other open task, whether or not this child was one of its blockers.
  const blocked = edge?.still || (await w.tx.query("select 1 from core.task_blockers where workspace_id = $1 and task_id = $2 limit 1", [w.ws, r.task])).rowCount;
  const authority = lowestOf([await authorityFor(w, by), t.created_authority, ...words.earlier.map((e) => e.authority), ...(edge ? [edge.authority] : [])]);
  const scopes = (await Promise.all([by, ...words.earlier.map((e) => e.by)].map((a) => scopeOfActor(w, a)))).filter((x): x is string[] => x !== null);
  const tools = scopes.length ? scopes.reduce((a, b) => a.filter((x) => b.includes(x))) : undefined;
  const closedAt = z.date().parse((await w.tx.query("select closed_at from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0]?.closed_at);
  const body = { kind: "child.done", child: task, number: t.number, status: as, ...(words.reply ? { reply: words.reply } : {}), ...(words.earlier.length ? { earlier: words.earlier.map((e) => e.body) } : {}) };
  await enqueue(w, { agent: r.agent, task: r.task, key: `closed:${task}:${closedAt.toISOString()}`, ...(blocked ? { due: NEVER } : {}), ...(tools ? { tools } : {}), input: { sender: by, authority, body } });
  return r.task;
}

// A labelled agent line that wakes no one: it never goes through the task reducer (which could enqueue the assignee,
// answer a reply wait or reopen the task) and appends no event (which a wildcard subscription would turn into input).
export async function notice(w: W, task: TaskId, b: { body: string; by: Actor; effectKey: string; item?: string }): Promise<boolean> {
  if (!(await claimEffect(w, b.effectKey, b.item ?? "", "notice")).fresh) return false;
  const authority = await authorityFor(w, b.by);
  const { rows } = await w.tx.query(
    "insert into core.comments (workspace_id, task_id, author, authority, body, kind) values ($1, $2, $3, $4, $5, 'notice') returning id",
    [w.ws, task, JSON.stringify(b.by), authority, b.body],
  );
  await recordEffect(w, b.effectKey, z.string().parse(rows[0]?.id));
  return true;
}
export const waitOn = (w: W, task: TaskId, on: WaitOn) => applyTask(w, task, { kind: "wait", on });

// Whose agent comments start work (the legacy dispatcher's asker rule): the task's own assignee (its words are its output), the agent
// that asked for the task, and a fleet overseer: the settler, or the lead nobody manages that others report to. Any other agent's
// comment starts nothing (`redirectNote` tells it whom to ask).
export async function startsWork(w: Pick<W, "tx" | "ws">, task: TaskId, agent: AgentId): Promise<boolean> {
  const { rows } = await w.tx.query(
    `select coalesce(t.assignee_agent_id::text = $3::text, false) or (t.created_by->>'kind' = 'agent' and t.created_by->>'agent' = $3::text)
         or exists (select 1 from core.agents a where a.workspace_id = t.workspace_id and a.id::text = $3::text and a.enabled
              and (a.settler or (a.reports_to is null and exists (select 1 from core.agents r where r.workspace_id = a.workspace_id and r.reports_to = a.id)))) as ok
     from core.tasks t where t.workspace_id = $1 and t.id = $2`,
    [w.ws, task, agent],
  );
  return z.boolean().parse(rows[0]?.ok);
}

export const redirectNote = (number: number, asker: string | null) =>
  `Not read as a request: only ${asker ? `${asker} (who asked for it)` : "the owner"} or a fleet overseer start work on #${number}. Ask ${asker ? "them" : "the owner"} to pass it on if it should change the work.`;

const HIDDEN = /<!--[\s\S]*?-->/g;

/**
 * A task whose agent was handed it by an entry point with no request (no description, and nothing said on it since: the first word anyone
 * writes there is the request) starts nothing: the owner's task gets one "what would you like me to do" note, and an agent's
 * task tells its asker once. Answers whether it greeted. Chats, schedules and modules' tasks are not people's or agents' own.
 */
async function greetEmpty(w: W, task: TaskId): Promise<boolean> {
  const { rows } = await w.tx.query(
    `select t.number, t.title, t.body, t.created_by from core.tasks t
     where t.workspace_id = $1 and t.id = $2 and t.chat_agent is null and t.created_by->>'kind' in ('user', 'agent')
       and not exists (select 1 from core.comments c where c.workspace_id = t.workspace_id and c.task_id = t.id and c.kind = 'comment')`,
    [w.ws, task],
  );
  const t = z.object({ number: z.coerce.number(), title: z.string(), body: z.string(), created_by: ActorSchema }).optional().parse(rows[0]);
  if (!t || t.body.replace(HIDDEN, "").trim()) return false;
  const key = `greet:${task}`;
  if (!(await claimEffect(w, key, key, "greeting")).fresh) return true;
  const text = `**#${t.number} has no request:** "${t.title}" reached its agent with an empty description, so nothing has started. Write what to do as a comment on #${t.number}, or cancel it.`;
  const route = t.created_by.kind === "agent" ? await requesterOf(w, task, { told: true }) : undefined;
  // An agent's task tells the agent (or the settler) that asked; the owner's, and one nobody can be told of, is noted where it stands.
  if (route && route.kind !== "owner") {
    // Sent as the agent that made the task, so the follow-up keeps the recipe scope of the run that made it.
    await tellRequester(w, task, { key, item: key, title: `#${t.number} has no request: ${t.title}`.slice(0, 200), body: { kind: "no_request", child: task, number: t.number, text }, notice: { kind: "decision", text }, by: t.created_by, authority: await authorityFor(w, t.created_by), noticeDirectOwner: false });
  } else await notice(w, task, { body: t.created_by.kind === "agent" ? text : "Ready. What would you like me to do? (Or write it in the task description.)", by: { kind: "system" }, effectKey: `${key}:note`, item: key });
  await recordEffect(w, key, task);
  return true;
}

// The write record's view of the task lifecycle: a decision or delivery wait is A2 on the run and a task wait; its end is A3.
export function taskWaits(deps: WorkDeps): Omit<TaskWaits, "arm" | "end" | "retire"> {
  const at = (tx: Tx, ws: WorkspaceId): W => ({ ...deps, tx, ws });
  return {
    async wait(tx, ws, task, on) {
      await tx.query("update core.attempts set waiting = $3 where workspace_id = $1 and id = $2 and state = 'running'", [ws, on.run, JSON.stringify({ kind: on.kind, name: on.wait })]);
      await waitOn(at(tx, ws), task, on);
    },
    async resumed(tx, ws, task, wait, payload, by) {
      const { rows } = await tx.query("select waiting_on from core.tasks where workspace_id = $1 and id = $2", [ws, task]);
      const on = WaitOnRow.nullable().parse(rows[0]?.waiting_on ?? null);
      if (!on || on.wait !== wait || on.kind === "reply") return;
      const w = at(tx, ws);
      if (on.run !== undefined) await tx.query("update core.attempts set waiting = null where workspace_id = $1 and id = $2 and state = 'running'", [ws, on.run]);
      // A detached wait's end is new input for the self-task's agent: the owner's word on the write it holds.
      const ended = Ended.parse(payload);
      const body = on.kind === "delivery" ? { kind: "delivery.resolved", write: on.write, outcome: ended.outcome } : { kind: "decision.made", write: on.write, decision: ended.decision };
      const detached = on.run === undefined && by ? { sender: by, authority: await authorityFor(w, by), body } : undefined;
      await applyTask(w, task, { kind: on.kind === "decision" ? "decided" : "delivery_resolved", payload, ...(detached ? { detached } : {}) }, by);
    },
    async hold(tx, ws, task, wait) {
      await waitOn(at(tx, ws), task, wait);
    },
    // A self-task under `parent`, already waiting on the owner for a write made elsewhere; once per effect key.
    async detach(tx, ws, o) {
      const w = at(tx, ws);
      const id = await createTask(w, { title: o.title, ...(o.body === undefined ? {} : { body: o.body }), assignee: { agent: o.agent }, parent: o.parent, by: o.by, authority: o.authority, effect: { key: o.effectKey, item: o.item }, waiting: o.wait });
      const { rows } = await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ws, id]);
      return { task: id, number: z.coerce.number().parse(rows[0]?.number) };
    },
    async report(tx, ws, task, o) {
      await notice(at(tx, ws), task, { body: o.body, by: o.by, effectKey: o.key, item: o.key });
    },
  };
}
const Ended = z.object({ outcome: z.enum(["delivered", "failed"]).optional(), decision: z.enum(["approve", "reject", "expired"]).optional() });

// P5: the owner, or the requester's attempt, asks a failed item to run again after its backoff.
export const retry = (w: W, agent: AgentId, task: TaskId, by: Actor) => applyPending(w, { agent, task }, { kind: "retry", now: w.now() }, { actor: by });

// `module`: the module whose agent this is, given only by the kernel installing that module's agents (its `calls.as`).
// `enabled: false` creates an agent that never runs: the importer's retired legacy agent, kept so its history keeps its assignee.
export async function createAgent(w: Pick<W, "tx" | "ws">, b: { key: string; name: string; model: string; reportsTo?: AgentId; settler?: boolean; module?: string; enabled?: boolean }): Promise<AgentId> {
  const { rows } = await w.tx.query(
    "insert into core.agents (workspace_id, key, name, model, reports_to, settler, module, enabled) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id",
    [w.ws, b.key, b.name, b.model, b.reportsTo ?? null, b.settler ?? false, b.module ?? null, b.enabled ?? true],
  );
  return AgentId.parse(rows[0]?.id);
}

export async function grant(w: W, agent: AgentId, connection: string, tool: string) {
  await w.tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4) on conflict do nothing", [w.ws, agent, connection, tool]);
}

export type HistoricalAttachment = { ref: string; name: string; mime: string; bytes: Uint8Array; sha256: string };
export type HistoricalComment = { ref: string; body: string; by: Actor; authority: Authority; at: Date; attachments?: HistoricalAttachment[] };
/** One finished or standing legacy task as history (E8-5). A legacy owner wait arrives as `waiting_owner` with its question. */
export type HistoricalTask = {
  number: number;
  title: string;
  body: string;
  parent?: TaskId;
  project?: string;
  assignee: Assignee;
  createdBy: Actor;
  createdAuthority: Authority;
  createdAt: Date;
  updatedAt: Date;
  comments: HistoricalComment[];
  attachments?: HistoricalAttachment[];
  // An owner chat with this agent, and when the owner settled it.
  chat?: AgentId;
  settledAt?: Date;
} & ({ status: "open" | "done" | "cancelled" } | { status: "waiting_owner"; waitingOn: { kind: "reply"; requester: Actor; question: string; at: Date } });

/**
 * Inserts a legacy task with its number, status, author, times, thread and attachments, as history: no event, input,
 * pending row or spawn, and no task transition, so nothing here wakes an agent, reopens a task or supersedes a run. A
 * legacy owner wait becomes a run-less reply wait on the owner (E8-6) and its question the asker's comment, as a live ask
 * posts it. Returns the new ids of the task and of every comment and attachment by the caller's `ref`.
 */
export async function importHistory(tx: Tx, ws: WorkspaceId, h: HistoricalTask): Promise<{ task: TaskId; refs: Record<string, string> }> {
  const waiting: WaitOn | null = h.status === "waiting_owner" ? { kind: "reply", wait: `import:reply:${h.number}`, requester: { kind: "owner" } } : null;
  await tx.query("select pg_advisory_xact_lock(hashtext('core.tasks.number:' || $1))", [ws]);
  const { rows } = await tx.query(
    `insert into core.tasks (workspace_id, number, title, body, project_id, parent_id, assignee_agent_id, assignee_user_id, created_by, created_authority, status, waiting_on, created_at, updated_at, chat_agent, settled_at, closed_at)
     values ($1, $2, $3, $4, (select id from core.projects where workspace_id = $1 and name = $5), $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, case when $11 in ('done', 'cancelled') then $14::timestamptz end)
     returning id`,
    [
      ws,
      h.number,
      h.title,
      h.body,
      h.project ?? null,
      h.parent ?? null,
      "agent" in h.assignee ? h.assignee.agent : null,
      "user" in h.assignee ? h.assignee.user : null,
      JSON.stringify(h.createdBy),
      h.createdAuthority,
      h.status,
      waiting ? JSON.stringify(waiting) : null,
      h.createdAt,
      h.updatedAt,
      h.chat ?? null,
      h.chat ? (h.settledAt ?? null) : null,
    ],
  );
  const task = TaskId.parse(rows[0]?.id);
  const refs: Record<string, string> = {};
  const put = async (a: HistoricalAttachment, comment: string | null) => {
    const { rows } = await tx.query(
      "insert into core.attachments (workspace_id, task_id, comment_id, name, mime, bytes, sha256) values ($1, $2, $3, $4, $5, $6, $7) returning id",
      [ws, task, comment, a.name, a.mime, Buffer.from(a.bytes), a.sha256],
    );
    refs[a.ref] = z.string().parse(rows[0]?.id);
  };
  for (const a of h.attachments ?? []) await put(a, null);
  const question: HistoricalComment[] = h.status === "waiting_owner" ? [{ ref: `question:${h.number}`, body: h.waitingOn.question, by: h.waitingOn.requester, authority: "external", at: h.waitingOn.at }] : [];
  // One insert for the whole thread, ids made here so each comment's attachments can name it.
  const thread = [...h.comments, ...question].map((c) => ({ ...c, id: randomUUID() }));
  await tx.query(
    `insert into core.comments (workspace_id, task_id, id, author, authority, body, at)
     select $1, $2, * from unnest($3::uuid[], $4::jsonb[], $5::text[], $6::text[], $7::timestamptz[])`,
    [ws, task, thread.map((c) => c.id), thread.map((c) => JSON.stringify(c.by)), thread.map((c) => c.authority), thread.map((c) => c.body), thread.map((c) => c.at)],
  );
  for (const c of thread) {
    refs[c.ref] = c.id;
    for (const a of c.attachments ?? []) await put(a, c.id);
  }
  // The search indexer follows events, and an import emits none: name the workspace so its next pass scans it again.
  await tx.query("select pg_notify('task-search', $1)", [ws]);
  return { task, refs };
}

// A file on a task, kept in Postgres (at most 25 MB, the column's check).
export async function attach(w: Pick<W, "tx" | "ws">, task: TaskId, b: { name: string; mime: string; bytes: Buffer; by: Actor }): Promise<string> {
  const { rows } = await w.tx.query(
    "insert into core.attachments (workspace_id, task_id, name, mime, bytes, sha256) values ($1, $2, $3, $4, $5, $6) returning id",
    [w.ws, task, b.name, b.mime, b.bytes, createHash("sha256").update(b.bytes).digest("hex")],
  );
  const id = z.string().parse(rows[0]?.id);
  await emit(w, "attachment.added", { actor: b.by, task, body: { attachment: id }, sourceId: `attachment:${id}` });
  return id;
}

// A recurring task: the schedule files its agent (the task's own, or `agent` for an owner's task an agent runs) a copy of
// the template (with the task's tools and the authority it was made with) on its cron, and the task points at it. The
// first slot is found the way the scheduler finds each next one.
export async function recur(w: W, task: TaskId, b: { cron: string; tz: string; by: Actor; agent?: AgentId }): Promise<string | Refusal> {
  const { rows } = await w.tx.query("select number, title, body, assignee_agent_id, schedule_id, tools, created_authority from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task]);
  const t = z.object({ number: z.coerce.number(), title: z.string(), body: z.string(), assignee_agent_id: AgentId.nullable(), schedule_id: z.string().nullable(), tools: z.array(z.string()).nullable(), created_authority: Authority }).parse(rows[0]);
  const agent = b.agent ?? t.assignee_agent_id;
  if (!agent) throw new Error("recur: only a task an agent runs repeats");
  if (t.schedule_id) return t.schedule_id;
  const next = nextSlot(b.cron, b.tz, w.now());
  if (next.getTime() === NEVER.getTime()) return refuse("invalid", "that schedule never runs");
  // Each run names its definition, whose later comments change what the runs do.
  const template = { title: t.title, body: `Definition: task #${t.number}.\n\n${t.body}`, authority: t.created_authority, ...(t.tools ? { tools: t.tools } : {}) };
  const made = await w.tx.query("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, $3, $4, $5, $6) returning id", [w.ws, agent, JSON.stringify(template), b.cron, b.tz, next]);
  const id = z.string().parse(made.rows[0]?.id);
  await w.tx.query("update core.tasks set schedule_id = $3 where workspace_id = $1 and id = $2", [w.ws, task, id]);
  await emit(w, "task.recurring", { actor: b.by, task, body: { schedule: id } });
  return id;
}

/**
 * Ends the schedule a task made for itself (`recur`): only the definition task's own, whose template names its number, so a copy
 * the schedule filed (it carries the same `schedule_id`) and a module's routine (it has a key) are never stopped here.
 * Answers whether a schedule ended.
 */
export async function stopRecurring(w: W, task: TaskId, by: Actor): Promise<boolean> {
  const gone = await w.tx.query(
    `delete from core.schedules s using core.tasks t where s.workspace_id = $1 and s.id = t.schedule_id and s.key is null and t.workspace_id = s.workspace_id and t.id = $2
       and s.task_template->>'body' like 'Definition: task #' || t.number || E'.\n%' returning s.id`,
    [w.ws, task],
  );
  if (!gone.rows[0]) return false;
  await emit(w, "task.recurring_stopped", { actor: by, task, body: { schedule: z.string().parse(gone.rows[0].id) } });
  return true;
}

/**
 * The task already carrying `key` as a filing, under the numbering lock (the caller holds it): open, or in any status with
 * `closed`. Plain markers never match: only a filing row proves the key.
 */
// `filer`: only that producer's own filing counts (a key another module wrote never stands in for this one's).
export async function filed(w: Pick<W, "tx" | "ws">, d: { key: string; closed: boolean; filer?: string }): Promise<{ id: TaskId; number: number; status: string } | undefined> {
  const { rows } = await w.tx.query(
    `select t.id, t.number, t.status from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.marker = $2 and m.filer is not null and ($4::text is null or m.filer = $4) and ($3::boolean or t.status not in ('done', 'cancelled'))
     order by t.number desc limit 1`,
    [w.ws, d.key, d.closed, d.filer ?? null],
  );
  const r = rows[0];
  return r ? { id: TaskId.parse(r.id), number: z.coerce.number().parse(r.number), status: z.string().parse(r.status) } : undefined;
}

/**
 * A second filing on the open task carrying the filing `onto` (a second origin of the same obligation, or an adoption): `role`
 * 'evidence' grants nothing; 'owner' only for a module the caller let close the task's label. Once per key: a task already
 * carrying `file.key` comes back. The caller holds the task's row lock (taken before the event head).
 */
export async function attachFiling(w: W, onto: string, file: Filing & { role: "owner" | "evidence" }, by: Actor): Promise<TaskId | Refusal> {
  await lockNumbering(w.tx, w.ws);
  const prior = await filed(w, { key: file.key, closed: true, filer: file.filer });
  if (prior) return prior.id;
  const target = await filed(w, { key: onto, closed: false });
  if (!target) return refuse("not_found", `no open task carries the filing ${onto}`);
  // One row per marker on a task: the same string there already (another producer's filing, or a plain marker) is a collision.
  if ((await w.tx.query("select 1 from core.task_markers where workspace_id = $1 and marker = $2 and task_id = $3", [w.ws, file.key, target.id])).rowCount) {
    return refuse("conflict", `task #${target.number} already carries ${file.key}`);
  }
  await w.tx.query("insert into core.task_markers (workspace_id, marker, task_id, filer, role, evidence) values ($1, $2, $3, $4, $5, $6)", [w.ws, file.key, target.id, file.filer, file.role, file.evidence ? JSON.stringify(file.evidence) : null]);
  await emit(w, "task.filed", { actor: by, task: target.id, body: { number: target.number, ...(await filingFacts(w, target.id)) } });
  return target.id;
}

/**
 * An owner filing on an open task that carries none of the module's own (an adoption: a task a plain agent made, which a module
 * that closes its label now follows). The caller holds the task's row lock (taken before the event head); here: the task is open,
 * carries a label the module closes (`closes`) and has no filing of the module yet. Once per key: a task already carrying `file.key` comes back.
 */
export async function attachFilingToTask(w: W, task: TaskId, file: Filing, by: Actor, closes: readonly string[]): Promise<TaskId | Refusal> {
  await lockNumbering(w.tx, w.ws);
  const prior = await filed(w, { key: file.key, closed: true, filer: file.filer });
  if (prior) return prior.id;
  const { rows } = await w.tx.query("select number, status, labels && $3::text[] as closable from core.tasks where workspace_id = $1 and id = $2", [w.ws, task, [...closes]]);
  const t = rows[0];
  if (!t) return refuse("not_found", `no task ${task}`);
  if (t.status !== "open" && t.status !== "waiting_owner") return refuse("conflict", `task #${String(t.number)} is ${String(t.status)}: only an open task is adopted`);
  if (t.closable !== true) return refuse("conflict", `task #${String(t.number)} carries no label this module closes`);
  if ((await w.tx.query("select 1 from core.task_markers where workspace_id = $1 and task_id = $2 and filer = $3", [w.ws, task, file.filer])).rowCount) return refuse("conflict", `task #${String(t.number)} already carries a filing of ${file.filer}`);
  if ((await w.tx.query("select 1 from core.task_markers where workspace_id = $1 and marker = $2 and task_id = $3", [w.ws, file.key, task])).rowCount) return refuse("conflict", `task #${String(t.number)} already carries ${file.key}`);
  await w.tx.query("insert into core.task_markers (workspace_id, marker, task_id, filer, role, evidence) values ($1, $2, $3, $4, 'owner', $5)", [w.ws, file.key, task, file.filer, file.evidence ? JSON.stringify(file.evidence) : null]);
  await emit(w, "task.filed", { actor: by, task, body: { number: Number(t.number), ...(await filingFacts(w, task)) } });
  return task;
}

/** A filing key as legacy stored it (`<!-- source:<key> -->`): one `source:` prefix, however many the caller wrote. */
export const filingKey = (marker: string) => `source:${marker.trim().replace(/^(source:)+/, "")}`;

/**
 * An agent's idempotent filing (legacy task_create's `marker`): under the task-numbering lock, the task already carrying
 * `marker` (else one of `related`), open or, with `closed`, in any status. A match through a related marker records `marker`
 * on it when the same agent filed it; otherwise `recorded` is false, so the caller can say the new marker is not on it.
 */
export async function priorFiling(w: W, d: { marker: string; related: string[]; closed: boolean }, by: Actor): Promise<{ id: TaskId; number: number; status: string; recorded: boolean } | undefined> {
  await lockNumbering(w.tx, w.ws);
  const marker = filingKey(d.marker);
  const { rows } = await w.tx.query(
    `select t.id, t.number, t.status, t.created_by, m.marker from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.marker = any($2) and ($3::boolean or t.status not in ('done', 'cancelled'))
     order by (m.marker = $4) desc, t.number desc limit 1`,
    [w.ws, [marker, ...d.related.map(filingKey)], d.closed, marker],
  );
  const found = rows[0];
  if (!found) return undefined;
  const id = TaskId.parse(found.id);
  const filer = ActorSchema.parse(found.created_by);
  let recorded = found.marker === marker;
  if (!recorded && by.kind === "agent" && filer.kind === "agent" && filer.agent === by.agent) {
    await w.tx.query("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3) on conflict do nothing", [w.ws, marker, id]);
    recorded = true;
  }
  return { id, number: z.coerce.number().parse(found.number), status: z.string().parse(found.status), recorded };
}

// Tells the requester once per key: the requesting agent gets keyed input, the settler its own keyed task. The owner gets
// a notice when it is the last resort, or when it asked directly and the caller says so (a failure, not a question); a
// failure an agent requester handles never pages the owner.
export async function tellRequester(
  w: W,
  task: TaskId,
  // `notice`: what the owner reads when the notice reaches them (the `notice.owner` body's kind and text).
  // `ownerNever`: the owner is never noticed, even as the last-resort requester (a refusal is no page).
  // `ownerCall`: a question's (questionRoute): false sends one that is no owner call to the settler, never the owner.
  // `ownerDecision`: the Steward marked the task so a question with no `owner` class on it is the owner's.
  // `answer`: a child's result (a failure included) goes to whoever asked, as a finished child's answer does (requesterOf `told`).
  o: { key: string; item: string; title: string; body: Record<string, unknown>; notice: { kind: "decision" | "alert"; text: string; subject?: string }; by: Actor; authority: Authority; noticeDirectOwner: boolean; ownerNever?: boolean; ownerCall?: boolean; ownerDecision?: boolean; answer?: boolean },
): Promise<Requester> {
  const r = await requesterOf(w, task, { told: !o.answer, ...(o.ownerCall === undefined ? {} : { ownerCall: o.ownerCall }), ...(o.ownerDecision === true ? { ownerDecision: true } : {}) });
  const input = { sender: o.by, authority: o.authority, body: o.body };
  switch (r.kind) {
    case "agent":
      await enqueue(w, { agent: r.agent, task: r.task, key: o.key, input });
      return r;
    case "settler": {
      // Filed by the core, not by the run it tells about: the settler works it with its own tools, never inside that run's
      // recipe scope.
      const settle = await createTask(w, {
        title: o.title,
        assignee: { agent: r.agent },
        by: { kind: "system" },
        authority: o.authority,
        effect: { key: `settle:${task}:${o.key}`, item: o.item },
        input: { key: o.key, body: o.body },
      });
      return { kind: "agent", agent: r.agent, task: settle };
    }
    case "owner":
      if (!o.ownerNever && (o.noticeDirectOwner || r.fallthrough)) await recordNotice(w.tx, w.ws, { source: "core", key: `requester:${o.key}`, actor: o.by, task, notice: o.notice });
      return { kind: "owner" };
    default: {
      const never: never = r;
      return never;
    }
  }
}
