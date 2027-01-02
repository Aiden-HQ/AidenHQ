import { argsDigest, canonicalJson, writeDigest } from "@aidenhq/core-sdk";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { effectKey, waitName, type Engine, type StepCtx } from "../engine/index.ts";
import { append, recordNotice } from "../events/index.ts";
import { Actor, AgentId, AttemptId, Authority, refuse, ToolOutside, TaskId, UserId, Visibility, WorkspaceId, WriteId, type AttemptRef, type Input, type Refusal, errText, OPEN_TASK, log } from "../kinds/index.ts";
import { actionOf, holds, holdsUnderTaskLock, normalizedArgs, PolicyRefused, provenanceOfWrite, type Authorized, type Verdict } from "../policy/index.ts";
import { lockNumbering, type Store, type Tx } from "../store/index.ts";
import { signedFieldsIn, signedPaths, withField, fieldAt, SIGN_AS, signatureAs, type SignAs } from "@aidenhq/core-sdk";
import { writeStep, type WriteEvent, type WriteState } from "./decide.ts";
import { agentSignature, signText, SYSTEM_SIGNER } from "./signature.ts";
import { collapse, proves, quotedFromWrite, targetOf } from "./readback.ts";
import { defaultPorts, type AskSeams, type Executor, type ResumeCheck, type ReviewHook, type SendGate, type TaskWaits, type ToolCall, type ToolPorts, type ToolResult, type ToolStep, type WriteRecord } from "./types.ts";
import { isOwner, ownerId } from "../identity/index.ts";
import { boardLinks, outsideCode, toPersonProblem } from "../text/index.ts";

const SignAsOf = z.enum(SIGN_AS);
type Refused = Extract<Verdict, { kind: "refused" }>;
type WriteDeps = {
  store: Store;
  engine: Engine;
  taskWaits: TaskWaits;
  executor: Executor;
  review: ReviewHook;
  asks: AskSeams;
  // The recheck before `sending` for writes the owner did not approve; absent, every such write proceeds.
  gate?: SendGate;
  ports?: ToolPorts;
  // Kernel-composed receipts that may be written with no attempt (a tool on any connection when `connection` is absent).
  // Read at each write: a module turned on live brings its channel's tools.
  systemTools?: () => readonly { connection?: string; tool: string }[];
  // A module's own kill switch, read when a resumed write is reauthorized.
  pausedBy?: (module: string) => { key: string; default: boolean } | undefined;
  // `effect`, `account`, `gated` and `write` (the stored write a claim rechecks) are the request step's host facts.
  authorize(tx: Tx, ref: AttemptRef, call: { connection: string; tool: string; args?: unknown; via?: string; account?: string; destination?: string | null; effect?: string; gated?: boolean; write?: { policy: string | null; ask: string | null; capabilityVersion: number | null } }): Promise<Authorized | Refused>;
  // A module's own call outside an attempt, as its `calls.as` agent (E8).
  authorizeAgent?(tx: Tx, ws: WorkspaceId, by: { module: string; agent: string; of?: string[] }, call: { connection: string; tool: string; args?: unknown; account?: string; destination?: string | null; effect?: string }, authority: Authority): Promise<Authorized | Refused>;
  // The signature template, per workspace (settings binds it to `agent_signature`).
  signature(ws: WorkspaceId): string;
  // The Board's address, which a signed text's links to Board pages carry.
  board?: string;
  // How a write goes at intent, read in the intent transaction (settings binds it to autonomy): run it, have the
  // reviewer decide, or have the reviewer read it and the owner decide. Absent, only destructive writes are reviewed.
  route?(tx: Tx, ws: WorkspaceId, access: "write" | "destructive"): Promise<Route>;
  // Seconds.
  decisionExpiry: number;
  deliveryExpiry: number;
  now(): Date;
};
export type ToolAttempt = AttemptRef & {
  item: string;
  runId: string;
  origKey: string;
  agentName: string;
  inputs: Input[];
  step: StepCtx["step"];
  waitFor: StepCtx["waitFor"];
};
// `channel`: the owner's own button on an owner channel (Telegram), which the kernel accepts only from an event it verified as the attested owner's.
export type Decider = { user: UserId } | { device: string } | { channel: string };

// Longer than any vendor call: a `sending` claim untouched this long has no live sender.
const ABANDONED_MS = 15 * 60_000;
/** An attempt's write still in `intent` this long after its run ended, with no decision and no run holding its item, was never going to be reviewed. */
const INTENT_ABANDONED_MS = 60 * 60_000;

/** The typed wait's key for a write's delivery. */
const deliveryKey = (id: string) => `write:${id}`;
/** The typed wait's source for the write record's own facts: a module name never holds a colon. */
const WRITES_SOURCE = "core:writes";
/** Automatic checks of an unknown write end this long after it became unknown. */
const PROOF_WINDOW_DAYS = 7;
/** An agent's `write.unresolved` input no run holds still owes the write this long after it arrived; then the owner is asked. */
const UNRESOLVED_IDLE_MS = 60 * 60_000;

const WriteRow = z.object({
  id: WriteId,
  task_id: TaskId.nullable(),
  agent_id: AgentId.nullable(),
  origin: z.object({ kind: z.string(), request: z.object({ plan: z.string().optional(), reviewReason: z.string().optional() }).loose().optional() }).loose().nullable(),
  attempt_id: z.string().nullable(),
  claimed_by: z.string().nullable(),
  connection: z.string(),
  tool: z.string(),
  account: z.string().nullable(),
  args: z.unknown(),
  rendered: z.unknown(),
  digest: z.string(),
  effect_key: z.string(),
  authority: Authority,
  state: z.enum(["intent", "awaiting_decision", "sending", "delivered", "failed", "unknown", "refused", "cancelled"]),
  outcome: z.unknown(),
  updated_at: z.date(),
  created_at: z.date(),
  unknown_at: z.date().nullable(),
  sending_at: z.date().nullable(),
  proof_ended_at: z.date().nullable(),
  closed_at: z.date().nullable(),
  wait_task: TaskId.nullable(),
  rules: z.object({ access: z.string(), review: z.string(), rule: z.string().optional(), signs: z.string().nullable(), via: z.string().optional(), pin: z.string().optional(), boundReply: z.literal(true).optional(), gated: z.literal(true).optional(), destination: z.string().optional(), ownerGranted: z.literal(true).optional() }).nullable(),
  visibility: Visibility.nullable(),
  unreached: z.boolean(),
  policy_id: z.uuid().nullable(),
  ask_id: z.uuid().nullable(),
  capability_version: z.number().nullable(),
});
type WriteRow = z.infer<typeof WriteRow>;
const ModuleOrigin = z.object({ kind: z.literal("module"), module: z.string(), agent: z.string(), authority: Authority, app: z.string().optional(), of: z.array(z.string()).optional() }).loose();
const OwnerOrigin = z.object({ kind: z.literal("owner"), user: UserId }).loose();
const DecisionRow = z.object({
  id: z.string(),
  task_id: TaskId,
  write_id: WriteId,
  origin_key: z.string(),
  digest: z.string(),
  state: z.enum(["pending", "approved", "rejected", "expired", "cancelled"]),
  expires_at: z.date(),
});
type DecisionRow = z.infer<typeof DecisionRow>;
// A write's approval: its one decision row (unique per write). `lapsed`: past its deadline by the database's clock.
const Approval = DecisionRow.extend({ lapsed: z.boolean() });
const Decided = z.object({ decision: z.enum(["approve", "reject", "expired"]) });
const Resolved = z.object({ outcome: z.enum(["delivered", "failed"]) });
const ToolResultRow = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok"), result: z.unknown() }),
  z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() }),
  z.object({ kind: z.literal("failed"), error: z.string(), unreached: z.literal(true).optional() }),
  z.object({ kind: z.literal("unknown") }),
]);
const Refused = z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() });
const Resumable = z.discriminatedUnion("kind", [
  Refused,
  z.object({ kind: z.literal("done"), result: z.unknown() }),
  z.object({ kind: z.literal("go"), access: z.string(), review: z.string(), rule: z.string().optional(), signs: z.string().nullable(), via: z.string().optional(), ownerGranted: z.literal(true).optional() }),
]);
const ToolResultOut = ToolResultRow.or(Refused);
const Verdict = z.object({ decision: z.enum(["approve", "escalate", "reject"]), reason: z.string() });
// `signed`: the field signed and the exact signature appended, recorded so the executor checks the text it sends against
// the signature it was signed with, whatever the template is by then.
type Signed = { field: string; signature: string };
type Request = { kind: "request"; call: ToolCall; account: string | undefined; args: unknown; rendered: unknown; digest: string; signed: Signed | null; as: SignAs };
type ResumeAuth = (tx: Tx, w: WriteRow) => Promise<string | undefined>;
// The rules a write was recorded under; the claim refuses if the tool's rules changed since. A write recorded before
// tools carried a `rule` (migration 0011) has none, and was made under what every tool then had: 'ai', 0011's default.
// `via`: the routed tool whose grant authorized this leg (`ToolCall.via`): the claim and a resume authorize through it again.
// `pin`: on a route's first leg, its second leg's account as the call pinned it, so a resume sends as that account.
// `boundReply`: the summoned task's own reply, which owns its ask's one reply; `gated`: recorded by `core.answer` after its gate.
type Rules = { access: string; review: string; rule?: string | undefined; signs: string | null; via?: string | undefined; pin?: string | undefined; boundReply?: true | undefined; gated?: true | undefined; discloses?: true | undefined; destination?: string | undefined; ownerGranted?: true | undefined };
const ruleOf = (r: Rules) => r.rule ?? "ai";
const sameRules = (a: Rules, b: Rules) => a.access === b.access && a.review === b.review && ruleOf(a) === ruleOf(b) && a.signs === b.signs && a.via === b.via && a.ownerGranted === b.ownerGranted;
// An earlier epoch's write that stands for its call: one still settling, delivered or unknown, or a route's first leg the vendor
// proved could not reach (its route went on to the second leg, which is found by its own place). Only a first leg carries `pin`.
const MADE = "(w.state in ('intent', 'awaiting_decision', 'sending', 'delivered', 'unknown') or (w.state = 'failed' and w.unreached and w.rules ? 'pin'))";
const changed = (): Refusal => refuse("policy_changed", "the tool's access, review or signing rule changed since this write was recorded");
export type Route = "run" | "review" | "review_then_owner";
type First = { kind: "read"; result: ToolResult } | ({ kind: "write"; id: WriteId; review: "none" | "destructive"; route?: Route } & Rules) | Refusal;
type Gate = { kind: "go" } | { kind: "decision"; id: string } | Refusal;
// Who a write's intent belongs to: an attempt (its row's attempt, task and agent), an allow-listed system receipt, or
// an action the owner started from their own session.
type Owner =
  | { kind: "attempt"; ref: AttemptRef; authority: Authority }
  | { kind: "system"; run: string }
  | { kind: "owner"; user: UserId }
  | { kind: "module"; module: string; agent: string; authority: Authority; app?: string; of?: string[] };

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** An app write's effect key: one per app and request id, whoever owns the app now, so a retry never sends twice. */
export const appEffectKey = (app: string, request: string) => sha256(`app:${app}:${request}`);
/** A module write's effect key (moduleWrite) under its own key. */
export const moduleEffectKey = (module: string, key: string) => sha256(`module:${module}:${key}`);
/** Who opened an owner decision on a write: the AI reviewer escalating it, or the install's autonomy holding it for the owner. */
type OpenedBy = "reviewer" | "autonomy";
const event = (tx: Tx, ws: WorkspaceId, kind: string, id: string, actor: Actor, task: TaskId | null, body: unknown = {}) =>
  append(tx, ws, { source: "core", sourceId: `${kind}:${id}`, kind, actor, ...(task ? { taskId: task } : {}), body });

// Every decision the owner is asked for is announced, once per opening. The notice holds only who asks for what (agents read
// notice history); the notice queue adds the reviewer's reason, the request and the buttons when it hands it to a channel.
const Announced = z.object({ expires_at: z.date(), connection: z.string(), tool: z.string(), name: z.string().nullable() });
async function announce(tx: Tx, ws: WorkspaceId, o: { decision: string; actor: Actor; task: TaskId }): Promise<void> {
  const { rows } = await tx.query(
    `select d.expires_at, w.connection, w.tool, g.name from core.decisions d
     join core.writes w on w.workspace_id = d.workspace_id and w.id = d.write_id
     left join core.agents g on g.workspace_id = w.workspace_id and g.id = w.agent_id
     where d.workspace_id = $1 and d.id = $2`,
    [ws, o.decision],
  );
  const r = Announced.parse(rows[0]);
  const text = `${r.name ?? "An agent"} wants to ${r.tool} on ${r.connection}.`;
  // A carried approval that lapsed opens the same decision again, with a new deadline: a new notice.
  const key = `decision:${o.decision}:${r.expires_at.toISOString()}`;
  await recordNotice(tx, ws, { source: "core", key, actor: o.actor, task: o.task, notice: { kind: "decision", text, dedupe_key: key, decision: o.decision } });
}

// Every transaction here that touches a task's attempt, decision or write locks the task first, the order assign and close
// take, so an owner's decision racing a reassignment waits instead of deadlocking.
const lockTask = (tx: Tx, ws: WorkspaceId, task: TaskId) => tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [ws, task]);

