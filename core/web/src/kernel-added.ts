// Connections the owner adds (an MCP server or a web API), on the kernel's `/api/connections/added*` routes, and who may use
// one: its grants are settings saves (`POST /api/settings`), each agent's tool list on its own revision. A key or client
// secret goes to the kernel in one request body and never comes back; no read returns one.
import { settingsApi, type Change } from "./kernel-settings";
import { kernel, path, type C, type In, type Of } from "./kernel";

export type AddedTried = Of<typeof C.AddedTried>;
export type AddedTool = Of<typeof C.AddedRefreshed>["tools"][number];
export type AddedTile = Of<typeof C.Connections>["added"][number];
export type AddedDef = AddedTile["def"];
export type ToolClass = AddedDef["tools"][number]["class"];

export const addedApi = {
  /** Tries a draft before anything is saved. `value` is the header's key, used for this try only. */
  try: (b: In<typeof C.AddedTry>) => kernel.post<AddedTried>("/api/connections/added/try", b),
  /** Adds (no `revision`) or replaces (the revision the page read) one; the secrets in it are stored by the kernel. */
  save: (b: In<typeof C.AddedSave>) => kernel.post<Of<typeof C.AddedSaved>>("/api/connections/added", b),
  remove: (name: string, revision: number) => kernel.post<Of<typeof C.Ok>>(path`/api/connections/added/${name}/remove`, { revision } satisfies In<typeof C.AddedRemove>),
  /** The vendor's tools now, each marked `known` when it is on as saved. */
  refresh: (name: string) => kernel.post<Of<typeof C.AddedRefreshed>>(path`/api/connections/added/${name}/refresh`),
};

// --- Who uses it ---------------------------------------------------------------------------------------------------

export type Use = "off" | "read" | "write";
/** What one agent holds of a connection: `read`, or `write` (reads and writes), and the destructive tools it may run by name. */
export type Grants = Record<string, { access: "read" | "write"; destructive?: string[] }>;
export type AgentChoice = { id: string; name: string; job?: string };
/** An agent's tools on one connection as the kernel lists them, and the revision a save of them is on. */
export type Access = { agent: AgentChoice; rev: number; tools: { name: string; class: ToolClass; granted: boolean }[] };

/** Every agent with its tools on `connection` (one read: the kernel lists a connection's tools held or not). */
export async function accessOf(connection: string): Promise<Access[]> {
  const r = await kernel.get<Of<typeof C.ConnectionAccess>>(path`/api/connections/added/${connection}/access`);
  return r.agents.map((a) => ({ agent: { id: a.id, name: a.name, ...(a.job ? { job: a.job } : {}) }, rev: a.rev, tools: a.tools }));
}

/** How the agents read as grants: no tool held is "doesn't use it"; a write tool held is "reads and writes". */
export function grantsOf(access: Access[]): Grants {
  const out: Grants = {};
  for (const a of access) {
    const held = a.tools.filter((t) => t.granted);
    if (!held.length) continue;
    const destructive = held.filter((t) => t.class === "destructive").map((t) => t.name);
    out[a.agent.id] = { access: held.some((t) => t.class === "write") ? "write" : "read", ...(destructive.length ? { destructive } : {}) };
  }
  return out;
}

/** The tools a choice means on this connection's tools; destructive ones only by name. */
const toolsFor = (tools: Access["tools"], g: Grants[string] | undefined): string[] =>
  !g ? [] : tools.filter((t) => t.class === "read" || (t.class === "write" && g.access === "write") || (t.class === "destructive" && (g.destructive ?? []).includes(t.name))).map((t) => t.name).sort();

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The settings changes for the agents the owner changed (`grants` differs from `was`, the choices as loaded), each on the
 * revision of `base`; every other agent keeps exactly the tools it holds, however a group choice would read them.
 */
function grantChanges(connection: string, now: Access[], grants: Grants, was: Grants, base: Map<string, number>): Change[] {
  return now.flatMap((a) => {
    const id = a.agent.id;
    if (same(grants[id], was[id])) return [];
    const have = a.tools.filter((t) => t.granted).map((t) => t.name).sort();
    // Only the by-name destructive tools changed (the dropdown didn't): the exact reads and writes the agent holds stay.
    const g = grants[id];
    const byName = g !== undefined && was[id] !== undefined && g.access === was[id]?.access;
    const want = byName ? [...a.tools.filter((t) => t.granted && t.class !== "destructive").map((t) => t.name), ...toolsFor(a.tools, g).filter((n) => a.tools.find((t) => t.name === n)?.class === "destructive")].sort() : toolsFor(a.tools, g);
    return same(want, have) ? [] : [{ subject: { kind: "grant" as const, agent: id, connection }, value: want, base: base.get(id) ?? a.rev }];
  });
}

/** A new connection's grants: every agent given one is a change, on the revision just read. */
export async function saveGrants(connection: string, grants: Grants): Promise<void> {
  const now = await accessOf(connection);
  const changes = grantChanges(connection, now, grants, {}, new Map());
  if (changes.length) await settingsApi.save(changes);
}

/**
 * Replaces an added connection and files who uses it. The kernel takes a tool's grants away when the replace switches it off or
 * serves it in another class, so no agent keeps access the owner never chose; then the agents the owner edited are saved on
 * the revisions the dialog showed (a change made elsewhere since is refused, not overwritten).
 */
export async function saveAdded(o: { name: string; seen: Access[]; was: Grants; grants: Grants; /** Tools this replace switches off or serves in another class. */ changed: string[]; replace: () => Promise<unknown> }): Promise<void> {
  await o.replace();
  const now = await accessOf(o.name);
  // An agent the replace itself took tools from has a newer revision: that one is ours, so it is the base, but only while the
  // agent lost nothing but those tools and gained nothing (any other grant change is someone else's and is refused).
  const base = new Map(
    o.seen.map((a) => {
      const was = new Set(a.tools.filter((t) => t.granted).map((t) => t.name));
      const fresh = now.find((n) => n.agent.id === a.agent.id);
      const left = new Set(fresh?.tools.filter((t) => t.granted).map((t) => t.name));
      const ours = fresh !== undefined && [...left].every((n) => was.has(n)) && [...was].every((n) => left.has(n) || o.changed.includes(n));
      return [a.agent.id, ours ? fresh.rev : a.rev] as const;
    }),
  );
  const changes = grantChanges(o.name, now, o.grants, o.was, base);
  if (changes.length) await settingsApi.save(changes);
}
