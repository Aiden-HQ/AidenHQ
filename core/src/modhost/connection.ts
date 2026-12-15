import type { Connection } from "@aidenhq/core-sdk";
import { ADDED_MODULE, TIER, type LoadedModule } from "./module.ts";

type Declared = Extract<Connection["transport"], { kind: "mcp" | "http" }>["auth"];

/** How a connection signs its calls: its declared `auth`, or an adapter's pairing. */
export type ConnectionAuth = Declared | { kind: "pairing"; service: string };

/** One served connection, its `${settings.x}` already substituted (rebuilt at each publish and setting change). */
export type ResolvedConnection = {
  name: string;
  module: LoadedModule;
  decl: Connection;
  transport: Connection["transport"]["kind"];
  // The MCP address or the API base; none for a worker or an adapter.
  endpoint?: string;
  headers: Record<string, string>;
  auth: ConnectionAuth;
  timeoutMs: number;
  hosts: string[];
  // Only an official module's attesting connection carries owner authority.
  attests: boolean;
  // The owner's own connections, served by the kernel's raw get/request tools.
  raw: boolean;
};

// A tool call's bound unless its connection sets `timeout_s`: the manifest's own ceiling, so a slow vendor tool is not cut early.
export const TOOL_MS = 300_000;
/** Where the owner connects a system: the Connections door of the board, named in the errors that send them there. */
export const CONNECTIONS_PAGE = "the Connections page";

export function authOf(c: Connection): ConnectionAuth {
  const t = c.transport;
  if (t.kind === "adapter") return { kind: "pairing", service: t.service };
  return t.kind === "worker" ? { kind: "none" } : t.auth;
}

/** The module secret a connection signs with: a key header's or a path token's. */
export const signingSecret = (a: ConnectionAuth): string | undefined => (a.kind === "header" ? a.secret : a.kind === "path_token" ? a.path_token : undefined);

/** Whether the connection's own row starts signed out: it holds a credential of its own, or borrows one. */
export const signsIn = (a: ConnectionAuth): boolean => a.kind === "oauth" || a.kind === "header" || a.kind === "path_token" || a.kind === "credential";

// A worker connection is served by the module's own code: declared without a worker, it stays visibly unavailable.
// A secret map's entries are the accounts, held in the vault already: there is nothing to connect.
export const transportStatus = (m: LoadedModule, t: Connection): { status: "connected" | "needs_connect" | "problem"; problem: string | null } => {
  if (t.transport.kind === "worker") return m.manifest.worker ? { status: "connected", problem: null } : { status: "problem", problem: `module ${m.name} has no worker yet: these tools are not implemented` };
  const auth = authOf(t);
  return signsIn(auth) || auth.kind === "pairing" ? { status: "needs_connect", problem: null } : { status: "connected", problem: null };
};

const SETTING_REF = /\$\{settings\.([A-Za-z0-9_.-]+)\}/g;
/** Whether `text` still holds a `${settings.x}` placeholder, which is not an address or a header value yet. */
export const hasSettingRef = (text: string): boolean => new RegExp(SETTING_REF.source).test(text);

/** The declaration with every `${settings.x}` of its address, headers and public OAuth client id replaced; a setting with no value stays a placeholder, which no request is sent for. */
function substituted(c: Connection, setting: (key: string) => string | undefined): Connection {
  const sub = (text: string) => text.replace(SETTING_REF, (all, key: string) => setting(key) ?? all);
  const t = c.transport;
  if (t.kind !== "mcp" && t.kind !== "http") return c;
  const a = t.auth;
  const auth = a.kind === "oauth" && a.client?.id ? { ...a, client: { ...a.client, id: sub(a.client.id) } } : a;
  if (t.kind === "http") return { ...c, transport: { ...t, base: sub(t.base), auth } };
  return { ...c, transport: { ...t, url: sub(t.url), auth, ...(t.headers ? { headers: Object.fromEntries(Object.entries(t.headers).map(([k, v]) => [k, sub(v)])) } : {}) } };
}

/** Every connection the modules serve, by name; the first module declaring a name serves it. */
export function resolveConnections(modules: Iterable<LoadedModule>, setting: (m: LoadedModule, key: string) => string | undefined): Map<string, ResolvedConnection> {
  const out = new Map<string, ResolvedConnection>();
  for (const m of modules) {
    for (const [name, declared] of Object.entries(m.manifest.connections ?? {})) {
      if (out.has(name)) continue;
      const decl = substituted(declared, (key) => setting(m, key));
      const t = decl.transport;
      out.set(name, {
        name,
        module: m,
        decl,
        transport: t.kind,
        ...(t.kind === "mcp" ? { endpoint: t.url } : t.kind === "http" ? { endpoint: t.base } : {}),
        headers: t.kind === "mcp" ? (t.headers ?? {}) : {},
        auth: authOf(decl),
        timeoutMs: (decl.timeout_s ?? TOOL_MS / 1000) * 1000,
        hosts: decl.hosts ?? [],
        attests: TIER[m.tier].mayAttest && decl.attests === true,
        raw: m.name === ADDED_MODULE && t.kind === "http",
      });
    }
  }
  return out;
}