// An approval is a task state plus a decision row. The row is the truth: the write's `awaiting_decision` follows it
// (here through `ask` and `answered`; `cancelForRun` and `importWrite` set both together), and every check of whether a
// write is asked about or approved reads the row.
async function approvalOf(tx: Tx, ws: WorkspaceId, w: { id: string; digest: string }): Promise<z.infer<typeof Approval> | undefined> {
  const { rows } = await tx.query("select *, expires_at <= now() as lapsed from core.decisions where workspace_id = $1 and write_id = $2", [ws, w.id]);
  if (!rows[0]) return undefined;
  const approval = Approval.parse(rows[0]);
  // A write's digest never changes, so a decision on another digest is corruption: nothing about it may count or send.
  if (approval.digest !== w.digest) throw new Error(`decision ${approval.id} is bound to another request than write ${w.id}`);
  return approval;
}

async function loadWrite(tx: Tx, ws: WorkspaceId, id: string): Promise<WriteRow> {
  const { rows } = await tx.query(
    "select id, task_id, agent_id, origin, attempt_id, claimed_by, connection, tool, account, args, rendered, digest, effect_key, authority, state, outcome, updated_at, created_at, unknown_at, sending_at, proof_ended_at, closed_at, wait_task, rules, visibility, unreached, policy_id, ask_id, capability_version from core.writes where workspace_id = $1 and id = $2",
    [ws, id],
  );
  return WriteRow.parse(rows[0]);
}

// One write transition: the reducer says where it may go, the conditional UPDATE makes sure nobody moved it first.
// `body`: typed facts on the transition's event (never text): `by: "reviewer"` on a write the AI reviewer refused.
async function moveRow(tx: Tx, ws: WorkspaceId, w: { id: string; state: WriteState; task_id: TaskId | null }, e: WriteEvent, actor: Actor, outcome?: unknown, body?: { by: "reviewer" }): Promise<string> {
  const t = writeStep(w.state, e);
  if (t.kind === "refused") throw new Error(`write ${w.id}: ${t.why}`);
  const r = await tx.query(
    // `unknown_at` is set once, on the first move to `unknown`: a resume claim or a re-entry never restarts its window.
    "update core.writes set state = $4, outcome = coalesce($5, outcome), updated_at = now(), unknown_at = case when $4 = 'unknown' then coalesce(unknown_at, now()) else unknown_at end, sending_at = case when $4 = 'sending' then now() else sending_at end where workspace_id = $1 and id = $2 and state = $3",
    [ws, w.id, t.from, t.state, outcome === undefined ? null : JSON.stringify(outcome)],
  );
  if (!r.rowCount) throw new Error(`write ${w.id} moved away from ${t.from} concurrently`);
  // Events carry the state only: the vendor's result stays on the write row, behind the write's own access.
  if (t.event) await event(tx, ws, t.event, w.id, actor, w.task_id, body);
  return t.state;
}

/**
 * Cancels a run's pending decisions and the writes awaiting them (a supersede, the owner's Stop), each write through its own
 * transition, so the log holds one `decision.cancelled` and one `write.cancelled` for each. A decision a self-task holds
 * outlives the run that made the write: the owner still decides it there. Under the task lock the caller holds; every row is
 * locked before the event head, the order a write's other transitions take.
 */
export async function cancelForRun(tx: Tx, ws: WorkspaceId, run: string): Promise<void> {
  const decisions = await tx.query(
    `update core.decisions d set state = 'cancelled' from core.writes x
     where d.workspace_id = $1 and x.workspace_id = $1 and x.id = d.write_id and x.attempt_id = $2 and d.state = 'pending' and x.wait_task is null
     returning d.id, d.task_id, d.write_id`,
    [ws, run],
  );
  const writes = await tx.query("select id, task_id from core.writes where workspace_id = $1 and attempt_id = $2 and state = 'awaiting_decision' and wait_task is null order by id for no key update", [ws, run]);
  const system: Actor = { kind: "system" };
  // A write under a request policy never awaits a decision, so these settle no ask.
  for (const r of writes.rows) await moveRow(tx, ws, { id: String(r.id), state: "awaiting_decision", task_id: TaskId.nullable().parse(r.task_id) }, { kind: "decided", decision: "cancelled" }, system);
  for (const r of decisions.rows) await event(tx, ws, "decision.cancelled", String(r.id), system, TaskId.parse(r.task_id), { write: String(r.write_id) });
}

function result(w: WriteRow): ToolResult {
  switch (w.state) {
    case "delivered":
      return { kind: "ok", result: w.outcome };
    case "failed":
      return { kind: "failed", error: z.string().catch("the vendor refused the write").parse(w.outcome), ...(w.unreached ? { unreached: true as const } : {}) };
    case "refused":
    case "cancelled":
      return { kind: "refused", code: w.state, why: `the write was ${w.state}` };
    case "unknown":
      return { kind: "unknown" };
    case "intent":
    case "awaiting_decision":
    case "sending":
      throw new Error(`write ${w.id} has no result yet (${w.state})`);
    default: {
      const never: never = w.state;
      return never;
    }
  }
}

const recordOf = (w: WriteRow): WriteRecord => ({
  id: w.id,
  connection: w.connection,
  tool: w.tool,
  ...(w.account ? { account: w.account } : {}),
  args: w.args,
  ...(w.rendered !== null ? { rendered: w.rendered } : {}),
  digest: w.digest,
  effectKey: w.effect_key,
  authority: w.authority,
  policy: w.policy_id,
});

// The signature goes on the declared field before the digest, so a decision binds to exactly what is sent.
function signed(args: unknown, field: string | null, template: string, agent: string, as: SignAs, board: string | undefined): { kind: "signed"; args: unknown; signed: Signed | null } | Refusal {
  if (!field) return { kind: "signed", args, signed: null };
  if (args === null || typeof args !== "object" || Array.isArray(args)) return refuse("bad_args", `the tool signs ${field}: pass an object`);
  // A write that leaves the signed field out sends nothing in it, so there is nothing to sign; one that sets it signs it.
  // `field` may name several paths (a review's body and each line comment's body): every text found is signed.
  const found = signedFieldsIn(args, field);
  if (!found.length) return { kind: "signed", args, signed: null };
  let out: Record<string, unknown> = { ...args };
  for (const at of found) {
    const text = fieldAt(args, at);
    if (typeof text !== "string" || !text.trim()) return refuse("bad_args", `${at} is empty: write the message`);
    // A plain-text field shows no Markdown, so its links read `label (address)`, as the signature's does.
    const linked = boardLinks(text, board);
    out = withField(out, at, signText(template, agent, as === "plain" ? outsideCode(linked, (prose) => signatureAs(prose, as)) : linked, as));
  }
  return { kind: "signed", args: out, signed: { field, signature: agentSignature(template, agent, as) } };
}

