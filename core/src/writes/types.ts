import type { Actor, AgentId, AttemptRef, Authority, Input, Refusal, TaskId, WorkspaceId, WriteId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

export type WriteRecord = {
  id: WriteId;
  connection: string;
  tool: string;
  account?: string;
  args: unknown;
  rendered?: unknown;
  digest: string;
  effectKey: string;
  authority: Authority;
  // The request policy the write was recorded under (null for the owner's own work): the reviewer reads it as a host fact.
  policy: string | null;
};
// `account`: the account the kernel binds a call it composes to (a summoned reply goes as the account the summons came in on); a
// model's call never names one here.
// `via`: the routed tool (`<connection>.<tool>`) this call is a leg of (`sends.route`): its grant and scope authorize the leg. Set
// only by the attempt's router, never from a model's or a box's call.
// `effect`: the call's effect key (its work item and step), set by the write record for the request step and a read's release.
// `gatedReply`: a reply `core.answer` recorded after its usefulness gate passed; set only by the kernel, never from a model's call.
// `destination`: the conversation or channel a send posts to (the request step binds it), absent for every other write.
export type ToolCall = { connection: string; tool: string; args: unknown; account?: string; via?: string; effect?: string; gatedReply?: true; destination?: string };
// `unauthorized`: a read that failed because the connection holds no usable credential for the account (or the vendor answered 401):
// the owner must connect again, so a source reading it is waiting on authorization, not failing.
// `retryAt`: the module threw `RetryAt`: the read cannot succeed before then (epoch ms; a spent vendor budget with a known reset).
// `answered`: the vendor answered and reported the error itself (an MCP tool result marked `isError`): the connection works.
// `unreached`: a failed write the vendor proved could not reach its destination as this connection's identity (or one with no
// credential at all): nothing was sent, and a routed send may try its next leg.
// `account` (a read's): the account the module host actually read as, after resolving a mailbox address or the default.
export type ToolResult = { kind: "ok"; result: unknown; account?: string } | { kind: "refused"; code: string; why: string; retryAt?: number } | { kind: "failed"; error: string; unauthorized?: true; retryAt?: number; answered?: true; unreached?: true } | { kind: "unknown" };
// `detachDecision` (owner chat, boxes): a send the gate escalates is held by a self-task and the call returns at once, so the
// calling task never waits on the owner.
// `resume`: the self-task holding a detached decision sends that write after the owner approved it.
// `epoch`: the box generation a call came from; a write made again in a later epoch of the same work item is the same operation.
// `reuse` (with `epoch`): only the write an earlier epoch of the item made for this call answers; with none, `not_recorded` and nothing is recorded.
// `pin` (a route's first leg): the second leg's account as the call pinned it, recorded with the write.
// `op` (with `epoch`): the step whose key the write is recorded under, when a lookup runs as its own step before that one.
export type ToolStep = (name: string, call: (ToolCall & { detachDecision?: boolean; epoch?: string; reuse?: true; pin?: string; op?: string }) | { resume: WriteId }) => Promise<ToolResult>;
export type WaitOn = { kind: "decision"; run: string; wait: string; decision: string } | { kind: "delivery"; run: string; wait: string; write: WriteId };
// A wait a self-task holds for a write made on another task: no run waits on it.
type DetachedWait = { kind: "decision"; wait: string; decision: string; write: WriteId };
// Implemented by `work`, which owns the task lifecycle; writes moves task waits only through it.
export type TaskWaits = {
  wait(tx: Tx, ws: WorkspaceId, task: TaskId, on: WaitOn): Promise<void>;
  // Ends the task's wait only when it is this exact wait, so resolving an older write never releases a newer one. `by`
  // is whoever ended it; a detached wait's end becomes that actor's input to the self-task's agent.
  resumed(tx: Tx, ws: WorkspaceId, task: TaskId, wait: string, payload: unknown, by?: Actor): Promise<void>;
  // The running attempt's own task holds a detached wait (a write's decision a run left suspended).
  hold(tx: Tx, ws: WorkspaceId, task: TaskId, wait: DetachedWait): Promise<void>;
  detach(
    tx: Tx,
    ws: WorkspaceId,
    o: { parent: TaskId; agent: AgentId; by: Actor; authority: Authority; title: string; body?: string; wait: DetachedWait; effectKey: string; item: string },
  ): Promise<{ task: TaskId; number: number }>;
  // A task waits on a fact its source will report (the typed wait): `end` wakes each waiting task's agent once.
  arm(tx: Tx, ws: WorkspaceId, task: TaskId, o: { source: string; key: string; label: string; item?: string }): Promise<boolean>;
  end(tx: Tx, ws: WorkspaceId, o: { source: string; key: string; outcome: string }): Promise<number>;
  // Closes a self-task that only held a write's delivery for the owner to confirm; the kernel proves or leaves the write unknown itself.
  retire(tx: Tx, ws: WorkspaceId, task: TaskId): Promise<void>;
  // Reports a delivery outcome on the task whose write it is.
  report(tx: Tx, ws: WorkspaceId, task: TaskId, o: { body: string; by: Actor; key: string }): Promise<void>;
  // A write the vendor failed for an attempt's task: tells its requester once that the action did not happen.
  writeFailed(tx: Tx, ws: WorkspaceId, write: WriteId, o: { error: string; by: Actor }): Promise<void>;
  // A write whose automatic checks ended: its open task's agent gets one `write.unresolved` input to settle it.
  unresolved(tx: Tx, ws: WorkspaceId, write: WriteId): Promise<void>;
};
// `ref` is the current, fenced attempt running the review step, not the write row's original attempt.
/** The ask seams a write record calls (`work/asks.ts`): one reply and one action per ask, owned by the write's effect key. */
export type AskSeams = {
  reserveReply(tx: Tx, ws: WorkspaceId, ask: string, effect: string): Promise<"owned" | "lost">;
  reserveAction(tx: Tx, ws: WorkspaceId, ask: string, effect: string, action: { capability: string; version: number; resource: string; transition: string; argsDigest: string }): Promise<"owned" | "lost">;
  settleAskOfWrite(tx: Tx, ws: WorkspaceId, write: { id: string; state: string }): Promise<void>;
};
export type ReviewHook = (r: { write: WriteRecord; authority: Authority; inputs: Input[]; ref: AttemptRef }) => Promise<{ decision: "approve" | "escalate" | "reject"; reason: string }>;
// The recheck before `sending` for a write the owner did not approve; `escalate` makes it an owner decision.
export type SendGate = (tx: Tx, ws: WorkspaceId, write: WriteRecord) => Promise<"proceed" | "escalate">;
// `unknown` means the vendor may or may not have acted: it is recorded and its whole plan is never replayed.
// `resume`: a transaction that rechecks the write's current authorization and claims its approved remaining suffix, answering why not.
export type ResumeCheck = (tx: Tx) => Promise<string | undefined>;
// `retryable` on a failed execute: the caller got an actionable retry path, so no requester notice is sent.
export type Executor = {
  execute(w: { ws: WorkspaceId; writeId: WriteId; connection: string; tool: string; account?: string; args: unknown; rendered?: unknown; effectKey: string }, resume?: ResumeCheck): Promise<
    { outcome: "delivered"; result: unknown } | { outcome: "failed"; error: string; unreached?: true; retryable?: true } | { outcome: "unknown"; why: string; sent?: number[]; notAppliedFrom?: number }
  >;
  // A proved delivery may carry the vendor's recorded result (a module write's receipt), so a write recovered after a
  // restart answers with it. The workspace goes with it, so an executor serving several workspaces proves only its own.
  // `unsupported`: the owner of the connection has no way to prove this write at all (no handler), so no later proof is coming.
  // A proved failure may carry its words (a module write's recorded refusal).
  status?(w: { ws: WorkspaceId; connection: string; effectKey: string }, resume?: ResumeCheck): Promise<"delivered" | "failed" | "unknown" | "unsupported" | { state: "delivered"; result: unknown } | { state: "failed"; error: string }>;
};
// The module host's side of a tool call. `ref` is absent for a write with no attempt (system, owner, module); `ws` is
// always the write's workspace.
export type ToolPorts = {
  prepare(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }): Promise<{ args: unknown; account?: string } | Refusal>;
  // `account`: the account the rendered request goes as, when the render binds another than prepare fixed (a connection's App).
  // `unsigned`: the target is one the owner listed to take agent work as his own sign-in, so its text goes out unsigned.
  render?(ref: AttemptRef | undefined, c: ToolCall & { account?: string }): Promise<{ rendered: unknown; account?: string; unsigned?: true } | Refusal>;
  read(ref: AttemptRef, c: ToolCall): Promise<ToolResult>;
};
export const defaultPorts: ToolPorts = {
  prepare: async (_ref, c) => ({ args: c.args }),
  read: async () => ({ kind: "refused", code: "not_wired", why: "no module host serves reads in this build" }),
};
