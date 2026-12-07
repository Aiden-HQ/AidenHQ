import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { LoadedModule } from "./registry.ts";

// The organisations catalogue: shared sign-in clients that an organisation (Polygon) offers its members. The product ships it
// as `core/modules/organisations.json` (legacy's `modules/marketplace.json` `organisations`, same format): each `clients` key
// is a sign-in client secret of a loaded module, its value the public client value. Only these values reach the vault.

/** An organisation as settings and the Connections door read it. */
export type OrgEntry = { id: string; name: string; domains: string[]; clients: { module: string; secret: string; value: string }[] };

const Entry = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/),
  name: z.string().trim().min(1).max(60),
  domains: z.array(z.string()).default([]),
  clients: z.record(z.string(), z.string()),
  read_only: z.array(z.string()).optional(),
  note: z.string().optional(),
});

/** The sign-in client secrets a module declares (an OAuth connection's client id and secret): the only secrets a catalogue may carry. */
function clientSecrets(m: Pick<LoadedModule, "manifest">): string[] {
  return Object.values(m.manifest.connections ?? {}).flatMap((c) => {
    const auth = c.transport.kind === "mcp" || c.transport.kind === "http" ? c.transport.auth : "none";
    return typeof auth === "object" && "oauth" in auth ? [auth.oauth.client?.id_secret, auth.oauth.client?.secret_secret].filter((s): s is string => typeof s === "string") : [];
  });
}

/**
 * The catalogue file as the loaded modules resolve it. An entry that is malformed is left out (one bad entry never hides the
 * others); a client whose official module isn't loaded is left out, as legacy left out a disabled module's, and an organisation left
 * with no client is not offered.
 */
export function readOrganisations(file: string, modules: Iterable<Pick<LoadedModule, "name" | "manifest" | "tier">>): OrgEntry[] {
  if (!existsSync(file)) return [];
  const list = z.object({ organisations: z.array(z.unknown()).default([]) }).parse(JSON.parse(readFileSync(file, "utf8"))).organisations;
  const owner = new Map<string, string>();
  // Official modules only: a secret name is module-local, so a local or third-party module declaring the same name must not claim it.
  for (const m of modules) if (m.tier === "official") for (const s of clientSecrets(m)) owner.set(s, m.name);
  return list.flatMap((raw) => {
    const o = Entry.safeParse(raw);
    if (!o.success) return [];
    const clients = Object.entries(o.data.clients).flatMap(([secret, value]) => {
      const module = owner.get(secret);
      return module ? [{ module, secret, value }] : [];
    });
    return clients.length ? [{ id: o.data.id, name: o.data.name, domains: o.data.domains, clients }] : [];
  });
}