/** The refusal for a signed text an agent may not send to a person, or undefined when every text may go. */
async function unfit(store: Store, ws: WorkspaceId, call: ToolCall, args: unknown, field: string): Promise<Refusal | undefined> {
  const { rows } = await store.pool.query("select sends->>'to_person' = 'true' as person from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, call.connection, call.tool]);
  if (rows[0]?.person !== true) return undefined;
  for (const at of signedFieldsIn(args, field)) {
    const text = fieldAt(args, at);
    const problem = typeof text === "string" ? toPersonProblem(text) : null;
    if (problem) return refuse("bad_args", `${at} may not go out as written: ${problem}`);
  }
  return undefined;
}

function actorOf(o: Owner): Actor {
  switch (o.kind) {
    case "attempt":
      return { kind: "agent", agent: o.ref.agent, attempt: o.ref.attempt };
    case "system":
      return { kind: "system" };
    case "owner":
      return { kind: "user", user: o.user };
    case "module":
      return { kind: "system" };
    default: {
      const never: never = o;
      return never;
    }
  }
}

// What a write is rechecked as at claim: the stored request under its stored policy and ask, never the run's word.
const storedCall = (w: WriteRow) => ({ connection: w.connection, tool: w.tool, args: w.args, account: w.account ?? "default", effect: w.effect_key, gated: w.rules?.gated === true, destination: w.rules?.destination ?? null, write: { policy: w.policy_id, ask: w.ask_id, capabilityVersion: w.capability_version } });
const noCard = { kind: "refused" as const, code: "review_refused", why: "work for someone other than the owner is never held for the owner's decision" };

/** How a refusal that is the owner's own decision on a write (rejected, expired, cancelled) begins its words. */
export const OWNER_DECISION = "the owner's decision is ";

/** The owner, by identity: an enabled owner user, or a paired device of one that is not revoked. */
export async function deciderOf(tx: Tx, ws: WorkspaceId, by: Decider): Promise<UserId | undefined> {
  if ("user" in by) return (await isOwner(tx, ws, by.user, { lock: "share" })) ? by.user : undefined;
  if ("channel" in by) return ownerId(tx, ws, { lock: "share" });
  const { rows } = await tx.query(
    `select u.id from core.devices dv join core.users u on u.workspace_id = dv.workspace_id and u.id = dv.user_id
     where dv.workspace_id = $1 and dv.id = $2 and dv.revoked_at is null and u.role = 'owner' and u.disabled_at is null for share of dv, u`,
    [ws, by.device],
  );
  return rows[0] ? UserId.parse(rows[0].id) : undefined;
}

export function createWrites(d: WriteDeps) {
  const { store } = d;
  // Every write transition, then its ask's settlement in the same transaction.
  const move = async (tx: Tx, ws: WorkspaceId, w: { id: string; state: WriteState; task_id: TaskId | null }, e: WriteEvent, actor: Actor, outcome?: unknown, body?: { by: "reviewer" }): Promise<void> => {
    await d.asks.settleAskOfWrite(tx, ws, { id: w.id, state: await moveRow(tx, ws, w, e, actor, outcome, body) });
  };
  const tellsRequester = (w: Pick<WriteRow, "task_id" | "rules">) => w.task_id !== null && w.rules?.destination === undefined;
  // A write ended failed: its transition and the requester's one notice commit together unless the failure is retryable by
  // the caller. A conversation reply reports through its own reply path, and a routed send's first leg the vendor proved
  // unreachable goes on to its second leg, so only a final leg with no fallback tells the requester.
  const failed = async (tx: Tx, ws: WorkspaceId, w: WriteRow, from: WriteState, e: WriteEvent, actor: Actor, outcome: unknown, unreached: boolean, retryable = false): Promise<void> => {
    if (w.task_id) await lockTask(tx, ws, w.task_id);
    const notify = tellsRequester(w) && !retryable && !(unreached && w.rules?.pin !== undefined && w.rules.pin !== "none");
    if (notify) await lockNumbering(tx, ws);
    await move(tx, ws, { id: w.id, state: from, task_id: w.task_id }, e, actor, outcome);
    if (unreached) await tx.query("update core.writes set unreached = true where workspace_id = $1 and id = $2", [ws, w.id]);
    if (notify) await d.taskWaits.writeFailed(tx, ws, w.id, { error: typeof outcome === "string" ? outcome : "", by: actor });
  };
  // A routed send's first leg stays quiet while its fallback can still own the outcome. If the fallback is refused or gone,
  // report the first leg instead, once, after checking the fallback's persisted state under the shared task lock.
  const notifyNextLegRefused = async (ws: WorkspaceId, o: { first: string; nextLeg: string | null; by: Actor }): Promise<void> => {
    await store.tx(async (tx) => {
      const held = await tx.query("select id, task_id from core.writes where workspace_id = $1 and effect_key = $2", [ws, o.first]);
      if (!held.rows[0]?.task_id) return;
      const id = WriteId.parse(held.rows[0].id);
      await lockTask(tx, ws, TaskId.parse(held.rows[0].task_id));
      const w = await loadWrite(tx, ws, id);
      const suppressed = w.state === "failed" && w.unreached && w.rules?.pin !== undefined && w.rules.pin !== "none";
      if (!suppressed || !tellsRequester(w)) return;
      if (o.nextLeg) {
        const nextLeg = await tx.query("select state from core.writes where workspace_id = $1 and effect_key = $2", [ws, o.nextLeg]);
        const state = WriteRow.shape.state.optional().parse(nextLeg.rows[0]?.state);
        if (state !== undefined && state !== "refused" && state !== "cancelled") return;
      }
      await lockNumbering(tx, ws);
      await d.taskWaits.writeFailed(tx, ws, id, { error: typeof w.outcome === "string" ? w.outcome : "", by: o.by });
    });
  };
  const ports = d.ports ?? defaultPorts;

  // The one way the owner is asked about a write: a new decision row (`reason`), or a carried approval that lapsed and
  // was reopened; the write follows the row to `awaiting_decision`; the task holds the wait (the run's own, a hold with
  // no run waiting, or a self-task `detach` already created holding it); the owner is told once per opening.
  async function ask(
    tx: Tx,
    ws: WorkspaceId,
    w: WriteRow,
    o: { decision: string; task: TaskId; origKey: string; actor: Actor; waits: { kind: "run"; run: string } | { kind: "hold" } | { kind: "detached" }; row: { kind: "new"; reason: string; by: OpenedBy } | { kind: "reopened" } },
  ): Promise<void> {
    const wait = waitName(o.origKey, "decision", o.decision);
    if (o.row.kind === "new") {
      await tx.query(
        `insert into core.decisions (workspace_id, id, task_id, write_id, origin_key, digest, reason, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
        [ws, o.decision, o.task, w.id, o.origKey, w.digest, o.row.reason, d.decisionExpiry],
      );
    }
    await move(tx, ws, w, { kind: "escalate" }, o.actor);
    if (o.waits.kind === "run") await d.taskWaits.wait(tx, ws, o.task, { kind: "decision", run: o.waits.run, wait, decision: o.decision });
    if (o.waits.kind === "hold") await d.taskWaits.hold(tx, ws, o.task, { kind: "decision", wait, decision: o.decision, write: w.id });
    if (o.row.kind === "new") await event(tx, ws, "decision.opened", o.decision, o.actor, o.task, { write: w.id, reason: o.row.reason, by: o.row.by });
    await announce(tx, ws, { decision: o.decision, actor: o.actor, task: o.task });
  }

  // The one way a decision closes, after the caller's guarded update (its guard is the caller's: the owner's digest and
  // deadline, or the deadline passed) returned the row: the write follows it, and the task's wait and the run's wait both
  // end with the same word.
  async function answered(tx: Tx, ws: WorkspaceId, row: unknown, said: { decision: "approve" | "reject" | "expired"; stale?: true }, actor: Actor): Promise<DecisionRow> {
    const dec = DecisionRow.parse(row);
    await move(tx, ws, await loadWrite(tx, ws, dec.write_id), { kind: "decided", decision: said.decision }, actor);
    const wait = waitName(dec.origin_key, "decision", dec.id);
    await d.taskWaits.resumed(tx, ws, dec.task_id, wait, said, actor);
    await d.engine.signal(tx, wait, said);
    return dec;
  }

  // The text format a tool declares for its signed field (`sends.sign_as`); read again where the intent is recorded, so a module
  // reloaded meanwhile with another format records nothing signed in the old one.
  const signAsOf = async (tx: Tx, ws: WorkspaceId, call: ToolCall): Promise<SignAs> =>
    SignAsOf.parse((await tx.query("select sends->>'sign_as' as as from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, call.connection, call.tool])).rows[0]?.as ?? "markdown");

  // Prepare and sign the logical arguments, outside any transaction (the ports may call the module host).
  async function prepareSigned(ws: WorkspaceId, ref: AttemptRef | undefined, call: ToolCall, signs: string | null, signer: string): Promise<{ prepared: { args: unknown; account?: string }; as: SignAs; s: { kind: "signed"; args: unknown; signed: Signed | null } } | Refusal> {
    const prepared = await ports.prepare(ref, { ...call, ws });
    if ("kind" in prepared) return prepared;
    // What an agent says to people (its own step, before signing): never a root or shell command, never a template blank.
    const said = ref && signs ? await unfit(store, ws, call, prepared.args, signs) : undefined;
    if (said) return said;
    // The signature is written in the text format the tool declares (`sends.sign_as`), so its link renders in that channel.
    const as = signs ? await store.tx((tx) => signAsOf(tx, ws, call)) : "markdown";
    const s = signed(prepared.args, signs, d.signature(ws), signer, as, d.board);
    if (s.kind === "refused") return s;
    return { prepared, as, s };
  }

  // prepare, then sign, then render, outside any transaction (the ports may call the module host); the digest covers the
  // logical args and the exact request, so the reviewer and a decision see what the vendor will get.
  async function request(ws: WorkspaceId, ref: AttemptRef | undefined, call: ToolCall, signs: string | null, signer: string): Promise<Request | Refusal> {
    const prepared = await prepareSigned(ws, ref, call, signs, signer);
    if ("kind" in prepared) return prepared;
    const { prepared: initial, as } = prepared;
    let s = prepared.s;
    const renderOf = (args: unknown) => (ports.render ? ports.render(ref, { connection: call.connection, tool: call.tool, args, ...(initial.account ? { account: initial.account } : {}) }) : Promise.resolve(undefined));
    let rendered = await renderOf(s.args);
    if (rendered && "kind" in rendered) return rendered;
    // A target the owner listed to take agent work as his own sign-in: the words go out as written, recorded as signed with no
    // signature (the write still names the agent that made it), and rendered again from them.
    if (rendered?.unsigned && s.signed) {
      // Several texts (a review's line comments) come back without a receipt for each, so unsigned they would read as the owner's.
      if (signedFieldsIn(initial.args, s.signed.field).length > 1) return refuse("owner_one_text", `this write goes out unsigned as the owner's sign-in (a repository listed in github_human_repos), so it carries one text: put line comments in the review's body`);
      s = { kind: "signed", args: initial.args, signed: { field: s.signed.field, signature: "" } };
      rendered = await renderOf(s.args);
      if (rendered && "kind" in rendered) return rendered;
    }
    const account = rendered?.account ?? initial.account;
    // Hashed in the form it is stored and sent, so the digest names exactly the request that executes.
    const args: unknown = JSON.parse(JSON.stringify(s.args));
    const sent: unknown = rendered === undefined || rendered.rendered === undefined ? undefined : JSON.parse(JSON.stringify(rendered.rendered));
    const digest = writeDigest({ connection: call.connection, tool: call.tool, account, args, rendered: sent });
    return { kind: "request", call, account, args, rendered: sent, digest, signed: s.signed, as };
  }

  async function reservations(tx: Tx, ws: WorkspaceId, ask: string, key: string, r: Request, boundReply: boolean): Promise<"owned" | "lost"> {
    if (boundReply && (await d.asks.reserveReply(tx, ws, ask, key)) === "lost") return "lost";
    const { rows } = await tx.query("select outside from core.tools where workspace_id = $1 and connection = $2 and tool = $3 and (outside->>'consequential')::boolean", [ws, r.call.connection, r.call.tool]);
    if (!rows[0]) return "owned";
    const o = ToolOutside.parse(rows[0].outside);
    const action = actionOf(o, r.args);
    if ("refused" in action) return "lost";
    return d.asks.reserveAction(tx, ws, ask, key, { capability: `${r.call.connection}.${r.call.tool}`, version: o.version, ...action, argsDigest: argsDigest(normalizedArgs(o, r.args)) });
  }

  // Inserts the intent or retrieves it by its effect key, so a replay finds the same write and a different request is refused.
  async function record(tx: Tx, ws: WorkspaceId, owner: Owner, key: string, r: Request, rules?: Rules): Promise<{ kind: "write"; id: WriteId } | Refusal> {
    if (r.signed && r.signed.signature !== "" && (await signAsOf(tx, ws, r.call)) !== r.as) return changed();
    const prov = await provenanceOfWrite(tx, ws, owner.kind === "attempt" ? { attempt: owner.ref.attempt } : { of: owner.kind === "module" ? owner.of : undefined }, r.call);
    // A write answering an ask owns the ask's one reply (a signed send) or one action (a consequential capability), or is refused;
    // its own replay (the same effect key) owns it again.
    if (prov.ask !== null && (await reservations(tx, ws, prov.ask, key, r, rules?.boundReply === true)) === "lost") return refuse("action_taken", "this ask already has its reply or its action");
    const ins = await tx.query(
      `insert into core.writes (workspace_id, attempt_id, task_id, agent_id, origin, connection, tool, account, args, rendered, digest, effect_key, authority, rules, signed, policy_id, ask_id, capability_version)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) on conflict do nothing returning id`,
      [
        ws,
        owner.kind === "attempt" ? owner.ref.attempt : null,
        owner.kind === "attempt" ? owner.ref.task : null,
        owner.kind === "attempt" ? owner.ref.agent : null,
        owner.kind === "attempt" ? null : JSON.stringify({ ...owner, args_digest: argsDigest(r.call.args ?? null) }),
        r.call.connection,
        r.call.tool,
        r.account ?? null,
        JSON.stringify(r.args),
        r.rendered === undefined ? null : JSON.stringify(r.rendered),
        r.digest,
        key,
        owner.kind === "attempt" || owner.kind === "module" ? owner.authority : owner.kind === "owner" ? "owner" : "external",
        rules ? JSON.stringify({ access: rules.access, review: rules.review, rule: rules.rule, signs: rules.signs, ...(rules.via ? { via: rules.via } : {}), ...(rules.pin ? { pin: rules.pin } : {}), ...(rules.boundReply ? { boundReply: true } : {}), ...(rules.gated ? { gated: true } : {}), ...(rules.destination ? { destination: rules.destination } : {}), ...(rules.ownerGranted ? { ownerGranted: true } : {}) }) : null,
        r.signed ? JSON.stringify(r.signed) : null,
        prov.policy,
        prov.ask,
        prov.capabilityVersion,
      ],
    );
    if (ins.rows[0]) {
      const id = WriteId.parse(ins.rows[0].id);
      await event(tx, ws, "write.intent", id, actorOf(owner), owner.kind === "attempt" ? owner.ref.task : null, { connection: r.call.connection, tool: r.call.tool });
      return { kind: "write", id };
    }
    const { rows } = await tx.query("select id, digest from core.writes where workspace_id = $1 and effect_key = $2", [ws, key]);
    // No row under this key: another write holds what a tool allows once (`writes_agent_new`).
    if (!rows[0]) return refuse("already", "another call already does this, and nothing new was made");
    if (rows[0].digest !== r.digest) return refuse("conflict", "this step already recorded a different write");
    return { kind: "write", id: WriteId.parse(rows[0].id) };
  }

  // A write made by a box, as one operation of its work item: the same call (connection, tool, arguments as the caller made them) at the same place among the item's identical calls,
  // made again in a later generation of the box, is the write already recorded, so a lost reply and a recovery never send it twice.
  // An earlier write still settling, delivered or unknown answers as it stands (unknown is parked, never sent again); one that failed,
  // was refused or cancelled sent nothing, so the call is a new write. The first of a call's retries (the same step key) is itself.
  // Whether an earlier epoch of the item made this call (by its raw digest, at the place it would take now), before any check of
  // whether it could be made today: a `reuse` call that finds none sends nothing and records nothing.
  async function madeBefore(tx: Tx, ws: WorkspaceId, key: string, op: { item: string; epoch: string; call: string }): Promise<boolean> {
    // A retried request finds the write its own step already recorded, before its place among the item's calls moves past it.
    if ((await tx.query("select 1 from core.write_ops where workspace_id = $1 and step_key = $2", [ws, key])).rowCount) return true;
    const gen = z.coerce.number().parse((await tx.query("select exec_gen from core.work_items where workspace_id = $1 and id = $2", [ws, op.item])).rows[0]?.exec_gen ?? 0);
    const epoch = `${gen}:${op.epoch}`;
    const n = z.coerce.number().parse((await tx.query("select count(*) + 1 as n from core.write_ops where workspace_id = $1 and item = $2 and epoch = $3 and digest = $4", [ws, op.item, epoch, op.call])).rows[0]?.n);
    const { rowCount } = await tx.query(
      `select 1 from core.write_ops o join core.writes w on w.workspace_id = o.workspace_id and w.id = o.write_id
       where o.workspace_id = $1 and o.item = $2 and o.digest = $3 and o.ordinal = $4 and o.epoch <> $5 and ${MADE} limit 1`,
      [ws, op.item, op.call, n, epoch],
    );
    return Boolean(rowCount);
  }

  const UNANSWERED = refuse("in_flight", "this same call was already made and may have gone out, so it is not sent again: read its target to see whether it landed");
  // The same call of this generation still `sending`: the box lost its answer (the kernel died mid-send) and asks again under a new
  // request. It may have gone out, so nothing is sent: asked before any check of the leg, so a routed call never goes on to its other
  // one, and again where the write is recorded, for two requests that overlap.
  async function unanswered(tx: Tx, ws: WorkspaceId, op: { item: string; epoch: string; call: string }): Promise<boolean> {
    const { rowCount } = await tx.query(
      `select 1 from core.work_items i join core.write_ops o on o.workspace_id = i.workspace_id and o.item = i.id and o.epoch = i.exec_gen || ':' || $3
         join core.writes w on w.workspace_id = o.workspace_id and w.id = o.write_id
       where i.workspace_id = $1 and i.id = $2 and o.digest = $4 and w.state = 'sending' limit 1`,
      [ws, op.item, op.epoch, op.call],
    );
    return Boolean(rowCount);
  }

  async function recordOp(tx: Tx, ws: WorkspaceId, owner: Owner, key: string, r: Request, rules: Rules, op?: { item: string; epoch: string; call: string; reuse?: true }): Promise<{ kind: "write"; id: WriteId } | Refusal> {
    if (!op) return record(tx, ws, owner, key, r, rules);
    // The item's execution generation (a recovered execution keeps the item and advances it) joins the box's own generation: either moving is a new epoch.
    const gen = z.coerce.number().parse((await tx.query("select exec_gen from core.work_items where workspace_id = $1 and id = $2", [ws, op.item])).rows[0]?.exec_gen ?? 0);
    const asked = op;
    op = { ...op, epoch: `${gen}:${op.epoch}` };
    const seen = await tx.query("select o.write_id, o.prepared as digest from core.write_ops o where o.workspace_id = $1 and o.step_key = $2", [ws, key]);
    // A retried step is its write; a request that now prepares differently (another default account) is refused, as record() refuses it.
    if (seen.rows[0]) return seen.rows[0].digest === r.digest ? { kind: "write", id: WriteId.parse(seen.rows[0].write_id) } : refuse("conflict", "this step already recorded a different write");
    if (await unanswered(tx, ws, asked)) return UNANSWERED;
    const n = z.coerce.number().parse((await tx.query("select count(*) + 1 as n from core.write_ops where workspace_id = $1 and item = $2 and epoch = $3 and digest = $4", [ws, op.item, op.epoch, op.call])).rows[0]?.n);
    const prior = await tx.query(
      `select o.write_id, w.digest, w.state from core.write_ops o join core.writes w on w.workspace_id = o.workspace_id and w.id = o.write_id
       where o.workspace_id = $1 and o.item = $2 and o.digest = $3 and o.ordinal = $4 and o.epoch <> $5
         and ${MADE} order by w.created_at limit 1`,
      [ws, op.item, op.call, n, op.epoch],
    );
    // A write from before this table has no raw-call digest; its prepared request is the only identity it kept. Use it only
    // when no exact call match exists, and never choose between several: one ambiguous reissue is parked, not sent twice.
    const old = prior.rows[0]
      ? undefined
      : await tx.query(
          `select o.write_id, w.digest, w.state from core.write_ops o join core.writes w on w.workspace_id = o.workspace_id and w.id = o.write_id
           where o.workspace_id = $1 and o.item = $2 and o.legacy and o.prepared = $3 and o.ordinal = $4
             and w.state in ('intent', 'awaiting_decision', 'sending', 'delivered', 'unknown') order by w.created_at`,
          [ws, op.item, r.digest, n],
        );
    if ((old?.rowCount ?? 0) > 1) return refuse("ambiguous", "more than one pre-upgrade write matches this call; nothing was sent");
    const match = prior.rows[0] ?? old?.rows[0];
    // The same call now preparing differently (another default account) is not the write made earlier: nothing is reused, nothing sent.
    if (match && match.digest !== r.digest) return refuse("conflict", "this call was already made, under a different prepared request");
    // A send an earlier generation began may still be running: neither sent again nor settled from here; the caller asks again later.
    if (match?.state === "sending") return refuse("in_flight", "this write is being sent right now");
    if (!match && op.reuse) return refuse("not_recorded", "no earlier epoch of this work made this call");
    const out: { kind: "write"; id: WriteId } | Refusal = match ? { kind: "write", id: WriteId.parse(match.write_id) } : await record(tx, ws, owner, key, r, rules);
    if (out.kind === "write") await tx.query("insert into core.write_ops (workspace_id, item, epoch, digest, ordinal, step_key, prepared, write_id) values ($1, $2, $3, $4, $5, $6, $7, $8)", [ws, op.item, op.epoch, op.call, n, key, r.digest, out.id]);
    return out;
  }

  // Keyed on the row's state, not a journal: `sending` means a process died after its claim, so it never sends again.
  // `recheck` runs in the claim's transaction, so the authority it checks is the authority the claim commits under.
  // `claimant`: the run asking. A recent claim made by anyone else (an unattended retry, another attempt of the item) is
  // left to its sender; only the claim's own run, whose earlier process the engine fenced, settles it at once.
  // `recheck` may also hand the write to the owner instead of claiming it (the gate); it then returns the decision.
  async function send(
    ws: WorkspaceId,
    id: string,
    actor: Actor,
    recheck: (tx: Tx, w: WriteRow) => Promise<Refusal | { kind: "decision"; id: string } | undefined>,
    claimant: string | null,
    resumeAuth?: ResumeAuth,
  ): Promise<ToolResult | { kind: "decision"; id: string }> {
    const w = await store.tx((tx) => loadWrite(tx, ws, id));
    if (w.state === "intent") {
      const refused = await store.tx(async (tx) => {
        if (w.task_id) await lockTask(tx, ws, w.task_id);
        const v = await recheck(tx, w);
        if (v?.kind === "decision") return v;
        // A caller that lost its fence leaves the shared intent for the run that now holds it.
        if (v?.code !== "stale_authority") await move(tx, ws, w, v ? { kind: "refuse" } : { kind: "claim" }, actor, v?.why);
        // The claimant, not the intent's author, owns the send: a successor that claims an older intent recovers its own claim.
        // Its visibility is recorded at the send, so a later module revision cannot reclassify an unknown write.
        if (!v)
          await tx.query(
            "update core.writes set claimed_by = $3, visibility = (select t.visibility from core.tools t where t.workspace_id = $1 and t.connection = $4 and t.tool = $5) where workspace_id = $1 and id = $2",
            [ws, w.id, claimant, w.connection, w.tool],
          );
        return v;
      });
      if (refused) return refused;
      const out = await d.executor
        .execute(
          {
            ws,
            writeId: w.id,
            connection: w.connection,
            tool: w.tool,
            ...(w.account ? { account: w.account } : {}),
            args: w.args,
            ...(w.rendered !== null ? { rendered: w.rendered } : {}),
            effectKey: w.effect_key,
          },
          resumeAuth ? async (tx) => resumeAuth(tx, w) : undefined,
        )
        .catch((err: unknown): Awaited<ReturnType<Executor["execute"]>> => ({ outcome: "unknown", why: errText(err) }));
      return store.tx(async (tx) => {
        const sending = { ...w, state: "sending" as const };
        if (out.outcome === "delivered") await move(tx, ws, sending, { kind: "sent", ok: true }, actor, out.result ?? null);
        else if (out.outcome === "failed") await failed(tx, ws, w, "sending", { kind: "sent", ok: false }, actor, out.error, out.unreached === true, out.retryable === true);
        else await move(tx, ws, sending, { kind: "lost", status: "unknown" }, actor, { why: out.why, ...(out.sent ? { sent: out.sent } : {}), ...(out.notAppliedFrom !== undefined ? { notAppliedFrom: out.notAppliedFrom } : {}) });
        return result(await loadWrite(tx, ws, id));
      });
    }
    if (w.state === "awaiting_decision") {
      // The gate's escalation committed but its step did not checkpoint: the rerun finds the same decision.
      const asked = await store.tx((tx) => approvalOf(tx, ws, w));
      return { kind: "decision", id: z.string().parse(asked?.id) };
    }
    const ownClaim = claimant !== null && w.claimed_by === claimant;
    if (w.state === "sending" && !ownClaim && Date.now() - w.updated_at.getTime() < ABANDONED_MS) return refuse("in_flight", "this write is being sent right now");
    if (w.state === "sending") {
      const s = await statusOf(ws, w);
      return store.tx(async (tx) => {
        if (s.status === "failed") await failed(tx, ws, w, "sending", { kind: "lost", status: "failed" }, actor, s.result, false);
        else await move(tx, ws, w, { kind: "lost", status: s.status === "unsupported" ? "unknown" : s.status }, actor, s.result);
        return result(await loadWrite(tx, ws, id));
      });
    }
    return result(w);
  }

  // A resumed suffix is a new vendor mutation after the write became unknown: reauthorize it under its current origin.
  async function reauthorize(tx: Tx, ws: WorkspaceId, w: WriteRow, appLive?: (tx: Tx) => Promise<Refusal | undefined>): Promise<Refusal | undefined> {
    if (w.state !== "unknown" && w.state !== "sending") return refuse("conflict", `the write is ${w.state}`);
    if (w.origin === null) {
      if (!w.attempt_id || !w.task_id || !w.agent_id) return refuse("stale_authority", "the write has no live attempt to resume");
      const fence = z.number().int().parse((await tx.query("select fence from core.attempts where workspace_id = $1 and id = $2", [ws, w.attempt_id])).rows[0]?.fence);
      const ref: AttemptRef = { ws, agent: w.agent_id, task: w.task_id, attempt: AttemptId.parse(w.attempt_id), fence, authority: w.authority };
      const v = await d.authorize(tx, ref, storedCall(w));
      if (v.kind === "refused") return v;
      if (w.rules && !sameRules(v, w.rules)) return changed();
      if (v.access === "read") return refuse("not_a_write", `${w.connection}.${w.tool} is now a read`);
      if (w.ask_id !== null && v.boundReply && (await d.asks.reserveReply(tx, ws, w.ask_id, w.effect_key)) === "lost") return refuse("action_taken", "this ask was already answered");
      if (d.gate && !v.ownerGranted) {
        const approval = await approvalOf(tx, ws, w);
        if (approval?.state !== "approved" && (await d.gate(tx, ws, recordOf(w))) !== "proceed") return refuse("awaiting_owner", "the install's autonomy setting holds this write for the owner");
      }
      return undefined;
    }
    if (w.origin.kind === "module") {
      const o = ModuleOrigin.safeParse(w.origin);
      if (!o.success || !d.authorizeAgent) return refuse("not_allowed", "the write's module origin cannot be reauthorized");
      const v = await d.authorizeAgent(tx, ws, { module: o.data.module, agent: o.data.agent, ...(o.data.of ? { of: o.data.of } : {}) }, { connection: w.connection, tool: w.tool, args: w.args, account: w.account ?? "default", effect: w.effect_key, ...(w.rules?.destination ? { destination: w.rules.destination } : {}) }, o.data.authority);
      if (v.kind === "refused") return v;
      if (o.data.app !== undefined) {
        if (!appLive) return refuse("app_revoked", "an app-origin write needs its live app authorization to resume");
        const gone = await appLive(tx);
        if (gone) return gone;
      }
      if (v.access === "read") return refuse("not_a_write", `${w.connection}.${w.tool} is now a read`);
      if (v.access === "destructive" && v.rule !== "none" && w.rules?.gated !== true) return refuse("needs_review", `${w.connection} ${w.tool} is destructive: an agent's attempt makes it, where it is reviewed`);
      if (v.discloses) return refuse("review_refused", `${w.connection} ${w.tool} is seen beyond the workspace and needs an agent's reviewed attempt`);
      const paused = d.pausedBy?.(o.data.module);
      if (paused) {
        const { rows } = await tx.query("select value from core.settings where workspace_id = $1 and key = $2", [ws, paused.key]);
        if ((rows.length ? rows[0]?.value : paused.default) === true) return refuse("paused", `${o.data.module} is paused (${paused.key}): its own writes wait for the resume`);
      }
      if (d.route && (await d.route(tx, ws, v.access)) === "review_then_owner") return refuse("autonomy_holds", `the install's autonomy holds ${w.connection} ${w.tool} for the owner: an agent's attempt makes it`);
      return undefined;
    }
    if (w.origin.kind === "owner") {
      const o = OwnerOrigin.safeParse(w.origin);
      if (!o.success || !(await deciderOf(tx, ws, { user: o.data.user }))) return refuse("not_owner", "only the owner's own session starts this action");
    } else if (w.origin.kind === "system") {
      if (!(d.systemTools?.() ?? []).some((t) => t.tool === w.tool && (t.connection === undefined || t.connection === w.connection))) return refuse("not_allowed", `${w.connection} ${w.tool} is not a kernel receipt`);
    } else {
      return refuse("not_allowed", `a write from origin ${w.origin.kind} cannot resume`);
    }
    const { rows } = await tx.query("select sends->>'refuse' as why from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, w.connection, w.tool]);
    return typeof rows[0]?.why === "string" ? refuse("tool_refuses", rows[0].why) : undefined;
  }

  // The durable resume claim: one proof or retry owns the approved remaining suffix; a concurrent claim leaves the write unknown.
  async function claimResume(tx: Tx, ws: WorkspaceId, id: string, ownedSending = false): Promise<string | undefined> {
    const claim = `resume:${randomUUID()}`;
    const { rowCount } = await tx.query(
      `update core.writes set claimed_by = $3, updated_at = now()
       where workspace_id = $1 and id = $2 and state in ('unknown', 'sending')
         and (claimed_by is null or claimed_by not like 'resume:%' or updated_at < now() - make_interval(secs => $4))
         and ($5::boolean or state = 'unknown' or claimed_by like 'resume:%' or updated_at < now() - make_interval(secs => $4))`,
      [ws, id, claim, ABANDONED_MS / 1000, ownedSending],
    );
    return rowCount ? undefined : "this write is already being resumed or sent";
  }

  // What the executor proves about a claim no process is sending, with the vendor's result when it kept one. The
  // workspace goes with it, so an executor serving several workspaces proves only its own writes. `observe`: a background
  // check of an attempt's write, which only looks: it gives no resume, so the attempt's unsent remainder is never sent from here.
  async function statusOf(ws: WorkspaceId, w: WriteRow, appLive?: (tx: Tx) => Promise<Refusal | undefined>, observe = false): Promise<{ status: "delivered" | "failed" | "unknown" | "unsupported"; result?: unknown }> {
    const resume: ResumeCheck = async (tx) => {
      const fresh = await loadWrite(tx, ws, w.id);
      const refused = await reauthorize(tx, ws, fresh, appLive);
      if (refused) return refused.why;
      return claimResume(tx, ws, fresh.id);
    };
    const s = d.executor.status ? await d.executor.status({ ws, connection: w.connection, effectKey: w.effect_key }, observe ? undefined : resume) : "unsupported";
    if (typeof s === "string") return { status: s };
    return s.state === "failed" ? { status: "failed", result: s.error } : { status: s.state, result: s.result };
  }

  function toolStep(a: ToolAttempt): ToolStep {
    // Only the ref's fields leave the write record: ports and policy never see the attempt's inputs or step functions.
    const ref: AttemptRef = { ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, fence: a.fence, authority: a.authority, ...(a.box ? { box: a.box } : {}) };
    const agent: Actor = { kind: "agent", agent: a.agent, attempt: a.attempt };
    const key = (name: string) => effectKey(a.item, name);

    // Authorizes the call, then runs a read through the read port or records a write's intent.
    const first = (name: string, call: ToolCall & { epoch?: string; reuse?: true; pin?: string; op?: string }) =>
      a.step(name, async (): Promise<First> => {
        const raw = call.epoch === undefined ? undefined : { item: a.item, epoch: call.epoch, call: createHash("sha256").update(canonicalJson({ connection: call.connection, tool: call.tool, args: call.args })).digest("hex") };
        if (raw && (await store.tx((tx) => unanswered(tx, ref.ws, raw)))) return UNANSWERED;
        if (call.reuse && raw && !(await store.tx((tx) => madeBefore(tx, ref.ws, key(call.op ?? name), raw)))) return refuse("not_recorded", "no earlier epoch of this work made this call");
        const keyed = { ...call, effect: key(call.op ?? name), ...(call.gatedReply ? { gated: true } : {}) };
        const v = await store.tx(async (tx) => (await lockTask(tx, ref.ws, ref.task), d.authorize(tx, ref, keyed)));
        if (v.kind === "refused") return v;
        if (v.access === "read") {
          const result = await ports.read(ref, keyed);
          // A revocation that commits while the read runs withholds its data: the result is released only under authority.
          const after = await store.tx(async (tx) => (await lockTask(tx, ref.ws, ref.task), d.authorize(tx, ref, keyed)));
          return after.kind === "refused" ? after : { kind: "read", result };
        }
        const r = await request(ref.ws, ref, { ...call, effect: key(call.op ?? name) }, v.signs, a.agentName);
        if (r.kind === "refused") return r;
        // The ports ran outside any transaction, so the intent is recorded only under the same authority and rules.
        const rec = await store.tx(async (tx) => {
          await lockTask(tx, ref.ws, ref.task);
          // Rechecked on the prepared request it records, under the same host facts.
          const now = await d.authorize(tx, ref, { ...keyed, args: r.args });
          if (now.kind === "refused") return now;
          if (!sameRules(now, v)) return changed();
          // A write that discloses beyond the workspace under a background policy is reviewed whatever the autonomy says.
          // An owner-granted tool's grant is its whole approval, in every autonomy mode.
          const route: Route = now.ownerGranted ? "run" : now.discloses ? "review" : d.route && now.access !== "read" ? await d.route(tx, ref.ws, now.access) : v.review === "destructive" ? "review" : "run";
          const out = await recordOp(tx, ref.ws, { kind: "attempt", ref, authority: now.authority }, key(call.op ?? name), r, { ...v, ...(call.pin ? { pin: call.pin } : {}), ...(call.gatedReply ? { gated: true as const } : {}), ...(call.destination ? { destination: call.destination } : {}) }, raw === undefined ? undefined : { ...raw, ...(call.reuse ? { reuse: true as const } : {}) });
          return out.kind === "write" ? { ...out, route } : out;
        });
        return rec.kind === "write" ? { ...rec, review: v.review, rule: v.rule, access: v.access, signs: v.signs, ...(v.via ? { via: v.via } : {}), ...(v.ownerGranted ? { ownerGranted: true as const } : {}) } : rec;
      });

    // A destructive write is reviewed once; an escalation opens a decision the run then waits on until its deadline.
    // `thenOwner`: the install's autonomy has the reviewer read it and the owner decide, so an approve becomes the owner's.
    const review = (name: string, id: string, detach: boolean, thenOwner: boolean) =>
      a.step(`${name}:review`, async (): Promise<Gate> => {
        const before = await store.tx(async (tx) => {
          const w = await loadWrite(tx, a.ws, id);
          return { w, decision: (await approvalOf(tx, a.ws, w))?.id };
        });
        if (before.decision) return { kind: "decision", id: before.decision };
        if (before.w.state !== "intent") return { kind: "go" };
        const w = before.w;
        // A spend cap that stops the review leaves the write refused with the cap's words, not in `intent`. A lost authority stays the successor's.
        const said = await d.review({ write: recordOf(w), authority: w.authority, inputs: a.inputs, ref }).catch(async (err: unknown) => {
          if (err instanceof PolicyRefused && (err.code === "task_limit" || err.code === "spend_limit")) {
            await store.tx(async (tx) => {
              await lockTask(tx, a.ws, a.task);
              const now = await loadWrite(tx, a.ws, id);
              if (now.state === "intent" && (await holds(tx, ref))) await move(tx, a.ws, now, { kind: "refuse" }, agent, err.message);
            });
          }
          throw err;
        });
        const verdict = thenOwner && said.decision === "approve" ? { decision: "escalate" as const, reason: `the install's autonomy has the owner decide this write; the reviewer approved: ${said.reason}` } : said;
        if (verdict.decision === "approve") return { kind: "go" };
        return store.tx(async (tx) => {
          await lockTask(tx, a.ws, a.task);
          const now = await loadWrite(tx, a.ws, id);
          // The task may have been closed or reassigned while the reviewer ran: a stale run opens no decision.
          if (!(await holds(tx, ref))) return refuse("stale_authority", "this attempt no longer holds the task");
          if (verdict.decision === "reject") {
            await move(tx, a.ws, now, { kind: "refuse" }, agent, verdict.reason, { by: "reviewer" });
            return { kind: "refused", code: "rejected", why: verdict.reason };
          }
          // Work under a request policy never asks the owner: an escalation or a hold refuses it.
          if (now.policy_id !== null) {
            await move(tx, a.ws, now, { kind: "refuse" }, agent, noCard.why, { by: "reviewer" });
            return noCard;
          }
          return { kind: "decision", id: await openDecision(tx, now, verdict.reason, detach, said.decision === "approve" ? "autonomy" : "reviewer") };
        });
      });

    // An owner decision on the write, in the caller's transaction. The run waits on it on its own task, or, detached, a
    // self-task under that task holds it and no run waits.
    async function openDecision(tx: Tx, w: WriteRow, reason: string, detach: boolean, by: OpenedBy): Promise<string> {
      const decision = randomUUID();
      const asking = { decision, origKey: a.origKey, actor: agent, row: { kind: "new" as const, reason, by } };
      if (!detach) {
        await ask(tx, a.ws, w, { ...asking, task: a.task, waits: { kind: "run", run: a.runId } });
        return decision;
      }
      const held = await d.taskWaits.detach(tx, a.ws, {
        parent: a.task,
        agent: a.agent,
        by: agent,
        authority: w.authority,
        title: `Decide on ${w.connection}.${w.tool}`,
        wait: { kind: "decision", wait: waitName(a.origKey, "decision", decision), decision, write: w.id },
        effectKey: `delivery:${w.id}`,
        item: a.item,
      });
      await tx.query("update core.writes set wait_task = $3 where workspace_id = $1 and id = $2", [a.ws, w.id, held.task]);
      await ask(tx, a.ws, w, { ...asking, task: held.task, waits: { kind: "detached" } });
      return decision;
    }

    // Waits for the owner's decision; the decision row, not the wake, is what counts, so a pruned or early event changes nothing.
    async function decided(name: string, id: string): Promise<ToolResult | "go"> {
      const read = () => store.tx(async (tx) => DecisionRow.parse((await tx.query("select * from core.decisions where workspace_id = $1 and id = $2", [a.ws, id])).rows[0]));
      let dec = await read();
      if (dec.state === "pending") {
        await a.waitFor(id, { kind: "decision", expiresAt: dec.expires_at, schema: Decided });
        dec = await read();
      }
      if (dec.state === "pending") {
        await a.step(`${name}:expire`, async () => {
          const expired = await store.tx((tx) => expire(tx, a.ws, id));
          // The engine's clock woke the run before the database's deadline: fail the try, unjournaled, so a rerun expires it.
          if (!expired && (await read()).state === "pending") throw new Error(`decision ${id} is not past its deadline yet`);
          return expired;
        });
        dec = await read();
      }
      if (dec.state === "approved") return "go";
      return { kind: "refused", code: dec.state, why: `${OWNER_DECISION}${dec.state}` };
    }

    // The claim's recheck: the stored write is what will be sent, so it is what gets authorized, under the rules it was
    // recorded and reviewed by; then the gate, for a write the owner did not approve.
    const authorizeWrite = async (f: Rules, tx: Tx, w: WriteRow, o: { allowDecision: boolean; detach?: boolean }): Promise<Refusal | { kind: "decision"; id: string } | undefined> => {
      // A write a self-task holds is claimed only by that task's attempt; any other caller leaves it untouched.
      if (w.wait_task && w.wait_task !== ref.task) return refuse("stale_authority", "a self-task holds this write");
      const approval = await approvalOf(tx, a.ws, w);
      const approved = approval?.state === "approved";
      const v = await d.authorize(tx, ref, { ...storedCall(w), ...(f.via ? { via: f.via } : {}) });
      if (v.kind === "refused") return v;
      if (!sameRules(v, f)) return changed();
      // The ask's reply is still this write's (a competing sender's took it: this leg drops).
      if (w.ask_id !== null && v.boundReply && (await d.asks.reserveReply(tx, a.ws, w.ask_id, w.effect_key)) === "lost") return refuse("action_taken", "this ask was already answered");
      // The live rule again: the owner's grant still stands (`authorize` read it now), so autonomy holds nothing.
      if (!d.gate || v.ownerGranted) return undefined;
      if (approved || (await d.gate(tx, a.ws, recordOf(w))) === "proceed") return undefined;
      if (w.policy_id !== null) return noCard;
      if (!o.allowDecision) return refuse("awaiting_owner", "the install's autonomy setting holds this write for the owner");
      return { kind: "decision", id: await openDecision(tx, w, "the install's autonomy setting holds this write for the owner", o.detach === true, "autonomy") };
    };
    const recheck = (f: Rules, detach: boolean) => (tx: Tx, w: WriteRow) => authorizeWrite(f, tx, w, { allowDecision: true, detach });
    const resumeAuth = (f: Rules): ResumeAuth => async (tx, w) => {
      const no = await authorizeWrite(f, tx, w, { allowDecision: false });
      if (no) return no.kind === "refused" ? no.why : "the install's autonomy setting holds this write for the owner";
      return claimResume(tx, a.ws, w.id, true);
    };

    // A write whose delivery is unknown: the owning module's proof is read now, and an outcome it proves settles the write. Anything
    // else leaves it unknown (the write is not replayed, no task made); the task is told once, and a task waiting on a tool whose module can
    // prove it is woken, once, when the outcome is proven.
    const unproven = async (name: string, id: string): Promise<ToolResult> => {
      const proof = z.enum(["delivered", "failed", "unknown", "unsupported"]).parse(await a.step(`${name}:prove`, () => proveUnknown(a.ws, WriteId.parse(id))));
      if (proof === "delivered" || proof === "failed") return result(await store.tx((tx) => loadWrite(tx, a.ws, id)));
      // Only a module that answered "not yet" can prove it later; one with no way to prove it leaves nothing to wait for.
      const arm = proof === "unknown";
      const held = z.enum(["held", "settled", "stale"]).parse(
        await a.step(`${name}:wait`, () =>
          store.tx(async (tx) => {
            await lockTask(tx, a.ws, a.task);
            if (!(await holds(tx, ref))) return "stale";
            const w = await loadWrite(tx, a.ws, id);
            if (w.state !== "unknown") return "settled";
            await d.taskWaits.report(tx, a.ws, a.task, {
              body: `${w.connection}.${w.tool}: whether it was delivered is unknown, and the write was not replayed.${arm ? " This task runs again when the module proves the outcome." : ""}`,
              by: agent,
              key: `delivery:${id}:unknown`,
            });
            if (arm) await d.taskWaits.arm(tx, a.ws, a.task, { source: WRITES_SOURCE, key: deliveryKey(id), label: `delivery of ${w.connection}.${w.tool}`, item: a.item });
            return "held";
          }),
        ),
      );
      if (held === "settled") return result(await store.tx((tx) => loadWrite(tx, a.ws, id)));
      return { kind: "unknown" };
    };

    // The detached disposition, as the model sees it: a typed refusal naming the self-task that holds the write. It is a
    // refusal, never a `failed`, so no vendor's error text can pass for it.
    const heldBy = async (id: string, why: "awaiting_owner"): Promise<ToolResult> => {
      const { rows } = await store.tx((tx) =>
        tx.query("select x.connection, x.tool, t.number from core.writes x join core.tasks t on t.workspace_id = x.workspace_id and t.id = x.wait_task where x.workspace_id = $1 and x.id = $2", [a.ws, id]),
      );
      const r = z.object({ connection: z.string(), tool: z.string(), number: z.coerce.number() }).parse(rows[0]);
      return { kind: "refused", code: why, why: `${r.connection}.${r.tool}; followed up on task ${r.number}` };
    };

    // The self-task holding a detached decision sends that write once the owner approved it: the same write, digest and
    // effect key, authorized again as this attempt (the self-task's agent, on the self-task).
    async function resume(name: string, id: WriteId): Promise<ToolResult> {
      const f = Resumable.parse(
        await a.step(name, () =>
          store.tx(async (tx): Promise<z.infer<typeof Resumable>> => {
            await lockTask(tx, ref.ws, ref.task);
            const w = await loadWrite(tx, a.ws, id);
            // Held by a self-task, or by this attempt itself (one the owned loop left suspended on the write's decision).
            const own = w.wait_task === null && w.attempt_id === ref.attempt && w.task_id === ref.task;
            if ((w.wait_task !== ref.task && !own) || !w.rules) return refuse("not_held", "this task does not hold that write");
            // Authorized before anything about the write is returned, and under the rules it was recorded by.
            const v = await d.authorize(tx, ref, { ...storedCall(w), ...(w.rules.via ? { via: w.rules.via } : {}) });
            if (v.kind === "refused") return v;
            if (!sameRules(v, w.rules)) return changed();
            const approval = await approvalOf(tx, a.ws, w);
            if (approval?.state === "pending") return refuse("awaiting_owner", "the owner has not decided on this write yet");
            if (w.state === "sending") return refuse("in_flight", "this write is being sent right now");
            if (w.state !== "intent") return { kind: "done", result: result(w) };
            if (approval?.state !== "approved") return refuse("not_approved", "the owner has not approved this write");
            return { kind: "go", ...w.rules };
          }),
        ),
      );
      if (f.kind === "refused") return f;
      if (f.kind === "done") {
        const r = ToolResultRow.parse(f.result);
        return r.kind === "failed" ? { kind: "failed", error: r.error, ...(r.unreached ? { unreached: true as const } : {}) } : r;
      }
      const out = await a.step(`${name}:effect`, () => send(a.ws, id, agent, recheck(f, false), a.attempt, resumeAuth(f)));
      if (out.kind === "decision") throw new Error(`write ${id} was escalated again after the owner approved it`);
      if (out.kind !== "unknown") return out;
      return unproven(name, id);
    }

    return async (name, call) => {
      if ("resume" in call) return resume(name, call.resume);
      const detach = call.detachDecision === true;
      const f = await first(name, call);
      if (f.kind === "read") return f.result;
      if (f.kind === "refused") return f;
      const route = f.route ?? (f.review === "destructive" ? "review" : "run");
      // A write an earlier generation already took past its decision (sent, delivered, unknown) answers as it stands: its decision is history.
      const past = z.boolean().parse(await a.step(`${name}:past`, async () => !["intent", "awaiting_decision"].includes((await store.tx((tx) => loadWrite(tx, a.ws, f.id))).state)));
      if (!past && (route !== "run" || f.review === "destructive")) {
        const gate = await review(name, f.id, detach, route === "review_then_owner");
        if (gate.kind === "refused") return gate;
        if (gate.kind === "decision") {
          if (detach) return heldBy(f.id, "awaiting_owner");
          const go = await decided(name, gate.id);
          if (go !== "go") return go;
        }
      }
      let out = await a.step(`${name}:effect`, () => send(a.ws, f.id, agent, recheck(f, detach), a.attempt, resumeAuth(f)));
      if (out.kind === "decision") {
        if (detach) return heldBy(f.id, "awaiting_owner");
        const go = await decided(`${name}:gate`, out.id);
        if (go !== "go") return go;
        out = await a.step(`${name}:effect:approved`, () => send(a.ws, f.id, agent, recheck(f, detach), a.attempt, resumeAuth(f)));
        if (out.kind === "decision") throw new Error(`write ${f.id} was escalated again after the owner approved it`);
      }
      if (out.kind !== "unknown") return out;
      return unproven(name, f.id);
    };
  }

  // A write with no attempt: the same record, executor and effect key, once per key; no review hook.
  async function unattended(ws: WorkspaceId, owner: Exclude<Owner, { kind: "attempt" }>, key: string, call: ToolCall, origin: (tx: Tx) => Promise<Refusal | undefined>, claim: string | null = null, appLive?: (tx: Tx) => Promise<Refusal | undefined>): Promise<ToolResult> {
    const signer = owner.kind === "module" ? (owner.app ?? owner.module) : SYSTEM_SIGNER;
    // The origin's own check, then the tool's declared refusal (`sends.<tool>.refuse`), which holds for every origin.
    const check = async (tx: Tx): Promise<Refusal | undefined> => {
      const refused = await origin(tx);
      if (refused) return refused;
      const { rows } = await tx.query("select sends->>'refuse' as why from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, call.connection, call.tool]);
      return typeof rows[0]?.why === "string" ? refuse("tool_refuses", rows[0].why) : undefined;
    };
    const resumeAuth: ResumeAuth = async (tx, w) => {
      const fresh = await loadWrite(tx, ws, w.id);
      const refused = await reauthorize(tx, ws, fresh, appLive);
      return refused ? refused.why : claimResume(tx, ws, fresh.id, true);
    };
    // A retry of the same operation reuses its recorded write instead of rendering again: an existing unknown write is
    // proved (and its approved remaining request resumed, if the module identifies one) rather than replayed.
    const held = await store.tx(async (tx): Promise<Refusal | { id: string; origin: unknown; args: unknown; signed: unknown; signs: string | null } | undefined> => {
      const refused = await check(tx);
      if (refused) return refused;
      const { rows } = await tx.query(
        `select w.id, w.connection, w.tool, w.origin, w.args, w.signed, t.signs from core.writes w
         left join core.tools t on t.workspace_id = w.workspace_id and t.connection = w.connection and t.tool = w.tool
         where w.workspace_id = $1 and w.effect_key = $2`,
        [ws, key],
      );
      if (!rows[0]) return undefined;
      if (rows[0].connection !== call.connection || rows[0].tool !== call.tool) return refuse("conflict", "this operation key already names a write for another tool");
      return { id: z.string().parse(rows[0].id), origin: rows[0].origin, args: rows[0].args, signed: rows[0].signed, signs: z.string().nullable().parse(rows[0].signs ?? null) };
    });
    if (held && "kind" in held) return held;
    if (held) {
      const stored = z.looseObject({ args_digest: z.string().optional() }).safeParse(held.origin);
      if (stored.success && stored.data.args_digest !== undefined) {
        if (argsDigest(call.args ?? null) !== stored.data.args_digest) return refuse("conflict", "this operation key already recorded a different request");
      } else {
        // Writes recorded before the digest was kept are compared by their prepared arguments.
        const signs = owner.kind === "owner" ? null : held.signs;
        const prepared = await prepareSigned(ws, undefined, { ...call, effect: key }, signs, signer);
        if ("kind" in prepared) return prepared;
        const prior = z.object({ args: z.unknown(), signed: z.object({ field: z.string(), signature: z.string() }).nullable() }).parse({ args: held.args, signed: held.signed });
        const next = JSON.parse(JSON.stringify(prepared.s.args)) as unknown;
        const unsigned = prior.signed?.signature === "" && canonicalJson(JSON.parse(JSON.stringify(prepared.prepared.args))) === canonicalJson(prior.args);
        if (canonicalJson(next) !== canonicalJson(prior.args) && !unsigned) return refuse("conflict", "this operation key already recorded a different request");
      }
      const id = WriteId.parse(held.id);
      const out = await send(ws, id, actorOf(owner), check, claim, resumeAuth);
      if (out.kind === "decision") throw new Error(`write ${id} with no attempt cannot wait on a decision`);
      if (out.kind !== "unknown") return out;
      const proved = await proveUnknown(ws, id, appLive).catch((err: unknown) => (log("error", "writes", `proving ${id} failed`, err), "unknown" as const));
      return proved === "delivered" || proved === "failed" ? result(await store.tx((tx) => loadWrite(tx, ws, id))) : out;
    }
    const signs = await store.tx(async (tx) => {
      const refused = await check(tx);
      if (refused) return refused;
      const tool = await tx.query("select signs from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, call.connection, call.tool]);
      // A system receipt is signed as the product and a module's call as the module; an owner's own action carries the
      // owner's words unsigned.
      return { kind: "signs" as const, field: owner.kind === "owner" ? null : z.string().nullable().parse(tool.rows[0]?.signs ?? null) };
    });
    if (signs.kind === "refused") return signs;
    const r = await request(ws, undefined, { ...call, effect: key }, signs.field, signer);
    if (r.kind === "refused") return r;
    // The owner check runs again where the intent is recorded, so a session revoked meanwhile records nothing.
    const rec = await store.tx(async (tx) => (await check(tx)) ?? record(tx, ws, owner, key, r));
    if (rec.kind === "refused") return rec;
    const out = await send(ws, rec.id, actorOf(owner), check, claim, resumeAuth);
    if (out.kind === "decision") throw new Error(`write ${rec.id} with no attempt cannot wait on a decision`);
    return out;
  }

  // A kernel-composed receipt: only tools on the runtime's allow-list; its args come from kernel code, never from a model.
  // `claim`: a caller whose own lease proves no one else is sending this run names it, so its re-file after a crash
  // settles a claim left `sending` at once (the executor's status, else unknown) instead of waiting for it to be abandoned.
  function systemWrite(ws: WorkspaceId, w: ToolCall & { run: string; name: string; claim?: string }): Promise<ToolResult> {
    const call = { connection: w.connection, tool: w.tool, args: w.args };
    const allowed = (d.systemTools?.() ?? []).some((t) => t.tool === w.tool && (t.connection === undefined || t.connection === w.connection));
    return unattended(ws, { kind: "system", run: w.run }, sha256(`system:${w.run}:${w.name}`), call, async () =>
      allowed ? undefined : refuse("not_allowed", `${w.connection} ${w.tool} is not a kernel receipt`),
      w.claim ?? null,
    );
  }

  // A system receipt already recorded under this run, settled as it stands, with nothing rendered again: a delivered or
  // failed one answers with its outcome, a claim left `sending` by the caller's own dead pass (`claim`) settles now.
  // Undefined when the run has no write yet.
  async function systemResume(ws: WorkspaceId, w: { run: string; name: string; claim?: string }): Promise<ToolResult | undefined> {
    const { rows } = await store.pool.query("select id from core.writes where workspace_id = $1 and effect_key = $2", [ws, sha256(`system:${w.run}:${w.name}`)]);
    const id = rows[0]?.id;
    if (typeof id !== "string") return undefined;
    const out = await send(ws, id, { kind: "system" }, async () => undefined, w.claim ?? null);
    if (out.kind === "decision") throw new Error(`system write ${id} cannot wait on a decision`);
    return out;
  }

  // An action the owner pressed in their own session (a connection's setup step): owner authority, checked by identity.
  function ownerWrite(ws: WorkspaceId, w: ToolCall & { user: UserId; key: string }): Promise<ToolResult> {
    const call = { connection: w.connection, tool: w.tool, args: w.args };
    return unattended(ws, { kind: "owner", user: w.user }, sha256(`owner:${w.user}:${w.key}`), call, async (tx) =>
      (await deciderOf(tx, ws, { user: w.user })) ? undefined : refuse("not_owner", "only the owner's own session starts this action"),
    );
  }

  // An owner action asked again with the same key sends at most once per asking. Its keys form a chain (`key`, `key:1`, …): the
  // first that holds no write sent for nothing (failed, refused, cancelled) answers. A delivered or unknown one answers from its
  // row, never prepared again (a landed proposal moves the pin its request binds); only after a write that sent nothing does
  // the next key file a new one. An unknown one waits for the owner's word or the module's proof.
  async function ownerWriteOnce(ws: WorkspaceId, w: ToolCall & { user: UserId; key: string }): Promise<ToolResult> {
    for (let n = 0; ; n++) {
      const key = n ? `${w.key}:${n}` : w.key;
      const settled = await store.tx(async (tx) => {
        const { rows } = await tx.query("select id, state from core.writes where workspace_id = $1 and effect_key = $2", [ws, sha256(`owner:${w.user}:${key}`)]);
        const state = rows[0]?.state;
        if (state !== "delivered" && state !== "unknown") return state;
        if (!(await deciderOf(tx, ws, { user: w.user }))) return refuse("not_owner", "only the owner's own session starts this action");
        return result(await loadWrite(tx, ws, rows[0].id));
      });
      if (typeof settled === "object") return settled;
      if (settled !== "failed" && settled !== "refused" && settled !== "cancelled") return ownerWrite(ws, { ...w, key });
    }
  }

  // A module's own write outside an attempt (E8: a subscriber's returned call effect), as its `calls.as` agent through
  // the same grant check, record, effect key and executor. Nothing here can wait on a review or a decision, so a
  // destructive tool is refused (an agent's attempt makes it) unless its declared review is none and the autonomy lets
  // the reviewer decide: that reviewer approves it unread, so the write goes as a reversible one would.
  // `app`: an app's call (the apps platform's caller route), as the app's owner agent, signed and recorded as the app and
  // keyed by the app's own request id; `live` re-reads the app's entry wherever the grant is checked.
  // `gated`: a destructive tool gated in code by its own check, made again right before sending (its owner's `tools.gated`,
  // listed under the calling module's own `calls`): it goes with no review, its check being the gate.
  // `resumed`: the kernel filing again a call whose own write the autonomy already let through (an app deploy whose build
  // outlasted its call, `apps.deploy_when_built`): not held for the owner a second time.
  async function moduleWrite(ws: WorkspaceId, w: ToolCall & { module: string; agent: string; authority: Authority; key: string; of?: string[]; gated?: boolean; resumed?: boolean; pausedBy?: { key: string; default: boolean } | undefined; app?: { name: string; live(tx: Tx): Promise<Refusal | undefined> } }): Promise<ToolResult> {
    const call = { connection: w.connection, tool: w.tool, args: w.args };
    const authorizeAgent = d.authorizeAgent;
    if (!authorizeAgent) return refuse("not_wired", "module calls are not wired in this build");
    const owner = { kind: "module" as const, module: w.module, agent: w.agent, authority: w.authority, ...(w.app ? { app: w.app.name } : {}), ...(w.of ? { of: w.of } : {}) };
    const effect = w.app ? appEffectKey(w.app.name, w.key) : moduleEffectKey(w.module, w.key);
    const check = async (tx: Tx): Promise<Refusal | undefined> => {
      const gone = await w.app?.live(tx);
      if (gone) return gone;
      // The module's own kill switch (`calls.paused_by`), read at intent and again right before sending.
      if (w.pausedBy) {
        const { rows } = await tx.query("select value from core.settings where workspace_id = $1 and key = $2", [ws, w.pausedBy.key]);
        if ((rows.length ? rows[0]?.value : w.pausedBy.default) === true) return refuse("paused", `${w.module} is paused (${w.pausedBy.key}): its own writes wait for the resume`);
      }
      const v = await authorizeAgent(tx, ws, { module: w.module, agent: w.agent, ...(w.of ? { of: w.of } : {}) }, { ...call, effect }, w.authority);
      if (v.kind === "refused") return v;
      // Nothing here can wait on a review: a write that must be reviewed before it discloses is made by an agent's attempt.
      if (v.discloses) return refuse("review_refused", `${w.connection} ${w.tool} is seen beyond the workspace and was caused by someone else's message: an agent's attempt makes it, reviewed`);
      if (v.access === "read") return refuse("not_a_write", `${w.connection} ${w.tool} is a read`);
      if (v.access === "destructive" && v.rule !== "none" && w.gated !== true) return refuse("needs_review", `${w.connection} ${w.tool} is destructive: an agent's attempt makes it, where it is reviewed`);
      // No owner can be asked here: while the install's autonomy holds the write for the owner, a module's own write waits for an agent's attempt.
      if (d.route && w.resumed !== true && (await d.route(tx, ws, v.access)) === "review_then_owner") return refuse("autonomy_holds", `the install's autonomy holds ${w.connection} ${w.tool} for the owner: an agent's attempt makes it`);
      return undefined;
    };
    return unattended(ws, owner, effect, call, check, null, w.app?.live);
  }

  const lockDecisionTask = async (tx: Tx, ws: WorkspaceId, id: string): Promise<boolean> => {
    const { rows } = await tx.query("select task_id from core.decisions where workspace_id = $1 and id = $2", [ws, id]);
    if (!rows[0]) return false;
    await lockTask(tx, ws, TaskId.parse(rows[0].task_id));
    return true;
  };

  // D2, guarded on the deadline: the decision expires, its write is cancelled and the owner hears of it once.
  async function expire(tx: Tx, ws: WorkspaceId, id: string): Promise<boolean> {
    if (!(await lockDecisionTask(tx, ws, id))) return false;
    const { rows } = await tx.query(
      "update core.decisions set state = 'expired' where workspace_id = $1 and id = $2 and state = 'pending' and expires_at <= clock_timestamp() returning *",
      [ws, id],
    );
    if (!rows[0]) return false;
    const system: Actor = { kind: "system" };
    const dec = await answered(tx, ws, rows[0], { decision: "expired" }, system);
    await recordNotice(tx, ws, { source: "core", key: `decision.expired:${dec.id}`, actor: system, task: dec.task_id, notice: { kind: "alert", text: "A decision you were asked for expired before you answered, so its write was cancelled." } });
    return true;
  }

  // The owner's decision, its write, the task and the run's resume commit together, bound to the exact digest and deadline.
  async function decide(
    tx: Tx,
    ws: WorkspaceId,
    id: string,
    // `stale`: a reject that clears a stale or duplicate decision, never the owner's veto.
    b: { digest: string; decision: "approve" | "reject"; by: Decider; via: "board" | "mcp" | "device" | "channel"; reason?: string; stale?: boolean },
  ): Promise<{ id: string; state: "approved" | "rejected" } | Refusal> {
    const user = await deciderOf(tx, ws, b.by);
    if (!user) return refuse("not_owner", "only the owner or the owner's paired device decides");
    if (b.stale && b.decision !== "reject") return refuse("invalid", "only a reject can mark a decision stale");
    const state = b.decision === "approve" ? "approved" : "rejected";
    if (!(await lockDecisionTask(tx, ws, id))) return refuse("not_found", "no such decision");
    const { rows } = await tx.query(
      `update core.decisions set state = $4, decided_by = $5, via = $6, reason = $7, stale = $8
       where workspace_id = $1 and id = $2 and state = 'pending' and digest = $3 and expires_at > clock_timestamp() returning *`,
      [ws, id, b.digest, state, JSON.stringify(b.by), b.via, b.reason ?? null, b.stale === true],
    );
    if (!rows[0]) {
      if (await expire(tx, ws, id)) return refuse("expired", "the decision expired before it was made");
      const cur = await tx.query("select state from core.decisions where workspace_id = $1 and id = $2", [ws, id]);
      if (!cur.rows[0]) return refuse("not_found", "no such decision");
      if (cur.rows[0].state !== "pending") return refuse("not_pending", `the decision is already ${String(cur.rows[0].state)}`);
      return refuse("digest_mismatch", "the request changed since it was shown: decide on the current one");
    }
    const actor: Actor = { kind: "user", user };
    // The write never sends either way; a stale reject tells the run it was cleared, not refused by the owner.
    const said = { decision: b.decision, ...(b.stale ? { stale: true as const } : {}) };
    const dec = await answered(tx, ws, rows[0], said, actor);
    await event(tx, ws, "decision.made", dec.id, actor, dec.task_id, { decision: b.decision, via: b.via, ...(b.stale ? { stale: true } : {}) });
    return { id: dec.id, state };
  }

  // A write whose delivery is unknown becomes `delivered` or `failed`, by the owner's word or by proof (`settleUnknown`). Sending
  // again is a new write, never this one replayed. Returns the self-task holding the write, and the run's key when an earlier kernel's run waits.
  async function resolve(
    tx: Tx,
    ws: WorkspaceId,
    id: string,
    outcome: "delivered" | "failed",
    actor: Actor,
    o: { detail: unknown; notify?: boolean },
  ): Promise<{ task: TaskId | null; waitTask: TaskId | null; origKey: string | null; connection: string } | Refusal> {
    // The write's task, then the self-task holding the write: parent before child, as closing a parent locks.
    const of = await tx.query("select task_id, wait_task from core.writes where workspace_id = $1 and id = $2", [ws, id]);
    if (of.rows[0]?.task_id) await lockTask(tx, ws, TaskId.parse(of.rows[0].task_id));
    if (of.rows[0]?.wait_task) await lockTask(tx, ws, TaskId.parse(of.rows[0].wait_task));
    const { rows } = await tx.query(
      `select w.task_id, w.wait_task, i.origin_key, w.connection, w.claimed_by, w.updated_at from core.writes w
       left join core.attempts a on a.workspace_id = w.workspace_id and a.id = w.attempt_id
       left join core.work_items i on i.workspace_id = a.workspace_id and i.id = a.work_item
       where w.workspace_id = $1 and w.id = $2 and w.state = 'unknown' for update of w`,
      [ws, id],
    );
    if (!rows[0]) return refuse("not_unknown", "the write's delivery is not unknown");
    const resuming = z.string().nullable().parse(rows[0].claimed_by)?.startsWith("resume:") === true && Date.now() - z.coerce.date().parse(rows[0].updated_at).getTime() < ABANDONED_MS;
    if (actor.kind !== "system" && resuming) return refuse("in_flight", "this write's missing request is being resumed");
    const task = TaskId.nullable().parse(rows[0].task_id);
    const waitTask = TaskId.nullable().parse(rows[0].wait_task);
    const origKey = z.string().nullable().parse(rows[0].origin_key);
    if (o.notify && outcome === "failed") await lockNumbering(tx, ws);
    await move(tx, ws, { id, state: "unknown", task_id: task }, { kind: "resolved", outcome }, actor, o.detail);
    await event(tx, ws, "delivery.resolved", id, actor, task, { outcome });
    return {
      task,
      waitTask,
      origKey,
      connection: z.string().parse(rows[0].connection),
    };
  }

  // The one place an unknown write's settled outcome reaches whoever waits on it, whoever settled it (the owner's word or a module's
  // proof): the typed wait on the write (once) or a run's own wait.
  async function deliver(tx: Tx, ws: WorkspaceId, id: string, r: Exclude<Awaited<ReturnType<typeof resolve>>, Refusal>, outcome: "delivered" | "failed", actor: Actor): Promise<void> {
    await d.taskWaits.end(tx, ws, { source: WRITES_SOURCE, key: deliveryKey(id), outcome: outcome === "delivered" ? "delivered: the write reached its target" : "failed: the write did not reach its target, and nothing was sent again" });
    // A write a self-task holds is that task's to report.
    if (r.waitTask) return;
    // A run an earlier kernel parked on this write's delivery (it waits on the owner's word, with no deadline once escalated) is released
    // by whoever settles the write. No new run waits here; this line goes once every such run has ended.
    if (r.task && r.origKey) {
      await d.taskWaits.resumed(tx, ws, r.task, waitName(r.origKey, "delivery", id), { outcome });
      await d.engine.signal(tx, waitName(r.origKey, "delivery", id), { outcome });
      await d.engine.signal(tx, waitName(r.origKey, "delivery", `${id}:escalated`), { outcome });
    }
  }

  // The checkpoint's settle (K96): a run an earlier kernel parked on an unknown write's delivery is released now, with the outcome
  // still unknown, so it goes on as a run of today's kernel does (told once, armed on the write's proof). Once a required stop has run
  // this, nothing waits on a delivery and `deliver`'s run branch goes.
  async function releaseParked(): Promise<number> {
    const { rows } = await store.pool.query("select workspace_id, id, waiting_on->>'wait' as wait from core.tasks where waiting_on->>'kind' = 'delivery' and waiting_on ? 'run'");
    for (const r of rows) {
      const ws = WorkspaceId.parse(r.workspace_id);
      const task = TaskId.parse(r.id);
      const wait = z.string().parse(r.wait);
      await store.tx(async (tx) => {
        await lockTask(tx, ws, task);
        await d.taskWaits.resumed(tx, ws, task, wait, { outcome: "unknown" });
        await d.engine.signal(tx, `${wait}:escalated`, { outcome: "unknown" });
      });
    }
    return rows.length;
  }

  // The owner's word on a write whose delivery is unknown.
  async function resolveUnknown(tx: Tx, ws: WorkspaceId, id: string, outcome: "delivered" | "failed", by: Decider): Promise<{ id: string } | Refusal> {
    const user = await deciderOf(tx, ws, by);
    if (!user) return refuse("not_owner", "only the owner or the owner's paired device resolves a delivery");
    const actor: Actor = { kind: "user", user };
    // The owner's word replaces the lost send's reason, so the run never reads that reason as the vendor's result.
    const r = await resolve(tx, ws, id, outcome, actor, { detail: outcome === "delivered" ? { resolvedBy: "owner" } : "the owner says it was not delivered" });
    if ("kind" in r) return r;
    await deliver(tx, ws, id, r, outcome, actor);
    return { id };
  }

  // The owning module's proof for an unknown write (its `hook:status`, through the executor): a proven outcome moves the write through
  // the same transition as the owner's word and reaches its waiters, once. An answer that proves nothing (inconclusive, no handler, a
  // vendor error) changes nothing, sends nothing and makes no task. Read outside any transaction; the move re-checks the state under the locks.
  // `background`: the periodic pass, which only observes an attempt's write (no resume of its remainder).
  async function proveUnknown(ws: WorkspaceId, id: WriteId, appLive?: (tx: Tx) => Promise<Refusal | undefined>, background = false): Promise<"delivered" | "failed" | "unknown" | "unsupported"> {
    const w = await store.tx((tx) => loadWrite(tx, ws, id));
    if (w.state !== "unknown") return w.state === "delivered" || w.state === "failed" ? w.state : "unknown";
    // A write closed unverified at an upgrade is never checked again, a retry's or a resume's proof included: nothing can prove
    // it, so nothing waits on it.
    if (w.closed_at) return "unsupported";
    const s = await statusOf(ws, w, appLive, background && w.origin === null).catch((err: unknown) => (log("error", "writes", `proving ${id} failed`, err), { status: "unknown" as const }));
    if (s.status === "unknown" || s.status === "unsupported") {
      // Tried and nothing proven: the next check follows the write's backoff. A module with no way to prove it ends the checks.
      await store.pool.query("update core.writes set proved_at = now() where workspace_id = $1 and id = $2 and state = 'unknown'", [ws, id]);
      if (s.status === "unsupported") await store.tx((tx) => exhaust(tx, ws, id));
      return s.status;
    }
    const proved = s.status;
    const reason = typeof s.result === "string" ? s.result : "the module proved it was not delivered";
    const notify = proved === "failed" && tellsRequester(w);
    return store.tx(async (tx) => {
      const r = await resolve(tx, ws, id, proved, { kind: "system" }, { detail: proved === "delivered" ? (s.result ?? { resolvedBy: "proof" }) : reason, notify });
      if ("kind" in r) return (await loadWrite(tx, ws, id)).state === "delivered" ? "delivered" : "failed";
      await deliver(tx, ws, id, r, proved, { kind: "system" });
      if (notify) await d.taskWaits.writeFailed(tx, ws, id, { error: reason, by: { kind: "system" } });
      return proved;
    });
  }

  // Automatic checks of an unknown write end, once: on an `unsupported` answer or 7 days after it became unknown. Locks the
  // write's task, then the write, then the event head (as `resolve`). The write's open task with an agent gets one
  // `write.unresolved` input to settle it; with none, it waits in Needs You. Answers whether this call ended them.
  async function exhaust(tx: Tx, ws: WorkspaceId, id: string): Promise<boolean> {
    const of = await tx.query("select task_id from core.writes where workspace_id = $1 and id = $2", [ws, id]);
    const task = TaskId.nullable().parse(of.rows[0]?.task_id ?? null);
    if (task) await lockTask(tx, ws, task);
    const { rows } = await tx.query(
      "update core.writes set proof_ended_at = now() where workspace_id = $1 and id = $2 and state = 'unknown' and proof_ended_at is null returning connection, tool",
      [ws, id],
    );
    if (!rows[0]) return false;
    await event(tx, ws, "write.unresolved", id, { kind: "system" }, task, { connection: z.string().parse(rows[0].connection), tool: z.string().parse(rows[0].tool) });
    if (task) await d.taskWaits.unresolved(tx, ws, WriteId.parse(id));
    return true;
  }

  // The owner is asked, once, about an exhausted write no agent still owes (a run that ended without settling it, a Stop, a
  // reassignment, a closed task, a disabled agent, an input left unread past UNRESOLVED_IDLE_MS). An input a live run claimed
  // stays owed whatever its age. A system receipt is never the owner's, nor a write closed unverified.
  async function askOwner(): Promise<void> {
    const { rows } = await store.pool.query(
      `update core.writes w set owner_needed_at = now()
       where w.state = 'unknown' and w.proof_ended_at is not null and w.owner_needed_at is null and w.origin->>'kind' is distinct from 'system' and w.closed_at is null
         and w.visibility is distinct from 'workspace'
         and not exists (
           select 1 from core.tasks t
             join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id and g.enabled
             join core.inputs i on i.workspace_id = t.workspace_id and i.agent_id = g.id and i.task_id = t.id and i.body->>'kind' = 'write.unresolved' and i.body->>'write' = w.id::text
             join core.pending p on p.workspace_id = t.workspace_id and p.agent_id = g.id and p.task_id = t.id
             left join core.work_items wi on wi.workspace_id = p.workspace_id and wi.id = p.item
           where t.workspace_id = w.workspace_id and t.id = w.task_id and ${OPEN_TASK("t")}
             and ((p.live_run is not null and i.revision > wi.from_rev and i.revision <= wi.to_rev)
               or (p.acked < i.revision and i.at > now() - make_interval(secs => $1))))
       returning w.workspace_id, w.id, w.task_id, w.connection, w.tool`,
      [UNRESOLVED_IDLE_MS / 1000],
    );
    for (const r of rows) {
      await store.tx((tx) => event(tx, WorkspaceId.parse(r.workspace_id), "write.unresolved", `${String(r.id)}:owner`, { kind: "system" }, TaskId.nullable().parse(r.task_id), { connection: r.connection, tool: r.tool, owner: true }))
        .catch((err: unknown) => log("error", "writes", `announcing ${String(r.id)} to the owner failed`, err));
    }
  }

  // The periodic pass. Writes past their window end first (whatever their connection's state: no vendor is called). Then each
  // unknown write still being checked is checked again on its own backoff: a quarter of the time since it became unknown,
  // at least 2 minutes and at most an hour apart; a disabled connection is not called. Then the owner hears of what no agent owes.
  async function proveUnknowns(): Promise<void> {
    const old = await store.pool.query(
      `select workspace_id, id from core.writes where state = 'unknown' and proof_ended_at is null
         and coalesce(unknown_at, updated_at) < now() - make_interval(days => $1) limit 100`,
      [PROOF_WINDOW_DAYS],
    );
    for (const r of old.rows) {
      await store.tx((tx) => exhaust(tx, WorkspaceId.parse(r.workspace_id), z.string().parse(r.id))).catch((err: unknown) => log("error", "writes", `ending the checks of ${String(r.id)} failed`, err));
    }
    const { rows } = await store.pool.query(
      `select w.workspace_id, w.id from core.writes w
       where w.state = 'unknown' and w.proof_ended_at is null
         and coalesce(w.unknown_at, w.updated_at) >= now() - make_interval(days => $1)
         and not exists (select 1 from core.connections c where c.workspace_id = w.workspace_id and c.name = w.connection and c.status = 'disabled')
         and (w.proved_at is null
           or now() - w.proved_at >= least(greatest((w.proved_at - coalesce(w.unknown_at, w.proved_at)) / 4, interval '2 minutes'), interval '1 hour'))
       order by coalesce(w.proved_at, '-infinity'::timestamptz) limit 100`,
      [PROOF_WINDOW_DAYS],
    );
    for (const r of rows) {
      try {
        await proveUnknown(WorkspaceId.parse(r.workspace_id), WriteId.parse(r.id), undefined, true);
      } catch (err) {
        log("error", "writes", `proving ${String(r.id)} failed`, err);
      }
    }
    await askOwner();
  }

  // The agent holding an exhausted write's task settles it ([R:core.delivery-unknown]): `delivered`, citing a read its own run
  // made after the write became unknown, on the write's connection and account, whose result shows this write's own text in
  // its target; or `unverifiable`, which asks the owner, except for a workspace-only tool whose write stays unconfirmed. An agent
  // never records `not_delivered`: a wrong one would lead to a resend. Locks the task, then the write, then the event head.
  async function settleByAgent(ref: AttemptRef, id: WriteId, outcome: "delivered" | "unverifiable", evidence?: { quote: string }): Promise<{ outcome: "delivered" | "owner" | "unconfirmed" } | Refusal> {
    return store.tx(async (tx) => {
      const of = await tx.query("select task_id from core.writes where workspace_id = $1 and id = $2", [ref.ws, id]);
      if (!of.rows[0]) return refuse("not_found", "no such write");
      if (of.rows[0].task_id !== ref.task) return refuse("stale_authority", "that write is not on the task this run holds");
      await lockTask(tx, ref.ws, ref.task);
      await tx.query("select 1 from core.writes where workspace_id = $1 and id = $2 for update", [ref.ws, id]);
      if (!(await holdsUnderTaskLock(tx, ref))) return refuse("stale_authority", "this attempt no longer holds the task");
      const w = await loadWrite(tx, ref.ws, id);
      if (w.state !== "unknown") return refuse("not_unknown", "the write's delivery is not unknown");
      if (!w.proof_ended_at) return refuse("not_exhausted", "the write is still being checked automatically: leave it to its checks");
      if (w.closed_at) return refuse("closed", "this write was closed unverified at an upgrade: nothing is left to settle");
      if (w.claimed_by?.startsWith("resume:") && Date.now() - w.updated_at.getTime() < ABANDONED_MS) return refuse("in_flight", "this write's missing request is being resumed");
      const actor: Actor = { kind: "agent", agent: ref.agent, attempt: ref.attempt };
      if (outcome === "unverifiable") {
        if (w.visibility === "workspace") return { outcome: "unconfirmed" as const };
        await tx.query("update core.writes set owner_needed_at = now() where workspace_id = $1 and id = $2 and owner_needed_at is null", [ref.ws, id]);
        await event(tx, ref.ws, "write.unresolved", `${id}:owner`, actor, w.task_id, { connection: w.connection, tool: w.tool, owner: true });
        return { outcome: "owner" as const };
      }
      if (!evidence) return refuse("no_readback", "delivered needs evidence: quote the read that shows the write arrived");
      if (collapse(evidence.quote).length < 8) return refuse("bad_args", "the quote needs at least 8 characters of the write's own words");
      const signs = w.rules?.signs;
      const texts = signs ? signedFieldsIn(w.args, signs).flatMap((at) => { const t = fieldAt(w.args, at); return typeof t === "string" ? [t] : []; }) : [];
      if (!quotedFromWrite(evidence.quote, w.rendered ?? w.args, texts)) return refuse("quote_not_sent", "the quote is not from this write's own text");
      const reads = await tx.query(
        `select c.text from core.tool_calls c join core.sandboxes s on s.workspace_id = c.workspace_id and s.id = c.sandbox
         where c.workspace_id = $1 and s.launched_by = $2 and c.at > $3 and c.connection = $4 and c.access = 'read' and not c.is_error and c.account = $5
         order by c.at desc limit 50`,
        [ref.ws, ref.attempt, w.unknown_at ?? w.updated_at, w.connection, w.account ?? "default"],
      );
      const target = targetOf(w.rules?.destination);
      let best: Exclude<ReturnType<typeof proves>, { ok: true }> | undefined;
      const rank = { no_readback: 0, readback_off_target: 1, readback_not_fresh: 2 } as const;
      for (const r of reads.rows) {
        // The message must be dated at or after the claim to send (the intent may wait on review long before it).
        const p = proves(z.string().parse(r.text), evidence.quote, w.sending_at ?? w.created_at, target);
        if (p.ok) {
          const out = await resolve(tx, ref.ws, id, "delivered", actor, { detail: { resolvedBy: "agent", evidence: collapse(evidence.quote) } });
          if ("kind" in out) return out;
          await deliver(tx, ref.ws, id, out, "delivered", actor);
          return { outcome: "delivered" as const };
        }
        if (!best || rank[p.code] > rank[best.code]) best = p;
      }
      return best ? refuse(best.code, best.why) : refuse("no_readback", "no successful read on this write's connection and account, made by this run after the write became unknown");
    });
  }

  // The system's word on an unknown delivery, from proof read at the vendor: the same transition as the owner's, with the proof as its
  // outcome. It wakes no run; the caller closes the self-task that held the write (the returned `waitTask`).
  async function settleUnknown(tx: Tx, ws: WorkspaceId, id: string, outcome: "delivered" | "failed", proof: string): Promise<{ waitTask: TaskId | null } | Refusal> {
    const r = await resolve(tx, ws, id, outcome, { kind: "system" }, { detail: outcome === "delivered" ? { resolvedBy: "proof", proof } : proof });
    return "kind" in r ? r : { waitTask: r.waitTask };
  }

  // An attempt's write left in `intent` (its review never ran or never answered: the run ended, the kernel restarted) is refused
  // after an hour with nobody holding it: no decision asks the owner, no run of its item is live, and no self-task holds it. Under the
  // task's lock, the write read again, so a review that finished meanwhile is left as it is.
  async function refuseAbandonedIntents(): Promise<void> {
    const { rows } = await store.pool.query(
      `select w.workspace_id, w.id, w.task_id from core.writes w join core.attempts a on a.workspace_id = w.workspace_id and a.id = w.attempt_id
       where w.state = 'intent' and w.origin is null and w.wait_task is null and w.task_id is not null and a.state <> 'running'
         and a.ended_at < now() - make_interval(secs => $1) and w.updated_at < now() - make_interval(secs => $1)
         and not exists (select 1 from core.decisions x where x.workspace_id = w.workspace_id and x.write_id = w.id)
         and not exists (select 1 from core.pending p where p.workspace_id = w.workspace_id and p.item = a.work_item and p.live_run is not null)`,
      [INTENT_ABANDONED_MS / 1000],
    );
    for (const r of rows) {
      const ws = WorkspaceId.parse(r.workspace_id);
      try {
        await store.tx(async (tx) => {
          await lockTask(tx, ws, TaskId.parse(r.task_id));
          const w = await loadWrite(tx, ws, z.string().parse(r.id));
          const live = await tx.query(
            "select 1 from core.attempts a join core.pending p on p.workspace_id = a.workspace_id and p.item = a.work_item and p.live_run is not null where a.workspace_id = $1 and a.id = $2",
            [ws, w.attempt_id],
          );
          if (w.state === "intent" && !live.rowCount) await move(tx, ws, w, { kind: "refuse" }, { kind: "system" }, "abandoned: the run that made this write ended before its review answered");
        });
      } catch (err) {
        log("error", "writes", `refusing the abandoned intent ${String(r.id)} failed`, err);
      }
    }
  }

  // A claim whose run ended without replaying it (killed on its last try, or the task closed) is settled here, so it
  // never stays `sending`: the executor's status proves the outcome, or the owner sees `unknown`. A superseded run's
  // process may still be awaiting the vendor, so only a claim untouched for longer than any vendor call is abandoned.
  async function reconcileSends(): Promise<void> {
    await refuseAbandonedIntents();
    // A decision a self-task holds has no run to wake at its deadline: it expires here.
    const due = await store.pool.query(
      `select d.workspace_id, d.id from core.decisions d join core.writes x on x.workspace_id = d.workspace_id and x.id = d.write_id
       where d.state = 'pending' and d.expires_at <= now() and x.wait_task is not null`,
    );
    for (const r of due.rows) await store.tx((tx) => expire(tx, WorkspaceId.parse(r.workspace_id), z.string().parse(r.id)));
    const { rows } = await store.pool.query(
      `select w.workspace_id, w.id from core.writes w left join core.attempts a on a.workspace_id = w.workspace_id and a.id = w.claimed_by
       where w.state = 'sending' and a.state is distinct from 'running' and w.updated_at < now() - make_interval(secs => $1)`,
      [ABANDONED_MS / 1000],
    );
    for (const r of rows) {
      const ws = WorkspaceId.parse(r.workspace_id);
      try {
        const w = await store.tx((tx) => loadWrite(tx, ws, z.string().parse(r.id)));
        const s = await statusOf(ws, w, undefined, w.origin === null);
        await store.tx((tx) =>
          s.status === "failed"
            ? failed(tx, ws, w, "sending", { kind: "lost", status: "failed" }, { kind: "system" }, s.result, false)
            : move(tx, ws, w, { kind: "lost", status: s.status === "unsupported" ? "unknown" : s.status }, { kind: "system" }, s.result),
        );
      } catch (err) {
        // One vendor's failed status lookup never holds up the other writes; the next pass retries this one.
        log("error", "writes", `reconciling ${String(r.id)} failed`, err);
      }
    }
  }

  return { toolStep, systemWrite, systemResume, ownerWrite, ownerWriteOnce, moduleWrite, decide, resolveUnknown, settleUnknown, settleByAgent, reconcileSends, proveUnknown, proveUnknowns, releaseParked, notifyNextLegRefused };
}
export type Writes = ReturnType<typeof createWrites>;
