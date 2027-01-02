import { z } from "zod";
import { lockHead } from "../events/index.ts";
import { isBound, OPEN_TASK, TaskId, type AgentId, type AnswerVerdict, type WorkspaceId } from "../kinds/index.ts";
import { policyFor, recordDecision } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { AskSeams } from "../writes/index.ts";
import { gateVerdict, isOpenTask, NO_EFFECT, replyReservation, type GateField } from "./decide.ts";

// One reply and one consequential action per ask, each owned by the effect key of the write that makes it, and settled by that
// write's terminal move in the same transaction. Reservations and closes take the workspace event head before the ask row;
// terminal write moves append their event first, so every ask lock takes the same order and competing senders serialize on it.

type Reservation = "owned" | "lost";
type ActionClaim = { capability: string; version: number; resource: string; transition: string; argsDigest: string };

/** How long a reservation may stand with no write recorded under its key before another sender may take it. */
const REPLY_LEASE_MS = 15 * 60_000;

const ASK_SOURCE = /^core:ask:([0-9a-f-]{36})(?::[0-9a-f-]{36})?$/;

const AskRow = z.object({ state: z.enum(["open", "reserved", "sent", "unknown", "dropped"]), holds: z.string().nullable(), reserved_at: z.date().nullable(), holder: z.string().nullable(), holder_live: z.boolean(), mine: z.string().nullable(), gated: z.boolean(), now: z.date() });

/**
 * `open → reserved` for this write's effect key, in the transaction recording the reply's intent and again at every leg's claim:
 * its own key (a retry or replay) keeps it, another sender's live reservation refuses it. A gated reply about to be claimed reads
 * the thread again: a person who answered since its gate passed drops the ask, and the reply with it.
 */
async function reserveReply(tx: Tx, ws: WorkspaceId, ask: string, effect: string): Promise<Reservation> {
  await lockHead(tx, ws);
  const { rows } = await tx.query(
    `select a.reply_state as state, a.reply_effect as holds, a.reserved_at, h.state as holder, coalesce(ha.state = 'running', true) as holder_live, m.state as mine,
            coalesce(m.state = 'intent' and m.rules->>'gated' = 'true', false) as gated, now() as now
       from core.asks a
       left join core.writes h on h.workspace_id = a.workspace_id and h.effect_key = a.reply_effect
       left join core.attempts ha on ha.workspace_id = h.workspace_id and ha.id = h.attempt_id
       left join core.writes m on m.workspace_id = a.workspace_id and m.effect_key = $3
      where a.workspace_id = $1 and a.id = $2 for update of a`,
    [ws, ask, effect],
  );
  if (!rows[0]) throw new Error(`ask ${ask} is missing`);
  const f = AskRow.parse(rows[0]);
  const r = replyReservation({ state: f.state, holds: f.holds, reservedAt: f.reserved_at, holder: f.holder, holderLive: f.holder_live, mine: f.mine }, effect, f.now, REPLY_LEASE_MS);
  if (r === "lost") return "lost";
  if (f.gated && f.state !== "sent" && f.state !== "unknown") {
    const thread = await threadSince(tx, ws, ask);
    // Answered since the gate passed: the ask is settled. Unreadable now: held back, the ask stays as it is.
    if (thread === "answered") await tx.query("update core.asks set reply_state = 'dropped' where workspace_id = $1 and id = $2", [ws, ask]);
    if (thread !== "quiet") return "lost";
  }
  if (r === "take") await tx.query("update core.asks set reply_state = 'reserved', reply_effect = $3, reserved_at = now() where workspace_id = $1 and id = $2", [ws, ask, effect]);
  return "owned";
}

/** The ask's one consequential action, owned by this effect key; a replay with the same key and digest reuses it, anything else is refused. */
async function reserveAction(tx: Tx, ws: WorkspaceId, ask: string, effect: string, action: ActionClaim): Promise<Reservation> {
  await lockHead(tx, ws);
  const ins = await tx.query(
    `insert into core.request_actions (workspace_id, ask_id, effect_key, capability, version, resource, transition, args_digest)
     values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (workspace_id, ask_id) do nothing returning id`,
    [ws, ask, effect, action.capability, action.version, action.resource, action.transition, action.argsDigest],
  );
  if (ins.rowCount) return "owned";
  const { rows } = await tx.query("select effect_key, args_digest from core.request_actions where workspace_id = $1 and ask_id = $2", [ws, ask]);
  return rows[0]?.effect_key === effect && rows[0]?.args_digest === action.argsDigest ? "owned" : "lost";
}

