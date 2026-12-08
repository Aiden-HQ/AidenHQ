import { AgentId, UserId, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";

export type Holder = { agent: AgentId } | { user: UserId };
export type Resolved<T> = { found: T } | { code: string; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const norm = (s: string) => s.trim().toLowerCase();
const listing = (rows: { key: string; name: string }[]) => {
  const shown = rows.slice(0, 60).map((a) => (a.key === a.name ? a.key : `${a.key} (${a.name})`)).join(", ");
  return rows.length ? `${shown}${rows.length > 60 ? ", … (the rest: core__team)" : ""}` : "no enabled agents";
};

/**
 * The one way a tool names who holds a task. Accepted, ignoring case and surrounding space: an agent's key, its display name, its
 * id, `me` or `self` (the calling agent), and `owner` or `user` (the install's owner). An exact key wins over a name, so a name
 * never takes the work from the agent whose key it is; a name that fits several agents is refused with those agents listed, as is
 * one that fits none. [legacy `pickAgent`, tasks-mcp]
 */
export async function resolveHolder(store: Store, ws: WorkspaceId, ref: string, self: AgentId, { owner = true }: { owner?: boolean } = {}): Promise<Resolved<Holder>> {
  const want = norm(ref);
  const agents = (await store.tx((tx) => tx.query("select id, key, name from core.agents where workspace_id = $1 and enabled order by key", [ws]))).rows.map((r) => ({ id: AgentId.parse(r.id), key: String(r.key), name: String(r.name) }));
  const hold = (id: AgentId): Resolved<Holder> => ({ found: { agent: id } });
  const keyed = agents.find((a) => norm(a.key) === want);
  if (keyed) return hold(keyed.id);
  if (want === "me" || want === "self") return hold(self);
  if (owner && (want === "owner" || want === "user")) {
    const { rows } = await store.tx((tx) => tx.query("select id from core.users where workspace_id = $1 and role = 'owner' and disabled_at is null order by id limit 1", [ws]));
    return rows[0] ? { found: { user: UserId.parse(rows[0].id) } } : { code: "no_owner", error: "this install has no owner to assign to" };
  }
  const byId = UUID.test(want) ? agents.find((a) => a.id.toLowerCase() === want) : undefined;
  if (byId) return hold(byId.id);
  const named = agents.filter((a) => norm(a.name) === want);
  if (named.length === 1) return hold(named[0]!.id);
  if (named.length > 1) return { code: "ambiguous_agent", error: `"${ref.trim().slice(0, 60)}" fits several agents: use one of their keys: ${listing(named)}` };
  return { code: "unknown_agent", error: `"${ref.trim().slice(0, 60)}" is not an agent here: use one of these keys: ${listing(agents)}` };
}
