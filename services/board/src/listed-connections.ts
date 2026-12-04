// Connections the owner added from a form (docs/design/connections-simple.md "Add a connection"): the kernel owns the list
// (POST/GET /v1/connections/*); the board forwards the owner's actions with its key, and lists the OAuth ones as live sign-ins.
import { kernelCall, type Kernel } from "./kernel-client.js";
import { McpAuth } from "./mcpauth.js";
import type { Logger } from "pino";
import type { SignIn } from "./app.js";

export type ToolClass = "read" | "write" | "destructive";
export type Access = "read" | "write";
type ListedAuth = { mode: "oauth"; client_id?: string } | { mode: "header"; header?: string } | { mode: "none" };
interface ListedTool { name: string; class: ToolClass; on: boolean; description?: string }
export interface Grants { [agentId: string]: { access: Access; destructive?: string[] } }
export interface ListedConnection {
  name: string;
  label: string;
  kind: "mcp" | "http";
  url: string;
  auth: ListedAuth;
  /** "form": added here, editable. "module": shipped by a module, read-only (Refresh only). */
  origin: "form" | "module";
  module?: string;
  revision: number;
  tools: ListedTool[];
  guide?: string;
  review_all?: boolean;
  grants: Grants;
  listed_at?: string;
}
export interface AgentChoice { id: string; name: string; /** The teammate's job, added by the board. */ job?: string; default: Access | null }
export interface ListedData { ready: boolean; agents: AgentChoice[]; connections: ListedConnection[] }
export interface DraftAuth { mode: "oauth" | "header" | "none"; header?: string; value?: string; client_id?: string; client_secret?: string }
export interface TestBody { name: string; kind: "mcp" | "http"; url: string; auth: DraftAuth; test_path?: string }
export interface TestResult { ok: boolean; error?: string; signin?: true; tools?: { name: string; description?: string; inputSchema?: unknown; proposed: ToolClass }[]; status?: number; sample?: string }
export interface SaveBody { name: string; label?: string; kind: "mcp" | "http"; url: string; auth: DraftAuth; tools: { name: string; class: ToolClass; on: boolean }[]; guide?: string; review_all?: boolean; grants: Grants; revision?: number }
export interface RefreshResult { ok: boolean; tools: { name: string; description?: string; proposed: ToolClass; known: boolean }[]; new_tools: number; error?: string; revision?: number }
export type Owned = { task: string; credential: unknown };

/** The kernel's own refusal, thrown as it is (`status`), or an answer that never came (`status` 0: nothing says it wasn't written). */
export class KernelRefused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface KernelConnections {
  list(): Promise<ListedData>;
  test(b: TestBody): Promise<TestResult>;
  save(b: SaveBody & Owned): Promise<{ record: string; revision: number }>;
  remove(b: { name: string; revision: number } & Owned): Promise<{ record: string }>;
  refresh(name: string): Promise<RefreshResult>;
}

export function kernelConnections(k: Kernel | undefined): KernelConnections {
  const call = async <T>(path: string, body?: unknown, ms = 20_000): Promise<T> => {
    if (!k) throw new KernelRefused(503, "the board has no kernel to keep connections");
    const res = await kernelCall(k, path, { ...(body === undefined ? {} : { body }), ms }).catch((e: Error) => { throw new KernelRefused(0, `the kernel didn't answer: ${e.message}`); });
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    // The backplane's refusal is { error: { code, type, message } }.
    const err = j.error as { message?: unknown } | string | undefined;
    if (!res.ok) throw new KernelRefused(res.status, String((typeof err === "object" ? err?.message : err) ?? j.message ?? `the kernel answered ${res.status}`));
    return j as T;
  };
  return {
    list: () => call("/v1/connections/list"),
    test: (b) => call("/v1/connections/test", b, 60_000),
    save: (b) => call("/v1/connections/save", b, 60_000),
    remove: (b) => call("/v1/connections/remove", b),
    refresh: (name) => call("/v1/connections/refresh", { name }, 60_000),
  };
}

/** The connect and callback paths of a listed connection: namespaced, so a connection's name never shadows a board route. */
const listedPaths = (name: string) => ({ connect: `/connections/${name}/connect`, callback: `/connections/${name}/callback` });

/**
 * The listed OAuth connections as module-style sign-ins (app.ts `SignIn`): the same McpAuth through the kernel's
 * /v1/signin/<name>, so Connect, callback and status are the one mechanism. `register` without an own client, `preregistered` with one.
 */
export function listedSignIns(list: ListedConnection[], kernel: Kernel, taken: ReadonlySet<string>, auths: Map<string, McpAuth>, log?: Logger): SignIn[] {
  return list.flatMap((c) => {
    if (c.origin !== "form" || c.auth.mode !== "oauth" || taken.has(c.name)) return [];
    let auth = auths.get(c.name);
    if (!auth) auths.set(c.name, (auth = new McpAuth(c.label, `${kernel.url}/v1/signin/${c.name}`, kernel.token, log)));
    return [{
      id: c.name,
      label: c.label,
      ...listedPaths(c.name),
      redirect: c.auth.client_id ? "preregistered" : "register",
      missing: `${c.label} isn't signed in yet.`,
      stopped: `${c.label} stopped accepting the sign-in.`,
      fields: [],
      auth,
    } satisfies SignIn];
  });
}
