import { readFileSync } from "node:fs";
import type { Manifest } from "@aidenhq/core-sdk";
import { z } from "zod";

// The connections map (each legacy event, summons or scope connection → the new core's source and account), derived from the
// new manifests: legacy's connection names are the new ones. The operator's `--connections` file overrides an entry.

/** Each legacy event connection's new source and account (legacy events carry no account): derived from the manifests, an entry of the operator's `--connections` file overriding it. */
export const Connections = z.record(z.string(), z.object({ source: z.string().min(1), account: z.string().min(1) }));
export type Connections = z.infer<typeof Connections>;

export function readConnections(path: string): Connections {
  return Connections.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** The account the cutover carries a connection's sign-in under, and a worker connection's built-in account. */
export const CARRIED_ACCOUNT = "default";
export const BUILTIN_ACCOUNT = "local";
/**
 * An adapter connection's account is the one the adapter reports once it links (`telegram:<user id>`), which no legacy file
 * holds: its legacy events and approved scopes are carried under this name, and the first sync after the link replaces it.
 */
export const ADAPTER_ACCOUNT = "legacy";

type Decl = { module: string; transport: { kind: string } };

/** Every connection the manifests declare, by name. */
export function declaredConnections(manifests: Map<string, Manifest>): Map<string, Decl> {
  const out = new Map<string, Decl>();
  for (const [module, m] of manifests) for (const [name, c] of Object.entries(m.connections ?? {})) out.set(name, { module, transport: c.transport });
  return out;
}

/**
 * The source and account for one legacy connection, or why there is none. The source is the one the connection feeds (the
 * summoning one when it feeds several, else the first by name; a connection that feeds none keeps its own name, which only
 * its events carry). The account is the one a sign-in is carried under, `local` for a worker connection, `legacy` for an
 * adapter one.
 */
function deriveOne(manifests: Map<string, Manifest>, connection: string): { source: string; account: string } | { why: string } {
  const decl = declaredConnections(manifests).get(connection);
  if (!decl) return { why: "no module of the new core declares this connection" };
  const kind = decl.transport.kind;
  const sources = [...manifests.values()].flatMap((m) => Object.entries(m.sources ?? {}).filter(([, s]) => s.connection === connection).map(([name, s]) => ({ name, summons: s.summon !== undefined })));
  sources.sort((a, b) => Number(b.summons) - Number(a.summons) || a.name.localeCompare(b.name));
  return { source: sources[0]?.name ?? connection, account: kind === "worker" ? BUILTIN_ACCOUNT : kind === "adapter" ? ADAPTER_ACCOUNT : CARRIED_ACCOUNT };
}

/** The map for every named legacy connection: the override's entry first, else the derived one; the rest are named with why. */
export function deriveConnections(manifests: Map<string, Manifest>, legacy: readonly string[], override: Connections = {}): { map: Connections; missing: { connection: string; why: string }[] } {
  const map: Connections = {};
  const missing: { connection: string; why: string }[] = [];
  for (const c of new Set([...legacy, ...Object.keys(override)])) {
    const given = override[c];
    if (given) {
      map[c] = given;
      continue;
    }
    const d = deriveOne(manifests, c);
    if ("why" in d) missing.push({ connection: c, why: d.why });
    else map[c] = d;
  }
  return { map, missing };
}