/**
 * A write's terminal move settles its ask in the same transaction: its reply (delivered → sent, proven no effect → open, unknown →
 * unknown, never sent again) when it holds the reservation, and its action when it owns one.
 */
async function settleAskOfWrite(tx: Tx, ws: WorkspaceId, write: { id: string; state: string }): Promise<void> {
  if (write.state !== "delivered" && write.state !== "unknown" && !NO_EFFECT.includes(write.state)) return;
  const { rows } = await tx.query("select ask_id, effect_key, task_id from core.writes where workspace_id = $1 and id = $2 and ask_id is not null", [ws, write.id]);
  const w = z.object({ ask_id: z.uuid(), effect_key: z.string(), task_id: TaskId.nullable() }).optional().parse(rows[0]);
  if (!w) return;
  const reply = write.state === "delivered" ? "sent" : write.state === "unknown" ? "unknown" : "open";
  await tx.query(
    `update core.asks set reply_state = $4, reply_effect = case when $4 = 'open' then null else reply_effect end, reserved_at = case when $4 = 'open' then null else reserved_at end
     where workspace_id = $1 and id = $2 and reply_effect = $3 and reply_state in ('reserved', 'unknown')`,
    [ws, w.ask_id, w.effect_key, reply],
  );
  if (reply === "open" && w.task_id !== null) {
    const closed = await tx.query(`select 1 from core.tasks where workspace_id = $1 and id = $2 and not ${OPEN_TASK()}`, [ws, w.task_id]);
    if (closed.rowCount && !(await openTaskReferences(tx, ws, w.ask_id, w.task_id))) {
      await tx.query("update core.asks set reply_state = 'dropped' where workspace_id = $1 and id = $2 and reply_state = 'open'", [ws, w.ask_id]);
    }
  }
  const action = write.state === "delivered" ? "done" : write.state === "unknown" ? "unknown" : "failed";
  await tx.query("update core.request_actions set state = $4 where workspace_id = $1 and ask_id = $2 and effect_key = $3 and state in ('reserved', 'unknown')", [ws, w.ask_id, w.effect_key, action]);
}

/** The seams the write record calls (`WriteDeps.asks`). */
export const askSeams: AskSeams = { reserveReply, reserveAction, settleAskOfWrite };

const Logged = z.object({
  connection: z.string(),
  body: z.looseObject({ id: z.string().optional(), object: z.string().optional(), ns: z.string().optional(), account: z.string().optional(), resource: z.string().optional(), thread: z.string().optional(), data: z.looseObject({ thread: z.unknown().optional() }).optional(), addressing: z.looseObject({ conversation: z.string().nullable().optional() }).optional() }),
});

/**
 * Whether a person other than the asker posted in the ask's conversation since the ask: in its thread (or the thread its message
 * started: a source names a thread by its root's id, or by the id's last part, as Slack's ts and Telegram's message id; a source's
 * own thread may sit in `data.thread`), or, in a direct conversation, anywhere in it, threaded or not. The owner counts; bots, deletions, edits of
 * earlier messages (a revision) and the asker do not. `unknown` when the ask's own event is no longer in the log.
 */
async function threadSince(db: Pick<Tx, "query">, ws: WorkspaceId, ask: string): Promise<"quiet" | "answered" | "unknown"> {
  const { rows } = await db.query(
    `select a.first_position, a.principal->'subject'->>'id' as asker, l.actor->>'connection' as connection, l.body
       from core.asks a left join events.log l on l.workspace_id = a.workspace_id and l.position = a.first_position
      where a.workspace_id = $1 and a.id = $2`,
    [ws, ask],
  );
  const r = rows[0];
  if (!r) throw new Error(`ask ${ask} is missing`);
  const e = Logged.safeParse({ connection: r.connection, body: r.body });
  if (!e.success || e.data.body.resource === undefined) return "unknown";
  const b = e.data.body;
  const own = b.thread ?? (typeof b.data?.thread === "string" || typeof b.data?.thread === "number" ? String(b.data.thread) : undefined);
  const roots = [own, b.id, b.object, b.id?.slice(b.id.lastIndexOf(":") + 1)].filter((x): x is string => typeof x === "string" && x !== "");
  const direct = b.addressing?.conversation === "direct";
  const { rowCount } = await db.query(
    `select 1 from events.log l
      where l.workspace_id = $1 and l.position > $2 and l.kind = 'message' and l.actor->>'kind' = 'connector' and l.actor->>'connection' = $3
        and coalesce(l.body->>'ns', l.body->>'account', '') = $4 and l.body->>'resource' = $5
        and (coalesce(l.body->>'thread', l.body->'data'->>'thread') = any($6::text[]) or $7::boolean)
        and coalesce(l.body->>'bot', 'false') <> 'true' and coalesce(l.body->>'deleted', 'false') <> 'true' and not l.body ? 'revision'
        and coalesce(l.body->>'author', '') <> $8
      limit 1`,
    [ws, String(r.first_position), e.data.connection, b.ns ?? b.account ?? "", b.resource, roots, direct, String(r.asker ?? "")],
  );
  return rowCount ? "answered" : "quiet";
}

