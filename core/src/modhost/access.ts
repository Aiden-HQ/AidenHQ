import { z } from "zod";
import type { Store } from "../store/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { Refused as DeclRefused } from "./declarations.ts";
import type { LoadedModule } from "./module.ts";
import { publishBody, type GrantView, type PublishOpts } from "./registry.ts";

// What installing or updating a module hands out, found by running the install itself and rolling it back: the real
// publish pass seeds every agent's grants (peers' default grants, companions, saved choices, agents a fresh install has
// not made yet, team members), so what the owner is shown is what the install grants. [R:core.module-powers]

/** One agent's access around the candidate's publish: `before` and `after` as `<connection>.<tool>` with its access then and now,
 *  `proposed` what the declarations seed for it (a tool here and not in `after` is one the owner's saved choice keeps off),
 *  and `waits` the optional connections it is granted that are not connected yet. */
export type AgentAccess = { agent: string; name: string; before: { tool: string; access: string }[]; after: { tool: string; access: string }[]; proposed: string[]; waits: { connection: string; why: string }[] };
/** `consent`: each shown agent's `after` as `<connection>.<tool>:<access>`, sorted: what the install or update carries back and the publish holds to. */
export type Access = { agents: AgentAccess[]; consent: Record<string, string[]>; refused?: string };

class Rollback extends Error {
  readonly result: Access;
  constructor(result: Access) {
    super("the install preview is rolled back");
    this.result = result;
  }
}

const pgCode = (e: unknown): string => (typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "");
const bare = (c: string) => c.replace(/\?$/, "");
const sorted = (xs: Iterable<string>) => [...xs].sort();

/**
 * The candidate's effective access on this install: its publish pass run in one transaction and thrown away. The
 * transaction waits at most 2 s for a lock and lives at most 5 s, so it holds the declarations lock no longer than one
 * publish; it never takes the event head (`preview`). `busy` when the locks were not had in time.
 */
export async function effectiveAccess(store: Store, ws: WorkspaceId, m: LoadedModule, o: PublishOpts): Promise<Access | { busy: string }> {
  try {
    await store.tx(async (tx) => {
      await tx.query("set local lock_timeout = '2s'");
      await tx.query("set local transaction_timeout = '5s'");
      let r: Awaited<ReturnType<typeof publishBody>>;
      try {
        r = await publishBody(tx, ws, m, { ...o, preview: true });
      } catch (e) {
        if (!(e instanceof DeclRefused)) throw e;
        r = { refused: e.message };
      }
      if ("refused" in r) throw new Rollback({ agents: [], consent: {}, refused: r.refused });
      throw new Rollback(await accessOf(tx, ws, m, r.before, r.after));
    });
  } catch (e) {
    if (e instanceof Rollback) return e.result;
    if (pgCode(e) === "55P03" || pgCode(e) === "25P04") return { busy: "another change to the modules is running: try again in a moment" };
    throw e;
  }
  throw new Error("the install preview ended without its result");
}

async function accessOf(tx: Parameters<Parameters<Store["tx"]>[0]>[0], ws: WorkspaceId, m: LoadedModule, before: GrantView, after: GrantView): Promise<Access> {
  // Its own agents, and any agent its routines run as (a recipe's, or a routine's with `uses`, is held to the tools it lists, shown on its line): a routine uses that agent's grants, so they are shown and held too.
  const own = new Set([...Object.keys(m.manifest.agents ?? {}), ...(m.manifest.recipe ? [] : Object.values(m.manifest.routines ?? {}).filter((r) => !r.uses).map((r) => r.agent))]);
  const names = new Map((await tx.query("select key, name from core.agents where workspace_id = $1", [ws])).rows.map((r) => [String(r.key), String(r.name)]));
  const seeds = new Map<string, Set<string>>();
  for (const r of (await tx.query("select a.key, s.connection, s.tools from core.grant_seeds s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id where s.workspace_id = $1", [ws])).rows) {
    const key = String(r.key);
    seeds.set(key, new Set([...(seeds.get(key) ?? []), ...z.array(z.string()).catch([]).parse(r.tools).map((t) => `${String(r.connection)}.${t}`)]));
  }
  const connected = new Map((await tx.query("select name, status from core.connections where workspace_id = $1", [ws])).rows.map((r) => [String(r.name), String(r.status)]));
  const same = (a: ReadonlyMap<string, string> | undefined, b: ReadonlyMap<string, string> | undefined) => (a?.size ?? 0) === (b?.size ?? 0) && [...(a ?? [])].every(([t, x]) => b?.get(t) === x);
  const keys = sorted(new Set([...own, ...[...new Set([...before.keys(), ...after.keys()])].filter((k) => !same(before.get(k), after.get(k)))]));
  const agents = keys.map((key): AgentAccess => {
    const optional = Object.keys(m.manifest.agents?.[key]?.connections ?? {}).filter((c) => c.endsWith("?")).map(bare);
    return {
      agent: key,
      name: names.get(key) ?? m.manifest.agents?.[key]?.name ?? key,
      before: sorted(before.get(key)?.keys() ?? []).map((tool) => ({ tool, access: before.get(key)?.get(tool) ?? "read" })),
      after: sorted(after.get(key)?.keys() ?? []).map((tool) => ({ tool, access: after.get(key)?.get(tool) ?? "read" })),
      proposed: sorted(seeds.get(key) ?? []),
      waits: optional.filter((c) => connected.get(c) !== "connected").map((connection) => ({ connection, why: "not connected" })),
    };
  });
  return { agents, consent: Object.fromEntries(agents.map((a) => [a.agent, a.after.map((x) => `${x.tool}:${x.access}`)])) };
}
