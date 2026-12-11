import type { Connection } from "@aidenhq/core-sdk";
import { ADDED_MODULE, TIER, type LoadedModule } from "./module.ts";

type Credentialed = Extract<Connection["transport"], { kind: "mcp" | "http" }>;
type Declared = Credentialed["auth"];
type Arm<K extends string> = Extract<Declared, Record<K, unknown>>;

/** How a connection signs its calls: one arm per declared `auth`, plus an adapter's pairing. */
export type ConnectionAuth =
  | { kind: "none" }
  | ({ kind: "oauth" } & Arm<"oauth">)
  | ({ kind: "header" } & Exclude<Arm<"header">, Arm<"secret_map">>)
  | ({ kind: "secret_map" } & Arm<"secret_map">)
  | ({ kind: "path_token" } & Arm<"path_token">)
  | ({ kind: "credential" } & Arm<"credential">)
  | { kind: "pairing"; service: string };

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

export function authOf(c: Connection): ConnectionAuth {
  const t = c.transport;
  if (t.kind === "adapter") return { kind: "pairing", service: t.service };
  if (t.kind === "worker" || t.auth === "none") return { kind: "none" };
  const a = t.auth;
  if ("oauth" in a) return { kind: "oauth", ...a };
  if ("secret_map" in a) return { kind: "secret_map", ...a };
  if ("path_token" in a) return { kind: "path_token", ...a };
  if ("credential" in a) return { kind: "credential", ...a };
  return { kind: "header", ...a };
}

/** The module secret a connection signs with: a key header's or a path token's. */
export const signingSecret = (a: ConnectionAuth): string | undefined => (a.kind === "header" ? a.secret : a.kind === "path_token" ? a.path_token : undefined);

/** Whether the connection's own row starts signed out: it holds a credential of its own, or borrows one. */
export const signsIn = (a: ConnectionAuth): boolean => a.kind === "oauth" || a.kind === "header" || a.kind === "path_token" || a.kind === "credential";

const SETTING_REF = /\$\{settings\.([A-Za-z0-9_.-]+)\}/g;
/** Whether `text` still holds a `${settings.x}` placeholder, which is not an address or a header value yet. */
export const hasSettingRef = (text: string): boolean => new RegExp(SETTING_REF.source).test(text);

/** The declaration with every `${settings.x}` of its address, headers and public OAuth client id replaced; a setting with no value stays a placeholder, which no request is sent for. */
function substituted(c: Connection, setting: (key: string) => string | undefined): Connection {
  const sub = (text: string) => text.replace(SETTING_REF, (all, key: string) => setting(key) ?? all);
  const t = c.transport;
  if (t.kind !== "mcp" && t.kind !== "http") return c;
  const a = t.auth;
  const auth = typeof a === "object" && "oauth" in a && a.oauth.client?.id ? { oauth: { ...a.oauth, client: { ...a.oauth.client, id: sub(a.oauth.client.id) } } } : a;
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