/** The digest's re-check of an unanswered ask's line (`core:ask:<id>`): dropped once the ask has a reply, someone answered it, or its task is no longer open. */
// The notifier's held-notice re-check (`HeldReview`), by shape: the notifier imports work, so work does not import it.
type Review = (n: { subject: string | null; source: string; text: string }, context: { id: string; stale: boolean }) => Promise<{ text: string } | { drop: true } | undefined>;
export function askReview(store: Store, ws: WorkspaceId): Review {
  return async (n, context) => {
    const id = ASK_SOURCE.exec(n.source)?.[1];
    if (!id) return undefined;
    const { rows } = await store.pool.query(
      `select a.reply_state, n.task_id, t.status as task_status
         from core.asks a
         left join core.notices n on n.workspace_id = a.workspace_id and n.id = $3
         left join core.tasks t on t.workspace_id = n.workspace_id and t.id = n.task_id
        where a.workspace_id = $1 and a.id = $2`,
      [ws, id, context.id],
    );
    const r = z.object({ reply_state: z.string().nullable(), task_id: z.uuid().nullable(), task_status: z.string().nullable() }).optional().parse(rows[0]);
    if (r?.task_id !== null && r?.task_id !== undefined && !isOpenTask(r.task_status)) return { drop: true };
    const state = r?.reply_state ?? undefined;
    if (state === undefined || state === "sent" || state === "dropped") return { drop: true };
    return (await threadSince(store.pool, ws, id)) === "answered" ? { drop: true } : { text: n.text };
  };
}

/** Whether an open task other than `task` still references `ask`: an ask another live task can answer stays open. */
async function openTaskReferences(tx: Tx, ws: WorkspaceId, ask: string, task: TaskId): Promise<boolean> {
  const { rowCount } = await tx.query(
    `with refs as (
       select task_id from core.attempts where workspace_id = $1 and ask_id = $2
       union all select task_id from core.inputs where workspace_id = $1 and ask_id = $2
       union all select task_id from core.work_items where workspace_id = $1 and ask_id = $2
       union all select task_id from core.task_blockers where workspace_id = $1 and ask_id = $2
       union all select task_id from core.writes where workspace_id = $1 and ask_id = $2
       union all select n.task_id from core.notices n
        where n.workspace_id = $1 and n.task_id is not null
          and (n.source = 'core:ask:' || $2::text or n.source like 'core:ask:' || $2::text || ':%')
     )
     select 1 from refs r join core.tasks t on t.workspace_id = $1 and t.id = r.task_id
      where r.task_id <> $3 and ${OPEN_TASK("t")}
     limit 1`,
    [ws, ask, task],
  );
  return Boolean(rowCount);
}

/** Closing a task without a reply hides its held-back-reply digest lines and drops the open asks only it could answer. */
export async function dropClosedTaskAsks(tx: Tx, ws: WorkspaceId, task: TaskId): Promise<void> {
  await lockHead(tx, ws);
  const hidden = await tx.query("update core.notices set state = 'duplicate' where workspace_id = $1 and task_id = $2 and source like 'core:ask:%' and state in ('digest', 'muted') returning source", [ws, task]);
  const noticed = hidden.rows.flatMap((r) => {
    const id = ASK_SOURCE.exec(String(r.source))?.[1];
    return id ? [id] : [];
  });
  // Lock the closing task's open or reserved asks in id order, so closes and reply settlements on a shared ask serialize.
  const { rows } = await tx.query(
    `select a.id, a.reply_state from core.asks a
      where a.workspace_id = $1 and a.reply_state in ('open', 'reserved')
        and (
          a.id = any($3::uuid[])
          or a.id in (
            select ask_id from core.attempts where workspace_id = $1 and task_id = $2 and ask_id is not null
            union select ask_id from core.inputs where workspace_id = $1 and task_id = $2 and ask_id is not null
            union select ask_id from core.task_blockers where workspace_id = $1 and task_id = $2 and ask_id is not null
            union select ask_id from core.writes where workspace_id = $1 and task_id = $2 and ask_id is not null
          )
        )
      order by a.id
      for update of a`,
    [ws, task, noticed],
  );
  for (const row of rows) {
    const ask = z.uuid().parse(row.id);
    if (row.reply_state !== "open" || (await openTaskReferences(tx, ws, ask, task))) continue;
    await tx.query("update core.asks set reply_state = 'dropped' where workspace_id = $1 and id = $2 and reply_state = 'open'", [ws, ask]);
  }
}

