import { parseManifest, type Manifest } from "@aidenhq/core-sdk";
import type { CredentialsPort } from "../src/cutover/index.ts";
import type { WorkspaceId } from "../src/kinds/index.ts";
import { credentialStore, pasteableSecrets, resolveConnections, type NetPolicy, type Registry } from "../src/modhost/index.ts";
import type { Store } from "../src/store/index.ts";

// The module host as the cutover's credentials step sees it, for the cutover world: the real credential store (its binding,
// account rows and status) over a registry of the given manifests, the module host's own secret writer, and a probe that
// answers from a table.

type TestVault = { get(k: string): string | undefined; put(k: string, v: string): Promise<void>; remove(k: string): Promise<void>; list(): string[]; all: Map<string, string> };
export function fullVault(): TestVault {
  const all = new Map<string, string>();
  return { all, get: (k) => all.get(k), put: async (k, v) => void all.set(k, v), remove: async (k) => void all.delete(k), list: () => [...all.keys()] };
}

export function manifestOf(yaml: string): Manifest {
  const p = parseManifest(Bun.YAML.parse(yaml), "official");
  if (!p.ok) throw new Error(p.errors.join("; "));
  return p.manifest;
}

export async function credentialsPort(d: { store: Store; ws: WorkspaceId; vault: TestVault; manifests: Manifest[]; settings?: Map<string, unknown>; held?: () => boolean; net?: NetPolicy; probe?: (connection: string) => { kind: "ok" | "skipped" | "failed"; why?: string } }): Promise<CredentialsPort & { probes: string[]; get(connection: string): Promise<unknown>; unbound(connection: string): Promise<boolean> }> {
  const modules = new Map(d.manifests.map((m) => [m.name, { manifest: m }]));
  // The registry's view: an MCP address's `${settings.x}` replaced by the setting's value, as the kernel's loader does.
  const sub = (m: Manifest): Manifest => ({
    ...m,
    connections: Object.fromEntries(
      Object.entries(m.connections ?? {}).map(([n, c]) => {
        if (c.transport.kind !== "mcp") return [n, c];
        const fill = (x: string) => x.replace(/\$\{settings\.([A-Za-z0-9_.-]+)\}/g, (all, k: string) => String(d.settings?.get(k) ?? all));
        // An unset header setting reads as its default (empty), as the live registry's does.
        const headers = c.transport.headers ? Object.fromEntries(Object.entries(c.transport.headers).map(([h, v]) => [h, v.replace(/\$\{settings\.([A-Za-z0-9_.-]+)\}/g, (_all, k: string) => String(d.settings?.get(k) ?? ""))])) : undefined;
        return [n, { ...c, transport: { ...c.transport, url: fill(c.transport.url), ...(headers ? { headers } : {}) } }];
      }),
    ),
  });
  const resolved = () => resolveConnections(d.manifests.map((m) => ({ name: m.name, tier: "official", manifest: sub(m) })) as never, () => undefined);
  const connection = (c: string) => resolved().get(c);
  // as: the credential store reads only `connection` of the registry, and the network only for a refresh (a test hands its own).
  const creds = credentialStore({ store: d.store, ws: d.ws, vault: d.vault, registry: { connection, modules } as unknown as Registry, net: d.net ?? ({} as NetPolicy), ...(d.held ? { held: d.held } : {}) });
  for (const m of d.manifests) {
    await d.store.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded') on conflict do nothing", [d.ws, m.name]);
    for (const c of Object.keys(m.connections ?? {})) await d.store.pool.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, '{}', 'needs_connect') on conflict do nothing", [d.ws, c, m.name]);
  }
  const probes: string[] = [];
  return {
    probes,
    get: (c) => creds.get(c),
    manifests: () => new Map(d.manifests.map((m) => [m.name, m])),
    official: () => new Map(d.manifests.map((m) => [m.name, m])),
    decl: (c) => connection(c)?.decl,
    binding: (c) => creds.binding(c),
    folded: (c) => creds.folded(c),
    destination: (c) => creds.destination(c),
    put: (c, a, t) => creds.put(c, a, t),
    unbound: (c) => creds.unbound(c),
    // The module host's writer: the file, and the sign-in of a connection that signs with it.
    async saveSecret(module, name, value) {
      const m = modules.get(module);
      if (!m || !pasteableSecrets(m).includes(name)) return { kind: "refused", why: `${module} declares no secret ${name}` };
      d.vault.put(`secrets/${module}/${name}`, value);
      for (const [c, decl] of Object.entries(m.manifest.connections ?? {})) {
        const auth = decl.transport.kind === "http" || decl.transport.kind === "mcp" ? decl.transport.auth : "none";
        if (typeof auth === "object" && (("secret" in auth && auth.secret === name) || ("path_token" in auth && auth.path_token === name))) await creds.put(c, "default", { access_token: value });
      }
      return { ok: true };
    },
    // The registry view here follows a save at once, so no wait is owed.
    pause: async () => undefined,
    probe: async (c) => (probes.push(c), d.probe?.(c) ?? { kind: "ok" }),
  };
}
