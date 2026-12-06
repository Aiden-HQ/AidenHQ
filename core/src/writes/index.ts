import type { AttemptRef, Refusal } from "../kinds/index.ts";

// The tool seam the attempt context names; Task 8 implements it with the write record.
export type ToolResult = { kind: "ok"; result: unknown } | { kind: "refused"; code: string; why: string } | { kind: "failed"; error: string } | { kind: "unknown" };
export type ToolStep = (name: string, call: { connection: string; tool: string; args: unknown }) => Promise<ToolResult>;

// The module host's tool registry, injected so `writes` never imports it; absent, phase 1 runs with no tools wired.
export type ToolPorts = {
  prepare(ref: AttemptRef | undefined, c: { connection: string; tool: string; args: unknown }): Promise<{ args: unknown; account?: string } | Refusal>;
  render?(ref: AttemptRef | undefined, c: { connection: string; tool: string; account?: string; args: unknown }): Promise<{ rendered: unknown } | Refusal>;
  read(ref: AttemptRef, c: { connection: string; tool: string; args: unknown }): Promise<ToolResult>;
};