type Held = { ask: string; number: number; name: string };
type GateOutcome = ({ pass: true } & Held) | ({ pass: false; field: GateField; why: string } & Held) | { pass: false; field: "unavailable"; why: string };
/**
 * The usefulness gate on a run's `core.answer`, from host facts only: its policy and ask, the evidence refs that are this policy's
 * (`rel:` its releases; `msg:` an admitted line of it this run was given, one its task's inputs carried up to what the run
 * handled), and the thread since the ask. A failure is recorded as a `gate` decision, and an ask someone else answered is
 * dropped: no later run answers it. Run in the attempt's fenced, journaled `act`.
 */
export async function gateAnswer(tx: Tx, ws: WorkspaceId, run: { attempt: string; task: TaskId; agent: AgentId }, verdict: AnswerVerdict): Promise<GateOutcome> {
  const at = z.object({ policy_id: z.uuid().nullable(), ask_id: z.uuid().nullable() }).parse((await tx.query("select policy_id, ask_id from core.attempts where workspace_id = $1 and id = $2", [ws, run.attempt])).rows[0]);
  const policy = await policyFor(tx, { ws, policy: at.policy_id });
  if (!isBound(policy) || policy.gate !== "useful") return { pass: false, field: "unavailable", why: "this run answers no one through a gated service: your final words are your reply" };
  if (at.ask_id === null) return { pass: false, field: "unavailable", why: "nothing is waiting for an answer here: close the task, or end your turn with exactly NO_REPLY" };
  const ask = z.object({ message: z.string() }).parse((await tx.query("select message from core.asks where workspace_id = $1 and id = $2", [ws, at.ask_id])).rows[0]);
  const refs = (p: string) => verdict.evidence.filter((r) => r.startsWith(p)).map((r) => r.slice(p.length));
  const found = await tx.query(
    `select 'rel:' || id as ref from core.request_releases where workspace_id = $1 and policy_id = $2 and id = any($3::text[])
     union select 'msg:' || k.message from core.asks k
       join core.attempts a on a.workspace_id = k.workspace_id and a.id = $6
       join core.work_items wi on wi.workspace_id = a.workspace_id and wi.id = a.work_item
      where k.workspace_id = $1 and k.policy_id = $4 and k.message = any($5::text[])
        and exists (select 1 from core.inputs n where n.workspace_id = k.workspace_id and n.agent_id = a.agent_id and n.task_id = a.task_id and n.ask_id = k.id and n.revision <= coalesce(a.handled, wi.to_rev))`,
    [ws, policy.id, refs("rel:"), policy.root, refs("msg:"), run.attempt],
  );
  // The run's own ask is always one it was given; it shows what was asked, never what answers it.
  const v = gateVerdict({ verdict, refs: new Set([`msg:${ask.message}`, ...found.rows.map((r) => String(r.ref))]), own: `msg:${ask.message}`, thread: await threadSince(tx, ws, at.ask_id) });
  const t = z.object({ number: z.coerce.number(), name: z.string() }).parse((await tx.query("select t.number, g.name from core.tasks t join core.agents g on g.workspace_id = t.workspace_id and g.id = $3 where t.workspace_id = $1 and t.id = $2", [ws, run.task, run.agent])).rows[0]);
  if (v.pass) return { ...v, ask: at.ask_id, ...t };
  await recordDecision(tx, ws, { policy: policy.id, ask: at.ask_id, stage: "gate", outcome: "refused", detail: `${v.field}: ${v.why}` });
  if (v.field === "thread") await tx.query("update core.asks set reply_state = 'dropped' where workspace_id = $1 and id = $2 and reply_state = 'open'", [ws, at.ask_id]);
  return { ...v, ask: at.ask_id, ...t };
}
