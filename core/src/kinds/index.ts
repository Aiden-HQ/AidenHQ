import { z } from "zod";

export const WorkspaceId = z.uuid().brand<"WorkspaceId">();
export const AgentId = z.uuid().brand<"AgentId">();
export const TaskId = z.uuid().brand<"TaskId">();
export const UserId = z.uuid().brand<"UserId">();
export const AttemptId = z.string().min(1).brand<"AttemptId">();
export const WriteId = z.uuid().brand<"WriteId">();
export type WorkspaceId = z.infer<typeof WorkspaceId>;
export type AgentId = z.infer<typeof AgentId>;
export type TaskId = z.infer<typeof TaskId>;
export type UserId = z.infer<typeof UserId>;
export type AttemptId = z.infer<typeof AttemptId>;
export type WriteId = z.infer<typeof WriteId>;

export const Authority = z.enum(["owner", "external"]);
export type Authority = z.infer<typeof Authority>;

export const Actor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), user: UserId }),
  z.object({ kind: z.literal("agent"), agent: AgentId, attempt: AttemptId }),
  z.object({ kind: z.literal("connector"), connection: z.string(), externalId: z.string(), attestedOwner: z.boolean() }),
  z.object({ kind: z.literal("schedule"), schedule: z.string() }),
  z.object({ kind: z.literal("system") }),
]);
export type Actor = z.infer<typeof Actor>;

export const Input = z.object({ sender: Actor, authority: Authority, body: z.unknown() });
export type Input = z.infer<typeof Input>;

export type Refusal = { kind: "refused"; code: string; why: string };
export const refuse = (code: string, why: string): Refusal => ({ kind: "refused", code, why });

export type AttemptRef = { ws: WorkspaceId; agent: AgentId; task: TaskId; attempt: AttemptId; fence: number; authority: Authority };

// One source scope: the source (its `src_<source>` schema), the connection it reads with, the account and the scope.
export type SourceKey = { source: string; connection: string; account: string; scope: string };

// A sandbox's id: the launcher names and labels its containers by it, and every restart finds the sandbox by it.
export const SandboxId = z.string().regex(/^[a-z0-9_-]{1,64}$/).brand<"SandboxId">();
export type SandboxId = z.infer<typeof SandboxId>;

// One entry of a repository folder at a commit: its path inside the folder, its git mode, and its bytes when it is a
// regular file (sandbox `gitCache.tree`, read by the module host's share export).
export type TreeEntry = { path: string; mode: string; bytes?: Buffer };
