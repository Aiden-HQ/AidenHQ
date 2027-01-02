import { z } from "zod";
import { pacedUntil } from "@aidenhq/core-sdk/adapter";
import { effectKey, handler, isEngineControl, waitName, type Expiry, type Handler, type StepCtx } from "../engine/index.ts";
import { Actor, AgentId, askForm, AttemptId, type AttemptRef, Authority, errText, Input, isBound, type Refusal, type RequestPolicy, TaskId, type WorkspaceId, ownerSaid, OWNER_AUTHOR_SQL, OPEN_TASK, refuse } from "../kinds/index.ts";
import { admit, boundStart, boxHolds, evidenced, holds, holdsUnderTaskLock, lowest, policyFor, PolicyRefused, releaseResult, type ModelAttempt, type ModelStep } from "../policy/index.ts";
import { lockNumbering, type Store, type Tx } from "../store/index.ts";
import { plan, type Priority } from "./board.ts";
import type { Recovery } from "./decide.ts";
import type { ToolAttempt, ToolResult, ToolStep } from "../writes/index.ts";
import type { RunEndCode } from "../kinds/index.ts";
import { questionTarget, requesterOf, type AskRoute } from "./requester.ts";
import { chatOf, postResult, recordChatReply, reportOf } from "./chats.ts";
import { annotateClosedTasks } from "./stale-refs.ts";
import { lockHead, recordNotice } from "../events/index.ts";
import { pageSpendLimit, spendLimitNotice } from "./owner-call.ts";
import { episodeKey } from "./unarmed-sql.ts";
import { claimFaultRetry } from "./retries.ts";
import { reportEpisode } from "./unarmed.ts";
import {applyPending, applyTask, ATTEMPT_CONTRACT, AttemptInput, assign, cancelRun, close, closeOneRun, comment, createTask, filingKey, priorFiling, emit, enqueue, lockQuestions, remind, wake, notice, ONE_RUN, ONE_RUN_IDLE, quietChatTask, RequesterRow, saidOn, startsWork, tellRequester, requestUnarmed, waitOn, type NewTask, type W, type WorkDeps} from "./tasks.ts";
export { ONE_RUN } from "./tasks.ts";
import { claimEffect, recordEffect } from "../engine/index.ts";

export type AttemptCtx = {
  ws: WorkspaceId;
  agent: AgentId;
  task: TaskId;
  attempt: AttemptId;
  // The run's fence and its work item: a paid call made inside a step of its own (fan-out, the advisor) bills this
  // attempt through policy's `billedCall`, and a local write claims `effectKey(name)`.
  fence: number;
  item: string;
  // The item's execution generation: 0 on its first run, one more each time a run that did not finish is run again. Per-execution
  // identities (a box, its envelope, the run's own answer) take it; the item's effects do not.
  gen: number;
  effectKey(name: string): string;
  authority: Authority;
  // Set when an agent box acts for the attempt (ADR 0024): every authority check also needs the box at this generation.
  box?: AttemptRef["box"];
  inputs: Input[];
  /** The item's inputs as they stand now: a comment the run read mid-turn is one of them (`inputs` is the snapshot it started with). */
  inputsNow(): Promise<Input[]>;
  token: string;
  step: StepCtx["step"];
  heartbeat: StepCtx["heartbeat"];
  model: ModelStep;
  tool: ToolStep;
  /** Answers whether the comment starts work there: an agent that is neither the task's asker nor an overseer starts nothing (it is told whom to ask). */
  comment(name: string, body: string, on?: TaskId): Promise<boolean>;
  // A keyed agent line that wakes no one, outside the journal: it may run while a step is in flight.
  notice(name: string, body: string, on?: TaskId): Promise<void>;
  // Closes another task (its own closes through the body's `close`, at finish), with an optional note posted as context in the
  // same step (it wakes nobody).
  /** `untouchedSince`: close only a task still open and last touched before it, checked under the task lock; false when nothing closed. */
  close(name: string, task: TaskId, status: "done" | "cancelled", note?: string, untouchedSince?: Date): Promise<boolean>;
  // `priority`: set in the same transaction through the Board's own `plan`, so the task never shows without it.
  // `parent`: the task it is filed under (default this task).
  createTask(name: string, b: Omit<NewTask, "parent"> & { priority?: Priority; labels?: string[]; parent?: TaskId }): Promise<TaskId>;
  // `marker`: under the numbering lock, a task already carrying it (`prior`) comes back unchanged instead.
  fileOnce(name: string, b: Omit<NewTask, "parent"> & { priority?: Priority; labels?: string[]; parent?: TaskId; dedupe: { marker: string; related: string[]; closed: boolean } }): Promise<Filed>;
  // A filing whose owner gate runs in the same journaled step: the gate's refusal is that step's stored result, so a replay
  // returns it (never a fresh check against state the first attempt changed). `after` records what needs the new task's id,
  // in that same transaction.
  fileChecked(name: string, b: Omit<NewTask, "parent"> & { priority?: Priority; labels?: string[]; parent?: TaskId; dedupe?: { marker: string; related: string[]; closed: boolean } }, check: (w: W) => Promise<Refusal | undefined>, after?: (w: W, id: TaskId) => Promise<void>): Promise<Filed | Refusal>;
  // A self-task under `on` (default this task), due at `due`, that reports the note there and closes itself.
  remind(name: string, b: { due: Date; note: string; body: string; on?: TaskId; check: TaskId }): Promise<TaskId>;
  // A timed wake of this task: at `due` its agent runs again on it with the note as input. False when one is already armed for that minute.
  wake(name: string, b: { due: Date; note: string }): Promise<boolean>;
  /** Null when it moved; the refusal when the move is not allowed (nothing moved). */
  assign(name: string, task: TaskId, to: AgentId): Promise<Refusal | null>;
  // One journaled local action in a transaction that still holds this attempt's task: a replay returns its first result.
  // `by` is who acts and with what authority, and `effect` the step's own effect key, for an op that claims one.
  // The answer comes back as the journal holds it (unknown): the caller parses it.
  act(name: string, fn: (w: W, by: { actor: Actor; authority: Authority; effect: { key: string; item: string } }) => Promise<unknown>): Promise<unknown>;
  /** `operator`: the owner's operator posted the answer for them. */
  // `route`: the question's questionRoute and the subject its notice is about.
  ask(name: string, question: string, route?: AskRoute): Promise<{ reply: string; operator?: true } | "expired" | Refusal>;
  // `pause`: the provider pause this sleep is (a plan limit), so the attempt's wait record says why it waits.
  sleepUntil(name: string, at: Date, pause?: { kind: "model"; state: "quota" | "auth"; message: string }): Promise<void>;
  // The work item's wait-name prefix: a wait `<origKey>:<kind>:<key>` is found by every retry and successor of the item.
  origKey: string;
  // Suspends on `<origKey>:sandbox:<key>` until `resumeWait` stores its result (the sandbox's exit) or `expiresAt`, read again when it passes.
  waitOn<T>(key: string, o: { kind: "sandbox"; expiresAt: Expiry; schema: z.ZodType<T> }): Promise<T | "expired">;
  // A summoned task's answer, posted into the conversation it was summoned in through its source's signed reply tool (a
  // write of this attempt: the tool's review and the agent's signature apply). Undefined when the task answers nowhere else.
  // `answered`: the words went into an owner chat's own conversation (or may have, or a self-task holds them for the owner's word).
  // `gatedReply`: the reply `core.answer` posts after its usefulness gate passed, which the reply's write records.
  conversationReply(name: string, text: string, o?: { gatedReply?: true }): Promise<(ToolResult & { answered?: true }) | undefined>;
  // A summoned answer that did not go out: the note on the task, and the owner told once per task (the people who summoned saw nothing).
  replyMissed(name: string, note: string): Promise<void>;
};
// `reply` is posted once by finish; it reaches an agent requester with the close (`child.done`, from `close`), or with the failure
// (`child.failed`). `close` closes the attempt's own task at finish, the only point where that cannot refuse its own outcome.
// `note` (a silent reply) is posted on the task by finish too, relayed to no channel, and reaches the requester as `reply` does.
// `unfinished`: the run did not finish, why, and whose it is to resume (`Unfinished`). Its work item is kept either way.
// `settle`: what a finished run's outcome records beside its task (a release proof's verdict), in the finish transaction once its
// fence holds and before its close, so a refused finish records nothing.
// `answered`: a `conversationReply` answered the owner's chat in its own conversation, so finish sends no notice of the same words.
// `stopped` and `record`, of a run that did not finish: the notice that says so, and what its tools had already noted (a
// `task_block` comment). Finish decides whether the run is retried first, so exactly one of the two is said: a retried run posts
// its record alone, and its `reply` and `stopped` are never said.
export type AttemptBody = (a: AttemptCtx) => Promise<{ reply?: string; note?: string; close?: "done" | "cancelled"; unfinished?: Unfinished; stopped?: string; record?: string; settle?: (w: W) => Promise<void>; answered?: true }>;
/**
 * How a run that did not finish ended:
 * - `interrupted`: the machinery lost it (the launcher lost its box, the box made no progress, the kernel was unreachable). It runs
 *   again by itself on the same item, after `resumeAt` or a backoff, and nobody is told: its body posts no answer for it.
 * - `provider`: the model provider's error, typed by its outcome (`disposition` in models): a `transient` or `ambiguous` one resumes
 *   like an interruption, any other (quota, auth, request, model_unavailable) parks and its requester hears once.
 * - `failed`: anything repeatable or unknown. A fault another run may get past (`claimFaultRetry`) is retried by itself, unsaid, a few
 *   times; else, or with `disposition: "park"` (a retry could not end otherwise), it parks: newer input or an explicit Retry runs it again, and its requester hears once.
 *   `retry_later` (the agent asked to leave the item unfinished) resumes the same item after the backoff instead.
 * `code`: how it ended, the literal its body picked where it stopped (product telemetry counts runs by it; `why` is words).
 */
