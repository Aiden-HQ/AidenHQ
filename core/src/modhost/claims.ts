import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import type { LoadedModule } from "./module.ts";

type Kind = "connection" | "agent" | "setting" | "label" | "app";
const KINDS: readonly Kind[] = ["connection", "agent", "setting", "label", "app"];

const RANK = { official: 0, local: 1, "third-party": 2 } as const;
/** The more trusted tier first (official, local, third-party), then name order. */
export const byTrust = (a: LoadedModule, b: LoadedModule): number => RANK[a.tier] - RANK[b.tier] || a.name.localeCompare(b.name);

function names(m: LoadedModule, kind: Kind): string[] {
  const man = m.manifest;
  if (kind === "connection") return Object.keys(man.connections ?? {});
  if (kind === "agent") return Object.keys(man.agents ?? {});
  if (kind === "setting") return Object.keys(man.settings ?? {});
  if (kind === "label") return (man.labels ?? []).map((l) => l.name);
  return (man.apps ?? []).map((a) => a.name);
}

const refusal = (kind: Kind, name: string, owner: string) => `${kind} ${name} belongs to module ${owner}${kind === "app" ? ": give the app another name" : ""}`;

/**
 * Why a revision may not claim one of its names, by the one rule for every kind: a recorded owner that still declares the
 * name keeps it; otherwise the most trusted module of this pass (`all`) declaring it takes it. `admitted`: the revisions
 * published so far, which own their settings. Each upsert keeps its own `where module = excluded.module` guard.
 */
export async function claimRefused(tx: Tx, ws: WorkspaceId, m: LoadedModule, o: { all: ReadonlyMap<string, LoadedModule>; admitted: ReadonlyMap<string, LoadedModule> }): Promise<string | undefined> {
  const of = (kind: Kind) => names(m, kind);
  const { rows } = await tx.query(
    `select 'connection' as kind, name, module from core.connections where workspace_id = $1 and name = any($2)
     union all select 'agent', key, module from core.agents where workspace_id = $1 and key = any($3)
     union all select 'label', name, module from core.module_labels where workspace_id = $1 and name = any($4)
     union all select 'app', name, module from core.apps where workspace_id = $1 and name = any($5)`,
    [ws, of("connection"), of("agent"), of("label"), of("app")],
  );
  const owners = new Map(rows.map((r) => [`${String(r.kind)} ${String(r.name)}`, r.module === null ? null : String(r.module)]));
  for (const x of o.admitted.values()) for (const k of names(x, "setting")) if (x.name !== m.name) owners.set(`setting ${k}`, x.name);
  const declares = (x: LoadedModule | undefined, kind: Kind, name: string) => x !== undefined && names(x, kind).includes(name);
  for (const kind of KINDS) {
    for (const name of of(kind)) {
      const owner = owners.get(`${kind} ${name}`);
      if (owner === null) return `agent ${name} belongs to the install, not a module`;
      if (owner === m.name) continue;
      if (owner !== undefined && declares(o.all.get(owner) ?? o.admitted.get(owner), kind, name)) return refusal(kind, name, owner);
      const rival = [...o.all.values()].filter((x) => x.name !== m.name && declares(x, kind, name)).sort(byTrust)[0];
      if (rival && byTrust(rival, m) < 0) return refusal(kind, name, rival.name);
    }
  }
  return undefined;
}
