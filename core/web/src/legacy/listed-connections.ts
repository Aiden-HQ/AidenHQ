// Types the web reads from the legacy board server's listed-connections.ts, copied once so core/web imports nothing outside core/.
// Each later task replaces these with the Board contract's types (core/src/board/contract.ts) as it ports the components.

export type ToolClass = "read" | "write" | "destructive";

export type Access = "read" | "write";

export type ListedAuth = { mode: "oauth"; client_id?: string } | { mode: "header"; header?: string } | { mode: "none" };

export interface ListedTool { name: string; class: ToolClass; on: boolean; description?: string }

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
