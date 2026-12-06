import type { Authority, Input, TaskId, WriteId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// The write record's seams, typed now so the attempt context and the composition root compile; Task 8 implements them.
export type WriteRecord = { id: WriteId; connection: string; tool: string; args: unknown; digest: string; effectKey: string; authority: Authority };
export type ToolResult = { kind: "ok"; result: unknown } | { kind: "refused"; code: string; why: string } | { kind: "failed"; error: string } | { kind: "unknown" };
export type ToolStep = (name: string, call: { connection: string; tool: string; args: unknown }) => Promise<ToolResult>;
export type WaitOn = { kind: "decision"; run: string; wait: string; decision: string } | { kind: "delivery"; run: string; wait: string; write: WriteId };
export type TaskWaits = {
  wait(tx: Tx, task: TaskId, on: WaitOn): Promise<void>;
  resumed(tx: Tx, task: TaskId, kind: "decided" | "delivery_resolved"): Promise<{ run: string; name: string } | undefined>;
};
export type ReviewHook = (r: { write: WriteRecord; authority: Authority; inputs: Input[] }) => Promise<{ decision: "approve" | "escalate" | "reject"; reason: string }>;
export type Executor = {
  execute(w: { args: unknown; effectKey: string }): Promise<{ ok: true; result: unknown } | { ok: false; error: string }>;
  status?(effectKey: string): Promise<"delivered" | "failed" | "unknown">;
};
