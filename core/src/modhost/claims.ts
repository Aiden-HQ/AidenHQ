import type { WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { LoadedModule } from "./module.ts";

type Kind = "connection" | "agent" | "setting" | "label" | "app" | "webhook";
const KINDS: readonly Kind[] = ["connection", "agent", "setting", "label", "app", "webhook"];

const RANK = { official: 0, local: 1, "third-party": 2 } as const;
/** The more trusted tier first (official, local, third-party), then name order. */
export const byTrust = (a: LoadedModule, b: LoadedModule): number => RANK[a.tier] - RANK[b.tier] || a.name.localeCompare(b.name);

function names(m: LoadedModule, kind: Kind): string[] {
  const man = m.manifest;
  if (kind === "connection") return Object.keys(man.connections ?? {});
  if (kind === "agent") return Object.keys(man.agents ?? {});
  if (kind === "setting") return Object.keys(man.settings ?? {});
  if (kind === "label") return (man.labels ?? []).map((l) => l.name);
  if (kind === "webhook") return Object.entries(man.sources ?? {}).filter(([, s]) => s.webhook).map(([source, s]) => s.webhook?.path ?? `/hooks/${source}/:account`);
  return (man.apps ?? []).map((a) => a.name);
}
const declares = (x: LoadedModule | undefined, kind: Kind, name: string) => x !== undefined && names(x, kind).includes(name);

/** Who holds each name now, `kind name` → module (null: the install's own agent). */
export type Owners = ReadonlyMap<string, string | null>;
type Q = Pick<Tx, "query">;

/** The recorded owners of the names `mods` declare: rows for connections, agents, labels and apps; settings and webhook paths belong to the running revisions (a webhook route mounts at start, with no row). */
export async function ownersOf(q: Q, ws: WorkspaceId, mods: Iterable<LoadedModule>, running: ReadonlyMap<string, LoadedModule>): Promise<Owners> {
  const list = [...mods];
  const of = (kind: Kind) => [...new Set(list.flatMap((m) => names(m, kind)))];
  const { rows } = await q.query(
    `select 'connection' as kind, name, module from core.connections where workspace_id = $1 and name = any($2)
     union all select 'agent', key, module from core.agents where workspace_id = $1 and key = any($3)
     union all select 'label', name, module from core.module_labels where workspace_id = $1 and name = any($4)
     union all select 'app', name, module from core.apps where workspace_id = $1 and name = any($5)`,
    [ws, of("connection"), of("agent"), of("label"), of("app")],
  );
  const owners = new Map(rows.map((r) => [`${String(r.kind)} ${String(r.name)}`, r.module === null ? null : String(r.module)]));
  for (const x of running.values()) for (const kind of ["setting", "webhook"] as const) for (const k of names(x, kind)) owners.set(`${kind} ${k}`, x.name);
  return owners;
}

const refusal = (kind: Kind, name: string, owner: string) => `${kind} ${name} belongs to module ${owner}${kind === "app" ? ": give the app another name" : kind === "webhook" ? ": give the webhook another path" : ""}`;

/**
 * Why `m` may not claim one of its names, by the one rule for every kind: a recorded owner that still declares the name
 * keeps it (its running revision decides while it runs: `running`, else its revision in this pass); otherwise the most
 * trusted of this pass's candidates (`rivals`) takes it. Each upsert keeps its own `where module = excluded.module` guard.
 */
export function contested(m: LoadedModule, owners: Owners, o: { running: ReadonlyMap<string, LoadedModule>; pass: ReadonlyMap<string, LoadedModule>; rivals: Iterable<LoadedModule> }): string | undefined {
  const rivals = [...o.rivals];
  for (const kind of KINDS) {
    for (const name of names(m, kind)) {
      const owner = owners.get(`${kind} ${name}`);
      if (owner === null) return `agent ${name} belongs to the install, not a module`;
      if (owner === m.name) continue;
      if (owner !== undefined && declares(o.running.get(owner) ?? o.pass.get(owner), kind, name)) return refusal(kind, name, owner);
      const rival = rivals.filter((x) => x.name !== m.name && declares(x, kind, name)).sort(byTrust)[0];
      if (rival && byTrust(rival, m) < 0) return refusal(kind, name, rival.name);
    }
  }
  return undefined;
}

/**
 * A pass's candidates split by the claim rule, most trusted first. A first pass keeps every loser in contention for its
 * other names (it is tried once more after the pass, when a holder may have let go). The `final` pass frees a loser's
 * names, and first drops every candidate that loses to a name held outside the pass, so a candidate that only lost to it
 * is decided without it.
 */
export async function claimPass(store: Store, ws: WorkspaceId, pass: ReadonlyMap<string, LoadedModule>, running: ReadonlyMap<string, LoadedModule>, final: boolean): Promise<{ kept: Map<string, LoadedModule>; lost: { m: LoadedModule; why: string }[] }> {
  const owners = await ownersOf(store.pool, ws, pass.values(), running);
  const kept = new Map(pass);
  const lost: { m: LoadedModule; why: string }[] = [];
  if (final) {
    for (const m of [...kept.values()]) {
      const why = contested(m, owners, { running, pass: new Map(), rivals: [] });
      if (why === undefined) continue;
      kept.delete(m.name);
      lost.push({ m, why });
    }
  }
  const candidates = new Map(kept);
  for (const m of [...candidates.values()].sort(byTrust)) {
    const why = contested(m, owners, { running, pass: candidates, rivals: (final ? kept : candidates).values() });
    if (why === undefined) continue;
    kept.delete(m.name);
    lost.push({ m, why });
  }
  return { kept, lost };
}