export type Unfinished = { why: string; code: RunEndCode; cause: "interrupted" | "provider" | "failed"; resumeAt?: Date; disposition?: "resume" | "park" };
const recoveryOf = (u: Unfinished): Recovery => (u.cause === "interrupted" || u.code === "retry_later" || (u.cause === "provider" && u.disposition === "resume") ? { kind: "resume", ...(u.resumeAt ? { at: u.resumeAt } : {}) } : { kind: "park" });
type AttemptDeps = WorkDeps & {
  store: Store;
  mint(attempt: AttemptId, fence: number): string;
  replyExpiryMs?: number;
  // The policy's journaled model call and the write record's tool call, built per attempt by the composition root.
  model(a: ModelAttempt): ModelStep;
  tool(a: ToolAttempt): ToolStep;
  // Where a summoned task answers (the sources' claim and reply tool), read in the caller's transaction.
  replyTo?(tx: Tx, ws: WorkspaceId, task: TaskId, agent: AgentId, attempt?: string): Promise<ReplyTarget | undefined>;
  // The account a write on the connection goes as now (its default sign-in; null when it signs in and has none, undefined when it
  // signs nobody in): a routed send's second leg is pinned to it before either leg.
  accountOf?(connection: string): Promise<string | null | undefined>;
  // A routed send's second leg was refused: report its suppressed first-leg failure to the requester if no second-leg write owns it.
  notifyNextLegRefused(ws: WorkspaceId, o: { first: string; nextLeg: string | null; by: Actor }): Promise<void>;
};
/** The conversation a summoned task answers in, and the source's tool that posts there. */
// `chat`: the task is the owner's chat with the agent, answered from the owner's own account (an entry-less summons); it names
// the source connection the owner's words come in on.
// `first`: a write of the same words tried before this one, which answers only when it fails (the source's app, else the owner's account).
// `lines`: the summoner's other messages on the claim, which the reply may name too (`message` moves to one when its own was deleted).
export const ReplyTarget = z.object({ connection: z.string(), tool: z.string(), account: z.string(), conversation: z.string(), message: z.string(), lines: z.array(z.string()).optional(), chat: z.string().optional(), first: z.object({ connection: z.string(), tool: z.string() }).optional() });
export type ReplyTarget = z.infer<typeof ReplyTarget>;
// `retried`: the work goes on by itself, so this end is not its failure (`AGENT_FAILED`).
export type Outcome = { kind: "done" } | { kind: "refused"; code: string; why: string } | { kind: "failed"; why: string; code: RunEndCode; retried?: true };

// Authority lost mid-run (fence moved, reassigned, closed, disabled): the run stops and is refused, never retried.
const Snapshot = z.object({ inputs: z.array(Input), authority: Authority, item: z.string() });
const Result = z.union([z.object({ body: z.string(), authority: Authority, operator: z.literal(true).optional() }), z.object({ expired: z.literal(true) })]);
const Asked = z.union([z.object({ expiresAt: z.string().nullable() }), z.object({ refused: z.object({ code: z.string(), why: z.string() }) })]);
/** A journaled filing: the new task, or `prior`, the task its marker already named (and whether the marker is now on it). */
export const Filed = z.object({ id: TaskId, prior: z.object({ number: z.number(), status: z.string(), recorded: z.boolean() }).optional() });
export type Filed = z.infer<typeof Filed>;
const AskRecord = z.object({ requester: z.unknown(), expiresAt: z.string() });
const EXPIRED = { expired: true };
const Expired = z.object({ expired: z.literal(true) }).strict();
/** A pacer refusal this near is a wait, not a lost send: the account may act again within half a minute. */
const PACED_WAIT_MS = 30_000;
/**
 * The one decision for words a first identity tries and a second sends only where the first could not: the vendor proved the
 * first could not reach the destination (its documented reach refusal, or no credential at all), or its connection needs
 * connecting (refused before any write). A review's refusal, a held decision, an in-flight claim or an unknown delivery stands.
 */
export const unreached = (r: ToolResult): boolean => (r.kind === "failed" && r.unreached === true) || (r.kind === "refused" && r.code === "not_connected");
const Route = z.object({ first: z.string(), then: z.string() });
const legOf = (ref: string) => ({ connection: ref.slice(0, ref.indexOf(".")), tool: ref.slice(ref.indexOf(".") + 1) });
/** Re-send this much after the pacer's instant, so the adapter's own clock has surely passed it. */
const PACED_MARGIN_MS = 500;
const RefusalRow = z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() });
const SNAPSHOT = `select n.sender, n.authority, n.body, wi.to_rev from core.work_items wi
  join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev`;
/** The inputs a work item answers, as they stand now (a comment its run read mid-turn is one of them). */
const inputsOf = async (tx: Tx, ws: WorkspaceId, item: string): Promise<Input[]> =>
  (await tx.query(`${SNAPSHOT} where wi.workspace_id = $1 and wi.id = $2 order by n.revision`, [ws, item])).rows.map((r) => Input.parse(r));

/** What the attempt waits on (the Board's task view and a box's calls read it), or null once the wait is over. */
const setWaiting = (w: W, ref: AttemptRef, waiting: Record<string, unknown> | null, authority?: Authority) =>
  w.tx.query("update core.attempts set waiting = $3, authority = coalesce($4, authority) where workspace_id = $1 and id = $2", [w.ws, ref.attempt, waiting && JSON.stringify(waiting), authority ?? null]);
const storedAt = async (w: W, wait: string): Promise<unknown> => (await w.tx.query("select payload from core.wait_results where workspace_id = $1 and wait = $2", [w.ws, wait])).rows[0]?.payload;
/**
 * The result stored under the item's wait, else its expiry stored in its place: whichever lands first is the result for every retry
 * and successor of the item. `expired`: this call stored the expiry.
 */
async function resolveWait(w: W, wait: string): Promise<{ payload: unknown; expired: boolean }> {
  const ins = await w.tx.query("insert into core.wait_results (workspace_id, wait, payload) values ($1, $2, $3) on conflict do nothing", [w.ws, wait, JSON.stringify(EXPIRED)]);
  return { payload: await storedAt(w, wait), expired: ins.rowCount === 1 };
}

// The number people and the core tools name a task by: a question or failure input carries it beside the id.
const numberOf = async (w: W, task: TaskId): Promise<number> => Number((await w.tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0]?.number);

// Every transaction that touches an attempt locks its task first, the order assign and close use, so they never deadlock.
const lockTask = (tx: Tx, ref: { ws: string; task: string }) => tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [ref.ws, ref.task]);

/**
 * Locks a run's task, and says where the run reports (`reportOf`). That conversation is locked first: stopping the repeat from there
 * takes it, then its runs. An agent's own chat that is gone by now is made again, as when the run was filed.
 */
async function lockRun(w: W, task: TaskId) {
  const to = await reportOf(w, task);
  if (to?.report.chat) await lockTask(w.tx, { ws: w.ws, task: to.report.chat });
  await lockTask(w.tx, { ws: w.ws, task });
  if (!to?.report.own || to.report.chat) return to;
  const chat = await quietChatTask(w, to.agent, { kind: "system" });
  if (!chat) return to;
  await lockTask(w.tx, { ws: w.ws, task: chat });
  return { ...to, report: { ...to.report, chat } };
}

// AUTH(run) in a local step, after the task's lock.
async function auth(tx: Tx, ref: AttemptRef): Promise<void> {
  await lockTask(tx, ref);
  if (!(await holdsUnderTaskLock(tx, ref))) throw new PolicyRefused("stale_authority", "this attempt no longer holds its task");
}

/** A refusal the owner must act on (their own limit); every other refusal is an authority decision the owner is never paged for. */
const OWNER_REFUSALS = new Set(["spend_limit"]);

const emitEnd = (w: W, ref: AttemptRef, actor: Actor, o: Outcome) =>
  o.kind === "done"
    ? emit(w, "attempt.done", { actor, task: ref.task, sourceId: `attempt.done:${ref.attempt}` })
    : emit(w, `attempt.${o.kind}`, { actor, task: ref.task, body: { why: o.why }, sourceId: `attempt.${o.kind}:${ref.attempt}:${ref.fence}` });

/** What a requester or notice hears: the model route stays in the attempt record, never in the outward message. */
const toldWhy = (why: string, code?: RunEndCode) => (code === "text_as_call" ? "wrote a tool call as text instead of making it" : why);

/**
 * A run that did not finish gives its item back: it parks (or, `resume`, runs again by itself), and a parked one is reported once
 * (`reportEpisode`; input already owed runs it again at once, and that run reports if it parks). Without `item` nothing is reported.
 * A repeat's run says so where its result would have landed (`report`); one held at the spend limit is paged, and runs again by itself.
 */
async function parkItem(w: W, ref: AttemptRef, o: { item: string | null | undefined; kind: "parked" | "refused"; why: string; code?: RunEndCode; by: Actor; recovery: Recovery; reply?: string; report: Awaited<ReturnType<typeof reportOf>> }): Promise<{ parked: boolean; module: boolean }> {
  const after = await applyPending(w, { agent: ref.agent, task: ref.task }, { kind: "failed", run: ref.attempt, now: w.now(), recovery: o.recovery });
  const parked = after.failedRev !== null;
  if (!parked || !o.item) return { parked, module: false };
  if (o.report && o.kind === "parked" && o.code !== "spend_limit")
    await postResult(w, o.report, { task: ref.task, actor: { kind: "agent", agent: ref.agent, attempt: ref.attempt }, effect: { key: effectKey(o.item, `result:${ref.attempt}`), item: o.item }, words: `I couldn't finish this run. [See why](#/t/${ref.task})` });
  const module = await reportEpisode(w, { task: ref.task, agent: ref.agent, item: o.item, kind: o.kind, from: "run", by: o.by, reason: toldWhy(o.why, o.code), ...(o.code ? { code: o.code } : {}), ran: ref.authority, ...(o.reply ? { reply: o.reply } : {}) });
  return { parked, module };
}

