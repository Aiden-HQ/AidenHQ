import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Manifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { census } from "./census.ts";
import { deriveConnections } from "./connections.ts";
import { checkRelease } from "./decide.ts";
import { eventScopes } from "./events.ts";
import { legacyOwner } from "./identity.ts";
import { withSqlite, type LegacySources } from "./legacy.ts";
import { LEGACY_RELEASE } from "./map.ts";

// `aidenhq import --check` (plan p8 Task 9, `checked`): the importer's own verdict on a legacy install, read only, before
// the cutover changes anything. Each problem names what stops the cutover.

/** Each legacy event connection's new source and account (legacy events carry no account): derived from the manifests, an entry of the operator's `--connections` file overriding it. */
export const Connections = z.record(z.string(), z.object({ source: z.string().min(1), account: z.string().min(1) }));
export type Connections = z.infer<typeof Connections>;

export function readConnections(path: string): Connections {
  return Connections.parse(JSON.parse(readFileSync(path, "utf8")));
}

const SHA = /^[0-9a-f]{40}$/;
/** The legacy release as the install records it: the product sha its last apply checked out (`data/applied-product`). */
export function legacyRelease(root: string): { sha: string } {
  const file = join(root, "data/applied-product");
  const sha = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  return { sha: SHA.test(sha) ? sha : "" };
}

const Name = z.object({ connection: z.string() });
/** Every connection a legacy event, summons, summons line or approved scope names: each needs its source and account. */
export async function eventConnections(root: string): Promise<string[]> {
  const found = await withSqlite(root, ["data/kernel/events.db", "data/kernel/kernel.db"], async (dbs) => [
    ...(dbs.get("data/kernel/events.db")?.rows(Name, "select distinct connection from events") ?? []),
    ...(dbs.get("data/kernel/kernel.db")?.rows(Name, "select distinct connection from summons union select distinct connection from summon_lines") ?? []),
  ]);
  return [...new Set([...found.map((r) => r.connection), ...eventScopes(root).map((s) => s.connection)])].sort();
}

/** The connections map an import stage uses: every legacy connection derived from the manifests, the override's entries first. */
export async function connectionsFor(root: string, manifests: Map<string, Manifest>, override: Connections = {}) {
  return deriveConnections(manifests, await eventConnections(root), override);
}

/**
 * The reasons the import would refuse this legacy install; none means `checked` may go on. `manifests` are the release's
 * own modules: each legacy store a module owns must be declared in its `legacy_import`, and each legacy connection must map.
 */
export async function checkLegacy(src: LegacySources, o: { owner?: string; connections?: Connections; manifests: Map<string, Manifest>; now: Date; release?: { name?: string; sha: string } }): Promise<string[]> {
  const problems: string[] = [];
  const release = checkRelease(legacyRelease(src.root), o.release ?? LEGACY_RELEASE);
  if (release) problems.push(`release: ${release.why}`);
  const found = await census(src, { declares: (m) => o.manifests.get(m)?.legacy_import?.files });
  problems.push(...found.unclassified.map((u) => (u.table.startsWith("legacy_import:") ? `census: ${u.store} is not declared by ${u.table}` : `census: ${u.store} ${u.table} is not in the import's map`)));
  const { missing } = await connectionsFor(src.root, o.manifests, o.connections);
  problems.push(...missing.map((m) => `connections: legacy connection ${m.connection}: ${m.why}`));
  const owner = await legacyOwner(src.root, o.owner, o.now);
  if ("kind" in owner) problems.push(`owner: ${owner.why}`);
  return problems;
}
