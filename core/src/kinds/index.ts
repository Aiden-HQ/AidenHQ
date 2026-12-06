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

// A local or third-party module's foreign-runtime container, as the kernel hands it to the updater in the host-apply
// body's `module_services` (phase 3b Task 10; official modules' containers stay the release's `foreign`). Closed on
// purpose: it names no mount, socket, secret or network, so a renderer has nothing to widen. The updater derives the
// container's name, network and volume path from `module` and `service` (below) and the runtime from `placement`.
export const ModuleServiceSpec = z.strictObject({
  module: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  service: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  tier: z.enum(["local", "third-party"]),
  image: z.string().regex(/^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/),
  port: z.number().int().min(1).max(65535),
  command: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()),
  volume: z.boolean(),
  limits: z.strictObject({ memoryMb: z.number().int().positive(), cpus: z.number().positive(), pids: z.number().int().positive() }),
});
export type ModuleServiceSpec = z.infer<typeof ModuleServiceSpec>;

/** Where a module's service runs and is reached: its container (the kernel's address for it), network and data volume. */
export const serviceName = (module: string, service: string) => `aidenhq-mod-${module}-${service}`;
export const serviceNetwork = (module: string) => `aidenhq-mod-${module}`;
export const serviceVolume = (module: string, service: string) => `/var/lib/aidenhq/modules/${module}/${service}`;

/**
 * The runtime a module's service gets on a host (owner decision, decisions.md 2026-12-06): a third-party service needs
 * gVisor (runsc) and stays off without it, with the fix; a trusted local one uses runsc when the host has it, else runc.
 */
export function placement(spec: Pick<ModuleServiceSpec, "tier">, host: { runsc: boolean }): { runtime: "runsc" | "runc" } | { disabled: string } {
  if (host.runsc) return { runtime: "runsc" };
  if (spec.tier === "third-party") return { disabled: "install gVisor (runsc) to run this module's service; see the install guide" };
  return { runtime: "runc" };
}