// A4 and A6: the attempt ends refused or failed. A failure parks its item (or, `interrupted`, resumes it) and a parked one is
// reported once; a refusal tells nobody but a filing module, except an install limit the owner must raise.
export async function end(w: W, ref: AttemptRef, o: { state: "refused" | "failed"; why: string; actor: Actor; recovery?: Recovery; code?: RunEndCode }): Promise<Outcome> {
  const { state, why, actor } = o;
  const report = await lockRun(w, ref.task);
  // The numbering lock before anything takes the event head: a report may file the settler's task (createTask's order). A
  // refusal files nothing but the owner's own limit.
  // A run that lost its box's generation while still holding the task is the machinery's to resume; anything else parks.
  const recovery: Recovery = o.recovery ?? (state === "refused" && why === "stale_authority" ? { kind: "resume" } : { kind: "park" });
  if (state === "failed" || OWNER_REFUSALS.has(why)) await lockNumbering(w.tx, w.ws);
  const outcome: Outcome = state === "refused" ? { kind: "refused", code: why, why } : { kind: "failed", why, code: o.code ?? "error" };
  const done = await w.tx.query(
    "update core.attempts set state = $4, why = $5, outcome = $6, waiting = null, ended_at = $7 where workspace_id = $1 and id = $2 and state = 'running' and fence = $3 returning work_item",
    [w.ws, ref.attempt, ref.fence, state, why, JSON.stringify(outcome), w.now()],
  );
  if (!done.rowCount) return outcome;
  // A dead run never takes a reply: the task's wait on it goes with it.
  await applyTask(w, ref.task, { kind: "run_ended", run: ref.attempt });
  // Only the task's live run reports: one a newer run replaced is that run's to tell.
  const live = (await w.tx.query("select live_run from core.pending where workspace_id = $1 and agent_id = $2 and task_id = $3", [w.ws, ref.agent, ref.task])).rows[0]?.live_run === ref.attempt;
  const item = z.string().parse(done.rows[0]?.work_item);
  const { parked, module } = await parkItem(w, ref, { item: live ? item : undefined, kind: state === "failed" ? "parked" : "refused", why, by: actor, recovery, report });
  await emitEnd(w, ref, actor, outcome);
  if (!live) return outcome;
  // An install limit is the owner's own to raise: page them once per episode, and tell an agent that asked (the filing
  // module has its event already).
  if (state === "refused" && OWNER_REFUSALS.has(why)) {
    await pageSpendLimit(w.tx, w.ws, { task: ref.task, agent: ref.agent, attempt: ref.attempt });
    if (!module && (await requesterOf(w, ref.task, "failure")).kind !== "owner") {
      const number = await numberOf(w, ref.task);
      const text = spendLimitNotice(number, await agentName(w, ref.agent));
      await tellRequester(w, ref.task, "failure", { key: `failed:${ref.attempt}`, item, title: "A delegated task was refused", body: { kind: "child.failed", child: ref.task, number, why }, notice: { kind: "alert", text }, by: actor, authority: ref.authority });
    }
  }
  // A5/P4: a parked failure's reply (a chat answers that it stopped), once per failed attempt.
  const reply = state === "failed" && parked && w.failedReply ? await w.failedReply(w.tx, ref) : undefined;
  if (reply) await sayFailed(w, ref, item, reply);
  return outcome;
}

/** A chat's answer that its run failed, said on the Board and on the channel the owner asked on, as any answer of the chat's is. */
async function sayFailed(w: W, ref: Pick<AttemptRef, "agent" | "task" | "attempt">, item: string, reply: string): Promise<void> {
  const actor: Actor = { kind: "agent", agent: ref.agent, attempt: ref.attempt };
  await comment(w, ref.task, { body: reply, by: actor, effect: { key: effectKey(item, `failed:${ref.attempt}`), item } });
  const origKey = z.string().parse((await w.tx.query("select origin_key from core.work_items where workspace_id = $1 and id = $2", [w.ws, item])).rows[0]?.origin_key);
  await replyToChannel(w, ref, reply, actor, await askedBy(w, { task: ref.task, origKey }, await inputsOf(w.tx, w.ws, item)));
}

// Why a run that still holds its row lost authority: its agent was turned off, else the box it waited on moved on.
const lostWhy = async (w: W, ref: AttemptRef) => ((await w.tx.query("select enabled from core.agents where workspace_id = $1 and id = $2", [w.ws, ref.agent])).rows[0]?.enabled === false ? "agent_off" : "stale_authority");
/** A run that died before its attempt row existed (the scheduler's orphan pass): its item parks, and is reported once, as any parked item. */
export async function parkUnclaimed(w: W, o: { agent: AgentId; task: TaskId; run: string; why: string }): Promise<void> {
  const report = await lockRun(w, o.task);
  await lockNumbering(w.tx, w.ws);
  const held = await w.tx.query("select item from core.pending where workspace_id = $1 and agent_id = $2 and task_id = $3 and live_run = $4", [w.ws, o.agent, o.task, o.run]);
  // It never ran, so it held nothing.
  const ref: AttemptRef = { ws: w.ws, agent: o.agent, task: o.task, attempt: AttemptId.parse(o.run), fence: 0, authority: "external" };
  const item = z.string().nullable().optional().parse(held.rows[0]?.item);
  const { parked } = await parkItem(w, ref, { item, kind: "parked", why: o.why, by: { kind: "system" }, recovery: { kind: "park" }, report });
  const reply = item && parked && w.failedReply ? await w.failedReply(w.tx, ref) : undefined;
  if (item && reply) await sayFailed(w, ref, item, reply);
}

const agentName = async (w: W, agent: AgentId) => String((await w.tx.query("select name from core.agents where workspace_id = $1 and id = $2", [w.ws, agent])).rows[0]?.name ?? "its agent");

