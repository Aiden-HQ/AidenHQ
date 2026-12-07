// Connections the owner adds (an MCP server or a web API), on the kernel's `/api/connections/added*` routes, and who may use
// one: its grants are settings saves (`POST /api/settings`), each agent's tool list on its own revision. A key or client
// secret goes to the kernel in one request body and never comes back; no read returns one.
import { agentsApi } from "./kernel-agents";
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
/** What one agent holds of a connection, per agent: `read`, or `write` (reads and reviewed writes), and the destructive tools it may run by name. */
export type Grants = Record<string, { access: "read" | "write"; destructive?: string[] }>;
export type AgentChoice = { id: string; name: string; job?: string };
/** An agent's tools on one connection as the kernel lists them, and the revision a save of them is on. */
export type Access = { agent: AgentChoice; rev: number; tools: { name: string; class: ToolClass; granted: boolean }[] };

/** Every agent with its tools on `connection` (the kernel lists every connection an agent could be given, held or not). */
export async function accessOf(connection: string): Promise<Access[]> {
  const { roster } = await agentsApi.read();
  return Promise.all(
    roster.map(async (a) => {
      const g = (await agentsApi.page(a.key)).grants.find((x) => x.id === connection);
      return { agent: { id: a.id, name: a.name, ...(a.teammate?.job ? { job: a.teammate.job } : {}) }, rev: g?.rev ?? 0, tools: g?.tools ?? [] };
    }),
  );
}

/** How the agents read as grants: no tool held is "doesn't use it"; a write tool held is "reads and reviewed writes". */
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
export const toolsFor = (tools: Access["tools"], g: Grants[string] | undefined): string[] =>
  !g ? [] : tools.filter((t) => t.class === "read" || (t.class === "write" && g.access === "write") || (t.class === "destructive" && (g.destructive ?? []).includes(t.name))).map((t) => t.name).sort();

/** The settings changes that make the agents hold what `grants` says, each on the revision it read; none for an agent already there. */
function grantChanges(connection: string, access: Access[], grants: Grants): Change[] {
  return access.flatMap((a) => {
    const want = toolsFor(a.tools, grants[a.agent.id]);
    const have = a.tools.filter((t) => t.granted).map((t) => t.name).sort();
    return want.join("\n") === have.join("\n") ? [] : [{ subject: { kind: "grant" as const, agent: a.agent.id, connection }, value: want, base: a.rev }];
  });
}

/** Saves the grants in one revision; the connection must be saved first so its tools exist. Returns how many agents changed. */
export async function saveGrants(connection: string, grants: Grants): Promise<number> {
  const changes = grantChanges(connection, await accessOf(connection), grants);
  if (changes.length) await settingsApi.save(changes);
  return changes.length;
}
