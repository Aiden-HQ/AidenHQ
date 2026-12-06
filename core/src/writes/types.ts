import type { AttemptRef, Authority, Input, Refusal, TaskId, WorkspaceId, WriteId } from "../kinds/index.ts";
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
};
export type ToolCall = { connection: string; tool: string; args: unknown };
export type ToolResult = { kind: "ok"; result: unknown } | { kind: "refused"; code: string; why: string } | { kind: "failed"; error: string } | { kind: "unknown" };
export type ToolStep = (name: string, call: ToolCall) => Promise<ToolResult>;
export type WaitOn = { kind: "decision"; run: string; wait: string; decision: string } | { kind: "delivery"; run: string; wait: string; write: WriteId };
// Implemented by `work`, which owns the task lifecycle; writes moves task waits only through it.
export type TaskWaits = {
  wait(tx: Tx, ws: WorkspaceId, task: TaskId, on: WaitOn): Promise<void>;
  // Ends the task's wait only when it is this exact wait, so resolving an older write never releases a newer one.
  resumed(tx: Tx, ws: WorkspaceId, task: TaskId, wait: string, payload: unknown): Promise<void>;
};
export type ReviewHook = (r: { write: WriteRecord; authority: Authority; inputs: Input[] }) => Promise<{ decision: "approve" | "escalate" | "reject"; reason: string }>;
// `unknown` means the vendor may or may not have acted: it is recorded and never retried.
export type Executor = {
  execute(w: { writeId: WriteId; connection: string; tool: string; account?: string; args: unknown; rendered?: unknown; effectKey: string }): Promise<
    { outcome: "delivered"; result: unknown } | { outcome: "failed"; error: string } | { outcome: "unknown"; why: string; sent?: number[] }
  >;
  status?(w: { connection: string; effectKey: string }): Promise<"delivered" | "failed" | "unknown">;
};
// The module host's side of a tool call. `ref` is absent only for an allow-listed system write.
export type ToolPorts = {
  prepare(ref: AttemptRef | undefined, c: ToolCall): Promise<{ args: unknown; account?: string } | Refusal>;
  render?(ref: AttemptRef | undefined, c: ToolCall & { account?: string }): Promise<{ rendered: unknown } | Refusal>;
  read(ref: AttemptRef, c: ToolCall): Promise<ToolResult>;
};
export const defaultPorts: ToolPorts = {
  prepare: async (_ref, c) => ({ args: c.args }),
  read: async () => ({ kind: "refused", code: "not_wired", why: "no module host serves reads in this build" }),
};