export function attemptHandler(deps: AttemptDeps, body: AttemptBody): Handler {
  const replyExpiryMs = deps.replyExpiryMs ?? 7 * 86_400_000;
  return handler({
    contract: ATTEMPT_CONTRACT,
    input: AttemptInput,
    async replaced(tx, old, successor) {
      // Matching the successor too lets a re-entry after a committed replacement find the same successor.
      const moved = await tx.query("update core.pending set live_run = $2 where live_run in ($1, $2)", [old, successor]);
      if (!moved.rowCount) return false;
      await tx.query("update core.attempts set state = 'superseded', waiting = null, ended_at = now(), why = 'contract replaced' where id = $1 and state = 'running'", [old]);
      return true;
    },
    async run(i, ctx, spec) {
      const at = (tx: Tx): W => ({ ...deps, tx, ws: i.ws });
      const ref: AttemptRef = { ws: i.ws, agent: i.agent, task: i.task, attempt: AttemptId.parse(ctx.runId), fence: ctx.attempt, authority: "external" };
      const actor: Actor = { kind: "agent", agent: i.agent, attempt: ref.attempt };
      const tx = <T>(fn: (w: W) => Promise<T>) => deps.store.tx((t) => fn(at(t)));

      // A1, outside the journal at every entry: the upsert never revives a terminal row, then admission on fresh state.
      const entry = await tx(async (w) => {
        await lockTask(w.tx, ref);
        // The claim fence: a run that is no longer its row's live run (the task closed or moved, or a Stop, between its spawn
        // and this claim) does nothing and leaves no attempt; a re-entry of a run already admitted finds its row below.
        const known = (await w.tx.query("select 1 from core.attempts where workspace_id = $1 and id = $2", [w.ws, ref.attempt])).rowCount;
        if (!known) {
          // The pending row is locked (after the event head, the usual order), so a contract replacement moving `live_run` waits for
          // this claim and then supersedes the attempt it made.
          await lockHead(w.tx, w.ws);
          const live = await w.tx.query("select live_run from core.pending where workspace_id = $1 and agent_id = $2 and task_id = $3 for no key update", [w.ws, i.agent, i.task]);
          if (live.rows[0]?.live_run !== ref.attempt) return { done: { kind: "refused", code: "superseded", why: "no longer the task's live run" } satisfies Outcome };
        }
        // A new row starts at its snapshot's lowest authority; an existing row keeps its own, which only ever goes down.
        // Replies the item already took count too, so a retry or successor never regains authority a reply lowered.
        const sent = await w.tx.query(
          `${SNAPSHOT} where wi.workspace_id = $1 and wi.id = $2
           union all select null, r.payload->>'authority', null, null from core.wait_results r
           where r.workspace_id = $1 and starts_with(r.wait, $3 || ':reply:') and r.payload ? 'authority'`,
          [w.ws, i.item, ctx.origKey],
        );
        const up = await w.tx.query(
          // woke_at: when the newest input the item answers arrived, so wake -> start is measured (core.wake_overhead).
          // The attempt answers under its work item's request policy and ask.
          `insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence, woke_at, policy_id, ask_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, (select max(n.at) from core.work_items wi join core.inputs n on n.workspace_id = wi.workspace_id
             and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev where wi.workspace_id = $1 and wi.id = $6),
             (select policy_id from core.work_items where workspace_id = $1 and id = $6), (select ask_id from core.work_items where workspace_id = $1 and id = $6))
           on conflict (workspace_id, id) do update set fence = greatest(core.attempts.fence, excluded.fence) where core.attempts.state = 'running'
           returning (xmax = 0) as inserted, authority, policy_id`,
          [w.ws, ref.attempt, i.agent, i.task, spec.key, i.item, lowest(sent.rows.map((r) => Authority.parse(r.authority))), ctx.attempt],
        );
        if (!up.rowCount) {
          const { rows } = await w.tx.query("select outcome from core.attempts where workspace_id = $1 and id = $2", [w.ws, ref.attempt]);
          return { done: z.unknown().parse(rows[0]?.outcome) };
        }
        const inserted = up.rows[0]?.inserted === true;
        ref.authority = Authority.parse(up.rows[0]?.authority);
        const { rows } = await w.tx.query(
          `select t.status, t.assignee_agent_id, g.enabled, g.name from core.tasks t, core.agents g
           where t.workspace_id = $1 and t.id = $2 and g.workspace_id = $1 and g.id = $3`,
          [w.ws, i.task, i.agent],
        );
        const verdict = admit({ task: { assignee: rows[0]?.assignee_agent_id ?? null, status: String(rows[0]?.status) }, agent: i.agent, enabled: rows[0]?.enabled === true });
        if (verdict.kind === "refused") return { done: await end(w, ref, { state: "refused", why: verdict.code, actor }) };
        // A bound attempt starts only within the outsider concurrency limits.
        const policy = inserted ? await policyFor(w.tx, { ws: w.ws, policy: z.uuid().nullable().parse(up.rows[0]?.policy_id ?? null) }) : null;
        if (isBound(policy) && !(await boundStart(w.tx, w.ws, policy)).ok) return { done: await end(w, ref, { state: "refused", why: "request_limit", actor }) };
        const gen = z.number().parse((await w.tx.query("select exec_gen from core.work_items where workspace_id = $1 and id = $2", [w.ws, i.item])).rows[0]?.exec_gen);
        if (inserted) {
          // A retried execution of the same work item gets its own unarmed report. Release the module's previous episode claim; a
          // requester report (`to` anything else) stays once per item, so only the filing module is told again.
          if (gen > 0) await w.tx.query("delete from core.effects where workspace_id = $1 and effect_key = $2 and result->>'to' = 'module'", [w.ws, episodeKey(i.item)]);
          await emit(w, "attempt.started", { actor, task: i.task, sourceId: `attempt.started:${ref.attempt}` });
        }
        return { verdict, agentName: z.string().parse(rows[0]?.name), gen };
      });
      // In its own transaction: the entry holds the event head, and writing the agent row under it inverts with a head-then-agent write.
      // Recompute from retained attempts so a missed write repairs on the next entry, and keep the earliest known run.
      await tx((w) =>
        w.tx.query(
          `update core.agents a set first_run_at = x.at
           from (select min(started_at) as at from core.attempts where workspace_id = $1 and agent_id = $2) x
           where a.workspace_id = $1 and a.id = $2 and x.at is not null and (a.first_run_at is null or a.first_run_at > x.at)`,
          [w.ws, i.agent],
        ),
      );
      if ("done" in entry) return entry.done;

      const key = (name: string) => ({ key: effectKey(i.item, name), item: i.item });
      // The run's own answer is this execution's: a run that resumes the item answers anew.
      const own = (name: string) => key(entry.gen ? `${name}@${entry.gen}` : name);
      try {
        await ctx.step("admitted", async () => entry.verdict);
        const snap = Snapshot.parse(
          await ctx.step("inputs", () =>
            tx(async (w) => {
              const { rows } = await w.tx.query(`${SNAPSHOT} where wi.workspace_id = $1 and wi.id = $2 order by n.revision`, [w.ws, i.item]);
              const inputs = rows.map((r) => Input.parse(r));
              await w.tx.query("update core.attempts set handled = $3, revision = $3 where workspace_id = $1 and id = $2 and state = 'running'", [w.ws, ref.attempt, rows[0]?.to_rev ?? null]);
              return { inputs, authority: lowest(inputs.map((n) => n.authority)), item: i.item };
            }),
          ),
        );
        ref.authority = lowest([ref.authority, snap.authority]);
        // In its own transaction: the event head is never taken after this attempt's row (`stop` takes them the other way).
        const channel = askedOn(snap.inputs);
        if (channel) await ctx.step("working", () => tx((w) => chatWorking(w, { agent: i.agent, task: i.task, attempt: ref.attempt }, channel)));

        const a = contextFor(deps, { replyExpiryMs, i: { ...i, gen: entry.gen }, ref, agentName: entry.agentName, inputs: snap.inputs, ctx });

        const out = await body(a);
        // A module holds waits in its own tables (`github_wait`), which the `${UNARMED}` rows cannot see and the finish
        // transaction cannot ask: ask outside it, and only for a task the one-run rule could close. A question that fails
        // counts as a wait held, as it does for the unarmed check.
        const oneRunFiled =
          !out.close && !out.unfinished &&
          ((await tx((w) => w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and status = 'open' and $3 = any(labels)", [w.ws, i.task, ONE_RUN]))).rowCount ?? 0) > 0;
        const heldByModule = oneRunFiled && deps.waits ? await deps.waits(i.task).catch(() => true) : false;
        // A5 then P3, in one transaction; zero rows means the outcome is refused and nothing else changes.
        return await ctx.step("finish", () =>
          tx(async (w): Promise<Outcome> => {
            const report = await lockRun(w, i.task);
            if (out.close) await lockQuestions(w, i.task);
            // A report or a settlement may file a task (the settler's, an incident): the numbering lock goes before the event head, as every filing takes them.
            if (out.unfinished || out.settle) await lockNumbering(w.tx, w.ws);
            // A requested close wins over not finishing only while no input arrived that this run did not read.
            // Read under the pending row's lock (after the head, the usual order), so input enqueued after it waits for this finish.
            await lockHead(w.tx, w.ws);
            const unread = (await w.tx.query("select p.revision > wi.to_rev as unread from core.pending p join core.work_items wi on wi.workspace_id = p.workspace_id and wi.id = $4 where p.workspace_id = $1 and p.agent_id = $2 and p.task_id = $3 for no key update of p", [w.ws, i.agent, i.task, i.item])).rows[0]?.unread === true;
            // The run is still recorded as not finished, but its close stands: the work is the closed task's, not a parked item.
            const unfinished = out.unfinished && !(out.close && !unread) ? out.unfinished : undefined;
            const ended: Outcome = out.unfinished ? { kind: "failed", why: out.unfinished.why, code: out.unfinished.code } : { kind: "done" };
            const done = await w.tx.query(
              `update core.attempts a set state = $5, outcome = $6, why = $7, waiting = null, ended_at = $4
               from core.tasks t, core.agents g
               where a.workspace_id = $1 and a.id = $2 and a.state = 'running' and a.fence = $3
                 and t.workspace_id = a.workspace_id and t.id = a.task_id and t.assignee_agent_id = a.agent_id and ${OPEN_TASK("t")}
                 and g.workspace_id = a.workspace_id and g.id = a.agent_id and g.enabled`,
              [w.ws, ref.attempt, ref.fence, w.now(), ended.kind, JSON.stringify(ended), out.unfinished?.why ?? null],
            );
            if (!done.rowCount) return (await superseded(w, ref)) ? { kind: "refused", code: "superseded", why: "a newer run owns this attempt" } : end(w, ref, { state: "refused", why: await lostWhy(w, ref), actor });
            // Decided before anything is said: a run that is retried by itself never tells anyone it failed.
            const retryAt = unfinished && unfinished.disposition !== "park" ? await claimFaultRetry(w, { task: i.task, item: i.item, code: unfinished.code }) : undefined;
            const retried = retryAt !== undefined;
            if (retried) await w.tx.query("update core.attempts set outcome = outcome || '{\"retried\":true}' where workspace_id = $1 and id = $2", [w.ws, ref.attempt]);
            const recovery: Recovery | undefined = unfinished && (retryAt ? { kind: "resume", at: retryAt, fault: true } : recoveryOf(unfinished));
            // A chat that failed for good always says so, whether or not its body had words for it.
            const reply = retried ? undefined : out.reply || (recovery?.kind === "park" && w.failedReply ? await w.failedReply(w.tx, ref) : undefined);
            const note = retried ? out.record : out.stopped;
            if (note) await notice(w, i.task, { body: note, by: actor, effectKey: own("finish:stopped").key, item: i.item });
            // What the child said on its task before this run's answer: the requester hears it with the close or failure.
            // Read before this run's own reply lands, whether or not it closes (a one-run close is known only after the pending step).
            const said = await saidOn(w, i.task);
            const earlier = out.close || unfinished ? said : [];
            if (reply) {
              await comment(w, i.task, { body: reply, by: actor, effect: key(finishReply(entry.gen)) });
              // The item's inputs as they stand now: a comment its Codex turn read mid-run (ADR 0024) is one of them, so the answer goes where
              // the last of the owner's words came from.
              const seen = await inputsOf(w.tx, w.ws, i.item);
              // A chat the owner summoned in their own account was answered there as the owner (the run's reply write): no notice too.
              const asked = await askedBy(w, { task: i.task, origKey: ctx.origKey }, seen);
              const posted = deps.replyTo ? await deps.replyTo(w.tx, w.ws, i.task, i.agent, ref.attempt) : undefined;
              if (!(out.answered && posted?.chat && asked?.kind === "connector" && asked.connection === posted.chat)) await replyToChannel(w, ref, reply, actor, asked);
            }
            if (out.note) await notice(w, i.task, { body: out.note, by: actor, effectKey: own("finish:note").key, item: i.item });
            const answer = reply || out.note;
            if (unfinished && recovery) {
              await parkItem(w, ref, { item: i.item, kind: "parked", why: unfinished.why, code: unfinished.code, by: actor, recovery, report, ...(answer ? { reply: answer } : {}) });
              if (unfinished.code === "spend_limit") await pageSpendLimit(w.tx, w.ws, { task: i.task, agent: i.agent, attempt: ref.attempt });
            } else {
              const next = await applyPending(w, { agent: i.agent, task: i.task }, { kind: "finished", run: ref.attempt, now: w.now() });
              if (out.settle) await out.settle(w);
              // Only when nothing newer is owed: input that arrived during the run is the next item's, and closing now would ack it unread.
              // The close delivers the child's result to whoever asked (`close`), with this run's answer and what it said before.
              // A task its filer labelled one run (`ONE_RUN`) ends with a run that ended done and left it open, waiting on no one and with
              // nothing armed to wake it: what follows that run is its filer's code, not another run of the agent. A close delivers the
              // result to a requester and frees dependents, which a module wake landing after it cannot undo: only a task with neither
              // is closed this way.
              const oneRun =
                !heldByModule && !out.close && !out.unfinished && next.revision <= next.acked &&
                Boolean((await w.tx.query(`select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and $3 = any(t.labels) and ${ONE_RUN_IDLE}`, [w.ws, i.task, ONE_RUN])).rowCount);
              const closeAs = out.close ?? (oneRun ? "done" : undefined);
              const closes = closeAs !== undefined && next.revision <= next.acked;
              if (closes) {
                // A module's wait can end between this close and its wake's comment (that end is in the module's transaction);
                // the marker lets that system comment reopen the task rather than lose the news the run waited on.
                const told = { ...(answer ? { reply: answer } : {}), earlier: out.close ? earlier : said };
                if (oneRun) await closeOneRun(w, i.task, actor, told);
                else await close(w, i.task, closeAs, actor, undefined, told);
              }
              // The result is what the run says as it closes. One the owner just asked for (a repeat's or a new agent's first, Run now) always answers: with
              // what it said before, if anything. A slot's with nothing to say is quiet.
              if (report && closes) {
                const asked = (await w.tx.query("select (select c.body from core.comments c where c.workspace_id = n.workspace_id and c.task_id = n.task_id and c.kind = 'comment' and c.author->>'kind' = 'agent' order by c.at desc, c.id desc limit 1) as said from core.inputs n where n.workspace_id = $1 and n.task_id = $2 and (n.body->>'kind' = 'run_now' or n.body->>'run' in ('first', 'after_connect')) limit 1", [w.ws, i.task])).rows[0];
                if (out.reply || asked) await postResult(w, report, { task: i.task, actor, effect: own("result"), words: out.reply ?? z.string().nullish().parse(asked?.said) ?? undefined });
              }
              // A run that ends with nothing armed on a task it still holds is looked at right after commit (`work/unarmed.ts`).
              await requestUnarmed(w, [i.task]);
            }
            await emitEnd(w, ref, actor, ended);
            return ended;
          }),
        );
      } catch (err) {
        if (isEngineControl(err)) throw err;
        if (err instanceof PolicyRefused && err.code === "spend_limit") return tx((w) => end(w, ref, { state: "refused", why: "spend_limit", actor }));
        // Work for someone other than the owner over its automatic limits goes quiet.
        if (err instanceof PolicyRefused && err.code === "request_limit") return tx((w) => end(w, ref, { state: "refused", why: "request_limit", actor }));
        // The task's own cap fails the attempt at once (a retry would be refused the same): P4 tells the requester why.
        if (err instanceof PolicyRefused && err.code === "task_limit") return tx((w) => end(w, ref, { state: "failed", why: err.message, actor, code: "task_limit" }));
        // Lost authority mid-run: superseded (closed, moved, stopped) is the new owner's to report; an agent turned off keeps its input owed.
        if (err instanceof PolicyRefused && err.code === "stale_authority") return tx(async (w) => ((await superseded(w, ref)) ? { kind: "refused", code: "superseded", why: "fenced" } : end(w, ref, { state: "refused", why: await lostWhy(w, ref), actor })));
        // A6 only after the engine's last retry: nothing retries silently, and a failed item waits for input or retry.
        if (!ctx.final) throw err;
        return tx((w) => end(w, ref, { state: "failed", why: errText(err), actor }));
      }
    },
  });
}

// The step a run's final reply is committed under: each execution of an item answers anew.
const finishReply = (gen: number) => (gen ? `finish:reply@${gen}` : "finish:reply");
const Newest = z.object({ state: z.string(), work_item: z.string(), gen: z.number(), owed: z.boolean() });
/** The newest run's committed answer on a task this module's own subscriber filed; null for any other task (`tasks.answer`). */
export async function answerOf(tx: Tx, ws: WorkspaceId, module: string, task: TaskId): Promise<{ key: string | null; state: "working" | "answered" | "failed"; text: string | null } | null> {
  const mine = await tx.query("select m.marker from core.tasks t left join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id and m.filer = t.filed_by and m.role = 'owner' where t.workspace_id = $1 and t.id = $2 and t.filed_by = $3 order by m.marker limit 1", [ws, task, module]);
  if (!mine.rows[0]) return null;
  const key = z.string().nullable().parse(mine.rows[0].marker);
  const { rows } = await tx.query(
    `select a.state, a.work_item, wi.exec_gen as gen, coalesce(p.failed_rev is null and p.revision > p.acked, false) as owed
     from core.attempts a join core.work_items wi on wi.workspace_id = a.workspace_id and wi.id = a.work_item
     left join core.pending p on p.workspace_id = a.workspace_id and p.agent_id = a.agent_id and p.task_id = a.task_id
     where a.workspace_id = $1 and a.task_id = $2 order by a.started_at desc limit 1`,
    [ws, task],
  );
  const run = Newest.optional().parse(rows[0]);
  // A run the machinery cut off goes on by itself.
  if (!run || run.state === "running" || (run.state !== "done" && run.owed)) return { key, state: "working", text: null };
  const said = await tx.query("select c.body from core.effects e join core.comments c on c.workspace_id = e.workspace_id and c.id::text = e.ref_id where e.workspace_id = $1 and e.effect_key = $2", [ws, effectKey(run.work_item, finishReply(run.gen))]);
  const text = z.string().nullable().parse(said.rows[0]?.body ?? null);
  return { key, state: run.state === "done" && text !== null ? "answered" : "failed", text };
}

/** The calls one step context lends an attempt: the engine's, or, for a call from a box while the attempt waits on it, a shim. */
type CtxStep = Pick<StepCtx, "runId" | "origKey" | "step" | "heartbeat" | "waitFor" | "sleepUntil">;

// What the body gets: every effect it makes is the attempt's own, keyed under its work item and checked against its fence.
function contextFor(deps: AttemptDeps, o: { replyExpiryMs: number; i: { ws: WorkspaceId; agent: AgentId; task: TaskId; item: string; gen: number }; ref: AttemptRef; agentName: string; inputs: Input[]; ctx: CtxStep }): AttemptCtx {
  const { replyExpiryMs, i, ref, agentName, inputs, ctx } = o;
  const actor: Actor = { kind: "agent", agent: i.agent, attempt: ref.attempt };
  const tx = <T>(fn: (w: W) => Promise<T>) => deps.store.tx((t) => fn({ ...deps, tx: t, ws: i.ws }));
  const key = (name: string) => ({ key: effectKey(i.item, name), item: i.item });
  // Whether the owner's word this run answers came in on the chat's own connection (else they continue it on the Board).
  // The inputs as they stand now: a comment the run read mid-turn is one of them, as at the finish step.
  const askedThere = async (chat: string): Promise<boolean> => {
    const asked = await tx(async (w) => askedBy(w, { task: i.task, origKey: ctx.origKey }, await inputsOf(w.tx, w.ws, i.item)));
    return asked?.kind === "connector" && asked.connection === chat;
  };
  const local = <T>(name: string, fn: (w: W) => Promise<T>) =>
    ctx.step(name, () =>
      tx(async (w) => {
        await auth(w.tx, ref);
        return fn(w);
      }),
    );
  const raw: ToolStep = (name, call) => deps.tool({ ...ref, item: i.item, runId: ctx.runId, origKey: ctx.origKey, agentName: agentName, inputs: inputs, step: ctx.step, waitFor: ctx.waitFor })(name, call);
  const afterNextLeg = async (name: string, first: string, nextLeg: string | null, out: ToolResult): Promise<ToolResult> => {
    if (nextLeg === null || out.kind === "refused") {
      await ctx.step(`${name}:next-leg-refused`, () => deps.notifyNextLegRefused(i.ws, { first, nextLeg, by: actor }));
    }
    return out;
  };
  // A routed send (`sends.route`) is its two legs, each an ordinary write under its own step and effect key, authorized through the
  // routed tool's grant (`via`). Both get the caller's arguments as given; the second goes only when `unreached` says the first did not.
  const routeOf = async (c: { connection: string; tool: string }) => Route.nullable().parse((await tx((w) => w.tx.query("select sends->'route' as r from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [w.ws, c.connection, c.tool]))).rows[0]?.r ?? null);
  // The second leg's account (`=<account>`), `none` (it signs in and has none: that leg sends nothing) or `free` (it signs nobody in).
  const pin = (step: string, connection: string, named?: unknown) =>
    ctx.step(step, async () => (typeof named === "string" ? `=${named}` : await deps.accountOf?.(connection).then((a) => (a === null ? "none" : a === undefined ? "free" : `=${a}`)) ?? "free")).then((v) => z.string().parse(v));
  // A bound run reads a write's answer (a vendor's failure too) only as its release gives it, under the write that actually ran:
  // the last of this call's legs (the step names `legs` and `conversationReply` use), or the resumed write. A read has no write
  // here: the host released it with its capability. The run's policy is fixed when it starts.
  let runPolicy: Promise<RequestPolicy | null> | undefined;
  // A reply's own steps (`conversationReply`), each of which a routed send splits into its legs (`legs`).
  const LEGS = ["", ":owner", ":retarget", ":retarget:owner", ":pace", ":pace:2"].flatMap((o) => ["", ":history", ":owner"].map((l) => `${o}${l}`));
  const released = async (name: string, call: Parameters<ToolStep>[1], out: ToolResult): Promise<ToolResult> => {
    if (out.kind !== "ok" && out.kind !== "failed") return out;
    const policy = await (runPolicy ??= tx(async (w) => policyFor(w.tx, { ws: w.ws, policy: z.uuid().nullable().parse((await w.tx.query("select policy_id from core.attempts where workspace_id = $1 and id = $2", [w.ws, ref.attempt])).rows[0]?.policy_id ?? null) })));
    if (!isBound(policy)) return out;
    const ran = z
      .object({ connection: z.string(), tool: z.string(), capability_version: z.number().nullable(), effect_key: z.string() })
      .optional()
      .parse(
        (
          await tx((w) =>
            "resume" in call
              ? // A resumed send's owner leg (its own step) ran after the approved first leg, when it went on.
                w.tx.query(
                  "select connection, tool, capability_version, effect_key from core.writes where workspace_id = $1 and (id = $2 or effect_key = $3) order by updated_at desc limit 1",
                  [w.ws, call.resume, effectKey(i.item, `${name}:owner`)],
                )
              : // A step a later epoch replays maps to the earlier write through `write_ops`.
                w.tx.query(
                  `select connection, tool, capability_version, effect_key from core.writes w where w.workspace_id = $1 and (w.effect_key = any($2)
                     or w.id in (select o.write_id from core.write_ops o where o.workspace_id = $1 and o.step_key = any($2))) order by w.updated_at desc limit 1`,
                  [w.ws, LEGS.map((l) => effectKey(i.item, `${name}${l}`))],
                ),
          )
        ).rows[0],
      );
    if (!ran) return out;
    const capability = ran.capability_version ? { name: `${ran.connection}.${ran.tool}`, version: ran.capability_version } : null;
    const r = await tx((w) => releaseResult(w.tx, w.ws, { policy, attempt: ref.attempt, capability, effect: ran.effect_key }, out.kind === "ok" ? { ok: true, result: out.result } : { ok: false }));
    return r.ok ? { kind: "ok", result: evidenced(r) } : { kind: "refused", code: r.code, why: r.why };
  };
  const tool: ToolStep = async (name, call) => released(name, call, await legs(name, call));
  const legs: ToolStep = async (name, call) => {
    if ("resume" in call) {
      // A first leg the owner approved, then refused for reach: the route goes on to its second leg, as it would have at once.
      const sent = await raw(name, call);
      if (!unreached(sent)) return sent;
      const w = z.object({ connection: z.string(), tool: z.string(), args: z.unknown(), via: z.string().nullable(), pin: z.string().nullable(), gated: z.boolean(), destination: z.string().nullable(), effect_key: z.string() }).parse((await tx((x) => x.tx.query("select connection, tool, args, rules->>'via' as via, rules->>'pin' as pin, rules->>'destination' as destination, coalesce((rules->>'gated')::boolean, false) as gated, effect_key from core.writes where workspace_id = $1 and id = $2", [x.ws, call.resume]))).rows[0]);
      const route = w.via ? await routeOf(legOf(w.via)) : null;
      if (!w.via || route?.first !== `${w.connection}.${w.tool}`) return afterNextLeg(name, w.effect_key, null, sent);
      // The account pinned when the call was made, recorded with its first leg; none recorded sends nothing.
      if (w.pin === null || w.pin === "none") return afterNextLeg(name, w.effect_key, null, sent);
      // The stored arguments carry the signature already; signing them again leaves them as they are.
      const nextLeg = await raw(`${name}:owner`, { ...legOf(route.then), args: w.args, via: w.via, ...(w.pin.startsWith("=") ? { account: w.pin.slice(1) } : {}), detachDecision: true, ...(w.gated ? { gatedReply: true as const } : {}), ...(w.destination ? { destination: w.destination } : {}) });
      return afterNextLeg(name, w.effect_key, key(`${name}:owner`).key, nextLeg);
    }
    if (call.via !== undefined) return raw(name, call);
    const route = await routeOf(call);
    if (!route) return raw(name, call);
    const given: Record<string, unknown> = call.args !== null && typeof call.args === "object" && !Array.isArray(call.args) ? { ...call.args } : {};
    const { account: named, ...args } = given;
    const then = legOf(route.then);
    // The second leg's account is fixed now, before either leg is reviewed: the one the call names, else the connection's default.
    const pinned = await pin(`${name}:account`, then.connection, named);
    const bind = pinned.startsWith("=") ? { account: pinned.slice(1) } : {};
    const leg = (step: string, at: { connection: string; tool: string }, o: { account?: string; reuse?: true; pin?: string; op?: string } = {}) =>
      raw(step, { ...at, args, via: `${call.connection}.${call.tool}`, ...o, ...(call.detachDecision ? { detachDecision: true } : {}), ...(call.epoch ? { epoch: call.epoch } : {}), ...(call.gatedReply ? { gatedReply: true as const } : {}), ...(call.destination ? { destination: call.destination } : {}) });
    // The first leg records the pin, so a resume after the owner's approval sends its second leg as this same account.
    const first = (step: string, reuse?: true) => leg(reuse ? `${step}:history` : step, legOf(route.first), { pin: pinned, ...(reuse ? { reuse, op: step } : {}) });
    const second = (step: string, p = pinned) => (p === "none" ? Promise.resolve<ToolResult>({ kind: "refused", code: "no_account", why: `${then.connection} had no account to send as when this call was made` }) : leg(step, then, p.startsWith("=") ? { account: p.slice(1) } : {}));
    const notRecorded = (r: ToolResult) => r.kind === "refused" && r.code === "not_recorded";
    // A box that lost a call's answer makes it again in a later epoch. Its first leg an earlier epoch made answers as it stands (one
    // the vendor proved could not reach goes on to the second leg as that leg pinned it, which finds its own earlier write); else a
    // second leg an earlier epoch sent with no first leg recorded answers. Each lookup comes before any check of the leg today.
    // The lookup and the send of the first leg record under one key (`op`), so a retried request finds whichever of them recorded the write.
    if (call.epoch) {
      const made = await first(name, true);
      if (!notRecorded(made)) {
        if (made.kind === "failed" && made.unreached) {
          // An account the call names is its own: one other than the earlier post's makes the owner leg refuse it as a conflict.
          if (typeof named === "string") return afterNextLeg(name, key(name).key, key(`${name}:owner`).key, await second(`${name}:owner`));
          const was = await tx((w) => w.tx.query("select w.rules->>'pin' as pin from core.write_ops o join core.writes w on w.workspace_id = o.workspace_id and w.id = o.write_id where o.workspace_id = $1 and o.step_key = $2", [w.ws, key(name).key]));
          return afterNextLeg(name, key(name).key, key(`${name}:owner`).key, await second(`${name}:owner`, z.string().parse(was.rows[0]?.pin)));
        }
        if (made.kind !== "refused") return made;
        // The first leg refused today (its connection turned off): a second leg an earlier epoch sent still answers.
        const owner = await leg(`${name}:recovered`, then, { ...bind, reuse: true });
        return notRecorded(owner) ? made : owner;
      }
      const again = await leg(`${name}:recovered`, then, { ...bind, reuse: true });
      if (!notRecorded(again)) return again;
    }
    const sent = await first(name);
    return unreached(sent) ? afterNextLeg(name, key(name).key, key(`${name}:owner`).key, await second(`${name}:owner`)) : sent;
  };
  const a: AttemptCtx = {
    ws: i.ws,
    agent: i.agent,
    task: i.task,
    attempt: ref.attempt,
    fence: ref.fence,
    item: i.item,
    gen: i.gen,
    effectKey: (name) => effectKey(i.item, name),
    authority: ref.authority,
    ...(ref.box ? { box: ref.box } : {}),
    inputs: inputs,
    inputsNow: () => tx((w) => inputsOf(w.tx, w.ws, i.item)),
    token: deps.mint(ref.attempt, ref.fence),
    step: (name, fn) => ctx.step(name, fn),
    heartbeat: () => ctx.heartbeat(),
    model: deps.model({ ref, item: i.item, step: ctx.step, effectKey: (name) => effectKey(i.item, name) }),
    tool,
    async conversationReply(name, said, o) {
      const replyTo = deps.replyTo;
      if (!replyTo) return undefined;
      // A plain read, not a journal step (every run's final would carry one): a replay that finds another target records a
      // different write under the same step, which the write record refuses as a conflict.
      const to = await tx((w) => replyTo(w.tx, w.ws, i.task, i.agent, ref.attempt));
      // An owner's chat answers from their account only where they wrote (a chat they continue on the Board, or answer an `ask` on it,
      // answers there): the same word the finish step's notice follows.
      if (to?.chat && !(await askedThere(to.chat))) return undefined;
      if (!to) return undefined;
      // A claim with no account names no sign-in to answer as: nothing goes out as whichever is linked now.
      if (!to.account) return { kind: "refused", code: "no_account", why: "the conversation's claim names no account to answer as" };
      // A reply to someone other than the owner (a bound run's) carries no private enrichment: no task statuses, no link previews.
      const bound = await tx(async (w) => isBound(await policyFor(w.tx, { ws: w.ws, policy: z.uuid().nullable().parse((await w.tx.query("select policy_id from core.attempts where workspace_id = $1 and id = $2", [w.ws, ref.attempt])).rows[0]?.policy_id ?? null) })));
      // A closed task the words name carries its status now.
      const text = bound ? said : await tx((w) => annotateClosedTasks(w.tx, w.ws, said));
      // The kernel names the conversation and the message answered; the agent gives only the words.
      // A chat never suspends on the write's approval or delivery: a self-task holds the wait.
      // The kernel's delivery (retarget, pacing) reads the raw outcome; the run gets the final one as its release gives it.
      const send = (step: string, at: { connection: string; tool: string }, on: ReplyTarget = to) => legs(step, { connection: at.connection, tool: at.tool, args: { conversation: on.conversation, message: on.message, text, ...(bound ? { preview: false } : {}) }, account: on.account, destination: on.conversation, ...(on.chat ? { detachDecision: true } : {}), ...(o?.gatedReply ? { gatedReply: true as const } : {}) });
      // The source's app answers where it can post; where it could not reach the conversation (`unreached`), the owner's own account does.
      let sent = to.first ? await send(name, to.first) : undefined;
      let last = name;
      // The leg the last send used, kept beside the target it went to: a paced retry re-sends under it, never under the target's fallback identity.
      let leg = to.first ?? to;
      if (!sent || unreached(sent)) {
        leg = to;
        sent = await send((last = to.first ? `${name}:owner` : name), to);
      }
      let target = to;
      // The vendor turned the reply away because its target went (deleted while the reply was on its way): the claim now answers
      // through the summoner's line that stands, once.
      // Compared with the message the failed write named (a replay may already read the new target), and journaled, so a replay
      // resumes the write it made.
      if (sent.kind === "failed") {
        const moved = ReplyTarget.nullable().parse(
          await ctx.step(`${name}:moved`, () =>
            tx(async (w) => {
              const was = z.string().safeParse((await w.tx.query("select args->>'message' as m from core.writes where workspace_id = $1 and effect_key = $2", [w.ws, effectKey(i.item, last)])).rows[0]?.m).data ?? to.message;
              const m = await replyTo(w.tx, w.ws, i.task, i.agent, ref.attempt);
              return m && m.conversation === to.conversation && m.message !== was ? m : null;
            }),
          ),
        );
        // Retarget the leg that failed: the first leg when it was the one tried, else the owner's account; one unreachable
        // again on the standing line hands over to the owner's account.
        if (moved && last === name && to.first) {
          leg = moved.first ?? to.first;
          sent = await send(`${name}:retarget`, leg, (target = moved));
          if (unreached(sent)) {
            leg = moved;
            sent = await send(`${name}:retarget:owner`, moved, target);
          }
        } else if (moved) {
          leg = moved;
          sent = await send(`${name}:retarget`, moved, (target = moved));
        }
      }
      // The account's per-chat pacer names when the same words may go again: when that is near, wait it out and re-send under
      // its own key (the refused write stays failed under its own). The hourly cap, or a far instant, keeps today's alert.
      for (let retry = 1; retry <= 2 && sent.kind === "failed"; retry++) {
        const until = pacedUntil(sent.error);
        if (!until || until.getTime() - deps.now().getTime() > PACED_WAIT_MS) break;
        await a.sleepUntil(`${name}:pace:wait:${retry}`, new Date(until.getTime() + PACED_MARGIN_MS));
        sent = await send(`${name}:pace${retry === 1 ? "" : `:${retry}`}`, leg, target);
      }
      // A refused or failed write left the conversation unanswered, so the channel still hears it.
      const held = sent.kind === "refused" && (sent.code === "delivery_unknown" || sent.code === "awaiting_owner");
      const final = await released(name, { connection: leg.connection, tool: leg.tool, args: null }, sent);
      return to.chat && (final.kind === "ok" || final.kind === "unknown" || held) ? { ...final, answered: true } : final;
    },
    comment: (name, text, on) =>
      local(`comment:${name}`, async (w) => {
        const target = on ?? i.task;
        await comment(w, target, { body: text, by: actor, effect: key(`comment:${name}`) });
        return startsWork(w, target, i.agent);
      }),
    createTask: (name, b) =>
      file(name, b).then((f) => {
        if ("kind" in f) throw new Error(`${f.code}: ${f.why}`);
        return f.id;
      }),
    fileOnce: (name, b) => file(name, b).then((f) => {
      if ("kind" in f) throw new Error(`${f.code}: ${f.why}`);
      return f;
    }),
    fileChecked: (name, b, check, after) => file(name, b, check, after),
    remind: (name, b) =>
      local(`remind:${name}`, (w) =>
        remind(w, { agent: i.agent, parent: b.on ?? i.task, due: b.due, note: b.note, body: b.body, check: b.check, by: actor, authority: ref.authority, key: effectKey(i.item, `remind:${name}`), item: i.item }),
      ),
    wake: (name, b) => local(`wake:${name}`, (w) => wake(w, { agent: i.agent, task: i.task, due: b.due, note: b.note, sender: actor, authority: ref.authority, key: effectKey(i.item, `wake:${name}`) })),
    assign: async (name, task, to) =>
      RefusalRow.nullable().parse(await local(`assign:${name}`, async (w): Promise<Refusal | null> => {
        const k = key(`assign:${name}`);
        // The settler (the agent of the module providing fleet_ops) moves any open agent task (a plain move; an owner-held one moves with its comment, in the tool's own locked step): it settles stuck work.
        const mine = await w.tx.query(
          `select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and (t.id = $3 or t.parent_id = $3
             or (${OPEN_TASK("t")} and t.assignee_agent_id is not null and exists (select 1 from core.agents a where a.workspace_id = t.workspace_id and a.id = $4 and a.settler and a.enabled)))
           for no key update of t`,
          [w.ws, task, i.task, i.agent],
        );
        if (!mine.rowCount) throw new Error("an attempt reassigns only its own task or a task under it, unless it is the settler's");
        const claim = await claimEffect(w, k.key, k.item, "assign");
        if (!claim.fresh) return RefusalRow.nullable().catch(null).parse(claim.result);
        const moved = await assign(w, task, { to: { agent: to }, by: actor, authority: ref.authority, needsRequest: true });
        const refused = "kind" in moved ? moved : null;
        await recordEffect(w, k.key, task, refused);
        return refused;
      })),
    // The step's effect is claimed and its answer recorded in the transaction that acts, so a re-run after a commit the
    // journal missed returns the first answer; the ops inside take a key of their own under it.
    act: (name, fn) =>
      local(`act:${name}`, async (w) => {
        const k = key(`act:${name}`);
        const claim = await claimEffect(w, k.key, k.item, "act");
        if (!claim.fresh) return claim.result;
        const out = await fn(w, { actor, authority: ref.authority, effect: { key: `${k.key}:op`, item: k.item } });
        await recordEffect(w, k.key, "act", out);
        return out;
      }),
    async replyMissed(name, note) {
      await tx(async (w) => {
        if (!(await holds(w.tx, ref))) return;
        await notice(w, i.task, { body: note, by: actor, effectKey: effectKey(i.item, `notice:${name}`), item: i.item });
        const number = await numberOf(w, i.task);
        await recordNotice(w.tx, w.ws, { source: "core", key: `summon-reply:${i.task}`, actor, task: i.task, notice: { kind: "alert", text: `Task #${number}: ${agentName.slice(0, 80)}'s answer to the conversation it was summoned in: ${note}`.slice(0, 4_000) } });
      });
    },
    async notice(name, text, on) {
      await tx(async (w) => {
        // A superseded attempt posts nothing.
        if (!(await holds(w.tx, ref))) return;
        await notice(w, on ?? i.task, { body: text, by: actor, effectKey: effectKey(i.item, `notice:${name}`), item: i.item });
      });
    },
    close: async (name, task, status, note, untouchedSince) =>
      await ctx.step(`close:${name}`, () =>
        tx(async (w) => {
          if (task === i.task) throw new Error("an attempt closes its own task through its result's close, at finish");
          // Both tasks are locked in id order, so two attempts closing each other's tasks never deadlock.
          for (const t of [task, i.task].sort()) await lockTask(w.tx, { ws: w.ws, task: t });
          await auth(w.tx, ref);
          if (untouchedSince && !(await w.tx.query(`select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and ${OPEN_TASK("t")} and t.updated_at < $3`, [w.ws, task, untouchedSince])).rowCount) return false;
          // The note is context on the task, in the close's own step: it wakes nobody, so the close starts no run.
          // The closer's note is the answer the task's requester hears with the close, after what was said on it before.
          const said = note ? { reply: note, earlier: await saidOn(w, task) } : undefined;
          if (note) await notice(w, task, { body: note, by: actor, effectKey: key(`close:${name}:note`).key, item: i.item });
          await close(w, task, status, actor, key(`close:${name}`), said);
          return true;
        }),
      ),
    ask: (name, question, route) => ask(name, question, route),
    origKey: ctx.origKey,
    async waitOn(name, o) {
      const wait = waitName(ctx.origKey, o.kind, name);
      const expires = typeof o.expiresAt === "function" ? await o.expiresAt() : o.expiresAt;
      await local(`wait:${o.kind}:${name}`, (w) => setWaiting(w, ref, { kind: o.kind, name: wait, expires_at: expires }));
      if ((await tx((w) => storedAt(w, wait))) === undefined) await ctx.waitFor(name, { kind: o.kind, expiresAt: o.expiresAt, schema: z.unknown() });
      const got = await local(`wait:${o.kind}:${name}:resumed`, async (w) => {
        const { payload } = await resolveWait(w, wait);
        await setWaiting(w, ref, null);
        return payload;
      });
      return Expired.safeParse(got).success ? "expired" : o.schema.parse(got);
    },
    async sleepUntil(name, when, pause) {
      await local(`sleep:${name}`, async (w) => {
        await setWaiting(w, ref, { kind: "timer", name, expires_at: when, ...(pause ? { pause } : {}) });
        // A plan-limit pause shows on the chat at once (the Board's task view reads the wait record), not at the next reconcile.
        if (pause) await emit(w, "attempt.paused", { task: ref.task, body: { state: pause.state }, sourceId: `attempt.paused:${ref.attempt}:${name}` });
      });
      await ctx.sleepUntil(name, when);
      await local(`sleep:${name}:woke`, async (w) => {
        await setWaiting(w, ref, null);
        if (pause) await emit(w, "attempt.resumed", { task: ref.task, sourceId: `attempt.resumed:${ref.attempt}:${name}` });
      });
    },
  };

  // One filing, journaled: a new task, or (with `dedupe`) the task already carrying its marker. `check` (the owner gate)
  // runs inside this same step, never before it: a replay returns the step's first answer, and a filing already made skips
  // the gate, so a connection reconnected since the first attempt cannot turn a filed task into a false refusal.
  const file = (name: string, { priority, labels, parent, dedupe, ...b }: Omit<NewTask, "parent"> & { priority?: Priority; labels?: string[]; parent?: TaskId; dedupe?: { marker: string; related: string[]; closed: boolean } }, check?: (w: W) => Promise<Refusal | undefined>, after?: (w: W, id: TaskId) => Promise<void>): Promise<Filed | Refusal> =>
    local(`createTask:${name}`, async (w): Promise<Filed | Refusal> => {
      // The tool checked the parent when it was named; held here, so the check governs the insert. Work filed under a
      // task asked of its agent from outside stays external: a check-in lends it no more authority.
      let authority = ref.authority;
      if (parent && parent !== i.task) {
        const own = await w.tx.query("select created_authority from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 for share", [i.ws, parent, i.agent]);
        if (!own.rowCount) throw new Error(`task ${parent} is no longer assigned to this agent`);
        if (own.rows[0]?.created_authority === "external") authority = "external";
      }
      // Take the numbering lock after the parent's share lock (the order every filing has always used) and before the gate's
      // sign-in lock: `priorFiling` and `createTask` take it too, and two concurrent filings for one outage must never hold the
      // sign-in lock while waiting for it.
      await lockNumbering(w.tx, w.ws);
      if (dedupe) {
        const prior = await priorFiling(w, dedupe, actor);
        if (prior) return { id: prior.id, prior: { number: prior.number, status: prior.status, recorded: prior.recorded } };
      }
      const markers = dedupe ? [...new Set([...(b.markers ?? []), filingKey(dedupe.marker)])] : b.markers;
      const effect = key(`createTask:${name}`);
      // A filing whose effect already made the task (a retried step) returns it as it stands: someone may have changed it since.
      const made = (await w.tx.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [i.ws, effect.key])).rowCount === 1;
      // A filing already on the board (this step's effect, or a prior marker) is not gated again: the owner has it.
      if (!made && check) {
        const bad = await check(w);
        if (bad) return bad;
      }
      // An owner-decision task stays with the manager the Steward named: a team address must not route it to a member
      // the owner-decision route would not recognise as that manager.
      const id = await createTask(w, { ...b, ...(markers ? { markers } : {}), parent: parent ?? i.task, by: actor, authority, effect, route: b.ownerDecision !== true });
      if (after) await after(w, id);
      // Priority and labels commit with the task.
      if (!made && (priority || labels?.length)) {
        const r = await plan(w, id, { ...(priority ? { priority } : {}), ...(labels?.length ? { labels } : {}) }, actor);
        if ("code" in r) throw new Error(`task ${id}: ${r.why}`);
      }
      return { id };
    }).then((v) => ("kind" in v ? v : Filed.parse(v)));

  // A2 then the reply wait; the answer lives in core.wait_results, so a retry or successor of the item finds it.
  const ask = async (name: string, question: string, route?: AskRoute): Promise<{ reply: string; operator?: true } | "expired" | Refusal> => {
    const wait = waitName(ctx.origKey, "reply", name);
    const asked = Asked.parse(
      await ctx.step(`ask:${name}`, () =>
        tx(async (w) => {
          if ((await storedAt(w, wait)) !== undefined) return { expiresAt: null };
          await auth(w.tx, ref);
          const k = key(`ask:${name}`);
          const claim = await claimEffect(w, k.key, k.item, "ask");
          let rec: z.infer<typeof AskRecord>;
          if (claim.fresh) {
            const target = await questionTarget(w, i.task, route);
            if (target.refusal) {
              await w.tx.query("delete from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, k.key]);
              return { refused: { code: "notify_limit", why: target.refusal } };
            }
            const asked = await comment(w, i.task, { body: question, by: actor });
            const body = { kind: "child.needs", child: i.task, number: await numberOf(w, i.task), question };
            const requester = await tellRequester(w, i.task, { question: route }, { key: wait, item: i.item, title: `Answer a question: ${question.slice(0, 80)}`, body, notice: { ...askNotice(question, wait), ...(route?.subject ? { subject: route.subject } : {}) }, by: actor, authority: ref.authority, to: target.to });
            rec = { requester, expiresAt: new Date(w.now().getTime() + replyExpiryMs).toISOString() };
            await recordEffect(w, k.key, asked, rec);
          } else rec = AskRecord.parse(claim.result);
          await setWaiting(w, ref, { kind: "reply", name: wait, expires_at: rec.expiresAt });
          await waitOn(w, i.task, { kind: "reply", run: ref.attempt, wait, requester: RequesterRow.parse(rec.requester) });
          return { expiresAt: rec.expiresAt };
        }),
      ),
    );
    if ("refused" in asked) return refuse(asked.refused.code, asked.refused.why);
    if (asked.expiresAt && (await tx((w) => storedAt(w, wait))) === undefined) await ctx.waitFor(name, { kind: "reply", expiresAt: new Date(asked.expiresAt), schema: z.unknown() });
    // Under the task lock a reply and an expiry are exclusive: whichever is stored first is the result, for every replay.
    const got = Result.parse(
      await local(`ask:${name}:resumed`, async (w) => {
        const r = await resolveWait(w, wait);
        const result = Result.parse(r.payload);
        if (r.expired) await applyTask(w, i.task, { kind: "wait_expired", wait }, actor);
        await setWaiting(w, ref, null, "expired" in result ? ref.authority : lowest([ref.authority, result.authority]));
        return result;
      }),
    );
    if ("expired" in got) return "expired";
    ref.authority = lowest([ref.authority, got.authority]);
    a.authority = ref.authority;
    return { reply: got.body, ...(got.operator ? { operator: got.operator } : {}) };
  };
  return a;
}

/**
 * The attempt as a box's call acts for it, while the attempt waits on that box (ADR 0024): `ref` is the item's owner as the
 * box token resolves it now. Its step just runs: no call from a box is ever replayed, and every effect a call makes is keyed
 * (the write record by its effect key and state, local actions by their effect claims), so a call asked twice acts once.
 * Nothing here waits: a box's tools detach their decisions and deliveries.
 */
export function boxAttempt(deps: AttemptDeps): (ref: AttemptRef, item: string, sandbox: string) => Promise<AttemptCtx | undefined> {
  const replyExpiryMs = deps.replyExpiryMs ?? 7 * 86_400_000;
  return async (ref, item, sandbox) => {
    const r = await deps.store.tx(async (tx) => {
      const meta = await tx.query(
        `select wi.origin_key, wi.exec_gen, g.name, a.waiting->>'name' as waiting from core.work_items wi join core.agents g on g.workspace_id = wi.workspace_id and g.id = wi.agent_id
         join core.attempts a on a.workspace_id = wi.workspace_id and a.id = $3 and a.work_item = wi.id and a.state = 'running' and a.fence = $4
         where wi.workspace_id = $1 and wi.id = $2`,
        [ref.ws, item, ref.attempt, ref.fence],
      );
      const origKey = z.string().optional().parse(meta.rows[0]?.origin_key);
      // The attempt lends its authority only while it waits on this very box (its wait, or the wait for its late stop).
      const wait = waitName(origKey ?? "", "sandbox", sandbox);
      const waiting = z.string().nullable().optional().parse(meta.rows[0]?.waiting);
      if (!origKey || (waiting !== wait && waiting !== `${wait}:late`)) return undefined;
      // And only to the box's generation that asked: a relaunch retires the old one, reads included.
      if (!(await boxHolds(tx, ref))) return undefined;
      const inputs = await inputsOf(tx, ref.ws, item);
      return { inputs, authority: lowest([ref.authority, ...inputs.map((n) => n.authority)]), origKey, gen: z.number().parse(meta.rows[0]?.exec_gen), name: z.string().parse(meta.rows[0]?.name) };
    });
    if (!r) return undefined;
    // As the attempt handler lowers it: an input that joined the item while the box ran lowers what its calls may do.
    const never = (): never => {
      throw new Error("a call from a box never waits: its tools detach (ADR 0024)");
    };
    const ctx: CtxStep = { runId: ref.attempt, origKey: r.origKey, step: (_name, fn) => fn(), heartbeat: async () => {}, waitFor: never, sleepUntil: never };
    return contextFor(deps, { replyExpiryMs, i: { ws: ref.ws, agent: ref.agent, task: ref.task, item, gen: r.gen }, ref: { ...ref, authority: r.authority }, agentName: r.name, inputs: r.inputs, ctx });
  };
}

async function superseded(w: W, ref: AttemptRef): Promise<boolean> {
  const { rows } = await w.tx.query("select state, fence from core.attempts where workspace_id = $1 and id = $2", [w.ws, ref.attempt]);
  return rows[0]?.state !== "running" || rows[0]?.fence !== ref.fence;
}

// Who holds a work item now: `live` while its pending row has a live run and AUTH(run)'s task and agent clauses hold.
// It never needs the attempt row (A1 creates it only at handler entry), so between a successor's spawn and its first
// claim the item is still live; `ref` is that run's attempt once it exists.
export async function itemOwner(tx: Tx, ws: WorkspaceId, item: string): Promise<{ live: boolean; ref: AttemptRef | null }> {
  const { rows } = await tx.query(
    `select p.live_run, a.id as attempt, a.fence, a.authority, a.agent_id, a.task_id,
            (t.assignee_agent_id = p.agent_id and ${OPEN_TASK("t")} and g.enabled) as holds
     from core.pending p
     join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id
     join core.agents g on g.workspace_id = p.workspace_id and g.id = p.agent_id
     left join core.attempts a on a.workspace_id = p.workspace_id and a.id = p.live_run and a.state = 'running'
     where p.workspace_id = $1 and p.item = $2`,
    [ws, item],
  );
  const r = OwnerRow.parse(rows[0] ?? { live_run: null, attempt: null, fence: null, authority: null, agent_id: null, task_id: null, holds: false });
  const live = r.live_run !== null && r.holds === true;
  if (!live || r.attempt === null || r.fence === null || r.authority === null || r.agent_id === null || r.task_id === null) return { live, ref: null };
  return { live, ref: { ws, agent: r.agent_id, task: r.task_id, attempt: AttemptId.parse(r.attempt), fence: r.fence, authority: r.authority } };
}
const OwnerRow = z.object({
  live_run: z.string().nullable(),
  attempt: z.string().nullable(),
  fence: z.number().nullable(),
  authority: Authority.nullable(),
  agent_id: AgentId.nullable(),
  task_id: TaskId.nullable(),
  holds: z.boolean().nullable(),
});

// A chat run answering the owner's word from a channel says it started (the kernel's `chat.working`, naming that
// connection), so the notice queue shows the owner "typing…" there. Once per run.
function askedOn(inputs: Input[]): string | undefined {
  const asked = inputs.findLast((n) => n.authority === "owner" && ownerSaid(n.sender))?.sender;
  return asked?.kind === "connector" ? asked.connection : undefined;
}

async function chatWorking(w: W, r: { agent: AgentId; task: TaskId; attempt: string }, connection: string) {
  // Any of the agent's chats, its main-timeline one and a thread's: the owner sees "typing…" where they wrote.
  const chat = await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 and chat_agent = $3", [w.ws, r.task, r.agent]);
  if (!chat.rowCount) return;
  await emit(w, "chat.working", { task: r.task, body: { connection }, sourceId: `chat.working:${r.attempt}` });
}

// An agent's answer on its own chat goes back to the channel the owner asked on: when the owner's last word to this run
// (an answer to its `ask`, else the last of the inputs it answers, frozen with its item so a retry answers the same) came in
// through a channel (an attested connection), the answer is a `reply` notice to that connection's channel first, sent at
// once (a run no word of theirs started answers where they last wrote there). A chat the owner keeps on the Board stays there.
// One notice per run.
// The owner's word this run answers, as a channel's actor: their answer to its `ask` (the stored answer's sender), else the last of
// the inputs it answers, else where they last wrote on the chat. Undefined when the Board is where they spoke.
async function askedBy(w: W, r: { task: TaskId; origKey: string }, inputs: Input[]): Promise<Actor | undefined> {
  const answered = await w.tx.query("select payload->'sender' as sender, at from core.wait_results where workspace_id = $1 and starts_with(wait, $2 || ':reply:') and payload ? 'sender' order by at desc limit 1", [w.ws, r.origKey]);
  const answer = Actor.safeParse(answered.rows[0]?.sender);
  // A run the owner's word did not start (their reminder, a wait's answer) answers where they last wrote on this chat.
  const { rows } = await w.tx.query(`select author, at from core.comments where workspace_id = $1 and task_id = $2 and kind = 'comment' and authority = 'owner'
       and ${OWNER_AUTHOR_SQL("author")} order by at desc, id desc limit 1`, [w.ws, r.task]);
  const wrote = Actor.safeParse(rows[0]?.author);
  const last = wrote.success && ownerSaid(wrote.data) ? wrote.data : undefined;
  // A wait's answer leads unless the owner wrote since (a resumed item keeps its key, so an older answer can be on it).
  const newer = rows[0] && answered.rows[0] && new Date(rows[0].at) > new Date(answered.rows[0].at);
  if (answer.success && ownerSaid(answer.data)) return newer ? last : answer.data;
  return inputs.findLast((n) => n.authority === "owner" && ownerSaid(n.sender))?.sender ?? last;
}
async function replyToChannel(w: W, r: Pick<AttemptRef, "agent" | "task" | "attempt">, reply: string, actor: Actor, asked: Actor | undefined) {
  if (asked?.kind !== "connector") return;
  // Any of the agent's chats answers on its connection: the DM's one (`agents.chat_task`) and a thread's. A task, or a chat
  // since reassigned, does not.
  const chat = await chatOf(w, r.task);
  if (!chat) return;
  // Its own dedupe key: two turns answering the same words both reach the owner.
  await recordChatReply(w, { chat, agent: r.agent, key: `chat.reply:${r.attempt}`, actor, text: reply, via: asked.connection });
}

// The notice an ask sends the owner: its words and the form's question (the Board's form marker never goes out) and, when it is
// one question with options, those options (a channel offers them as one-tap answers; the numbered list carries them as words).
// A form of several questions goes as their words, answered on the Board or in the owner's own words.
export function askNotice(question: string, wait: string): { kind: "decision"; text: string; dedupe_key: string; questions?: string[] } {
  const form = askForm(question);
  const asked = form.questions.filter((q) => q.question !== form.text);
  const whole = [form.text, ...(asked.length === 1 ? [asked[0]?.question ?? ""] : asked.map((q, i) => `${i + 1}. ${q.question}`))].filter(Boolean).join("\n\n") || "(a question)";
  const text = whole.slice(0, 4000);
  const one = form.questions.length === 1 ? form.questions[0] : undefined;
  const options = one && !one.multi ? one.options.map((o) => o.trim().slice(0, 200)).filter(Boolean) : [];
  // Options only beside the whole question: a clipped one is answered where it is read whole.
  // Its own wait is its sameness: the same words asked again with other choices are a new question, never the queue's repeat.
  return { kind: "decision", text, dedupe_key: wait.slice(0, 200), ...(options.length && whole.length === text.length ? { questions: options } : {}) };
}

