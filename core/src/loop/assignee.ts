import { AgentId, UserId, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";

type Holder = { agent: AgentId } | { user: UserId };
type Resolved<T> = { found: T } | { code: string; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const norm = (s: string) => s.trim().toLowerCase();
// The candidates as one bounded line: a long key or name, or a long list, is cut and points at core__team for the rest.
const LISTING = 1500;
const listing = (rows: { key: string; name: string }[]) => {
  let shown = "";
  let n = 0;
  for (const a of rows) {
    const item = (a.key === a.name ? a.key : `${a.key} (${a.name})`).slice(0, 80);
    if (shown.length + item.length > LISTING) break;
    shown += `${n++ ? ", " : ""}${item}`;
  }
  return rows.length ? `${shown}${n < rows.length ? ", … (the rest: core__team)" : ""}` : "no enabled agents";
};

/**
 * The one way a tool names who holds a task. A string is read ignoring case and surrounding space: `owner` or `user` (the
 * install's owner), `me` or `self` (the calling agent), else an agent's key, its id or its display name. An exact key wins over a
 * name, so a name never takes the work from the agent whose key it is, and a disabled agent's key is refused as such; a name that
 * fits several agents is refused with those agents listed, as is one that fits none. `{ agent }` names an agent only (an agent
 * keyed `owner` stays reachable). [legacy `pickAgent`, tasks-mcp]
 */
export async function resolveHolder(store: Store, ws: WorkspaceId, ref: string | { agent: string }, self: AgentId, { owner = true }: { owner?: boolean } = {}): Promise<Resolved<Holder>> {
  const agentOnly = typeof ref !== "string";
  const text = typeof ref === "string" ? ref : ref.agent;
  const want = norm(text);
  if (!agentOnly && owner && (want === "owner" || want === "user")) return ownerHolder(store, ws);
  const all = (await store.tx((tx) => tx.query("select id, key, name, enabled, internal from core.agents where workspace_id = $1 order by key", [ws]))).rows.map((r) => ({ id: AgentId.parse(r.id), key: String(r.key), name: String(r.name), enabled: r.enabled === true, internal: r.internal === true }));
  const agents = all.filter((a) => a.enabled && !a.internal);
  const hold = (id: AgentId): Resolved<Holder> => ({ found: { agent: id } });
  const keyed = all.find((a) => norm(a.key) === want);
  if (keyed && !keyed.enabled) return { code: "agent_disabled", error: `agent ${keyed.key.slice(0, 80)} is disabled: use one of these keys: ${listing(agents)}` };
  if (keyed?.internal) return { code: "agent_internal", error: `agent ${keyed.key.slice(0, 80)} is a module identity and takes no task: use one of these keys: ${listing(agents)}` };
  if (keyed) return hold(keyed.id);
  if (!agentOnly && (want === "me" || want === "self")) return hold(self);
  const byId = UUID.test(want) ? agents.find((a) => a.id.toLowerCase() === want) : undefined;
  if (byId) return hold(byId.id);
  const named = agents.filter((a) => norm(a.name) === want);
  if (named.length === 1) return hold(named[0]!.id);
  if (named.length > 1) return { code: "ambiguous_agent", error: `"${text.trim().slice(0, 60)}" fits several agents: use one of their keys: ${listing(named)}` };
  return { code: "unknown_agent", error: `"${text.trim().slice(0, 60)}" is not an agent here: use one of these keys: ${listing(agents)}` };
}

/** The install's owner, as the holder of a task for the owner's board. */
export async function ownerHolder(store: Store, ws: WorkspaceId): Promise<Resolved<Holder>> {
  const { rows } = await store.tx((tx) => tx.query("select id from core.users where workspace_id = $1 and role = 'owner' and disabled_at is null order by id limit 1", [ws]));
  return rows[0] ? { found: { user: UserId.parse(rows[0].id) } } : { code: "no_owner", error: "this install has no owner to assign to" };
}
