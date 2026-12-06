// The tool seam the attempt context names; Task 8 implements it with the write record.
export type ToolResult = { kind: "ok"; result: unknown } | { kind: "refused"; code: string; why: string } | { kind: "failed"; error: string } | { kind: "unknown" };
export type ToolStep = (name: string, call: { connection: string; tool: string; args: unknown }) => Promise<ToolResult>;
