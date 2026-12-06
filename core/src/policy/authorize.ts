import { z } from "zod";
import { AgentId, Authority, type AttemptRef, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { check, lowest, type Access, type Verdict } from "./decide.ts";
import { held, moduleOn, modulesOn } from "./held.ts";
import { scopeOf } from "./scope.ts";
import { spent, type Limits } from "./spend.ts";

type Refused = Extract<Verdict, { kind: "refused" }>;
// `rule` is the destructive tool's declared review ('ai', 'owner' or 'none'), part of the rules a write is claimed under.
export type Authorized = Exclude<Verdict, { kind: "refused" }> & { access: Access; signs: string | null; rule: string; authority: Authority };

const Tool = z.object({ access: z.enum(["read", "write", "destructive"]), signs: z.string().nullable(), needs_owner: z.boolean(), review: z.string(), sends: z.object({ refuse: z.string().optional() }).nullable(), drift: z.string().nullable() });
// The tool as `check` sees it; a tool with no row is unknown, so the strictest.
const toolInput = (tool: z.infer<typeof Tool> | undefined) => ({
  access: tool?.access ?? "destructive",
  needsOwner: tool?.needs_owner ?? true,
  ...(tool?.sends?.refuse !== undefined ? { refuses: tool.sends.refuse } : {}),
});

// A tool the vendor changed under its declaration is held off until the vendor or the module catches up.
const disabledTool = (why: string): Refused => ({ kind: "refused", code: "tool_refuses", why });
const stale: Refused = { kind: "refused", code: "stale_authority", why: "this attempt no longer holds the task" };
const off: Refused = { kind: "refused", code: "not_granted", why: "the owner disabled this connection" };
const moduleOff: Refused = { kind: "refused", code: "not_granted", why: "the module serving this connection is switched off" };
// The owner's off switch on a connection, or on the module that owns it, holds for every grant on it.
// The row is locked whatever its status, so a disable that races a claim waits for it or is seen.
// The connection's module and the caller's (an attempt's agent, or a module calling as its agent), share-locked in name
// order before any other row, so a module switch or publish and this call never take them in opposite orders.
async function lockModules(tx: Tx, ws: WorkspaceId, connection: string, caller: { attempt: string } | { module: string }) {
  const { rows } = await tx.query(
    `select (select module from core.connections where workspace_id = $1 and name = $2) as connection_module,
            (select g.module from core.attempts a join core.agents g on g.workspace_id = a.workspace_id and g.id = a.agent_id where a.workspace_id = $1 and a.id = $3) as agent_module`,
    [ws, connection, "attempt" in caller ? caller.attempt : null],
  );
  const M = z.string().nullable();
  await modulesOn(tx, ws, [M.parse(rows[0]?.connection_module ?? null), "module" in caller ? caller.module : M.parse(rows[0]?.agent_module ?? null)]);
}

// The module row is locked before the connection row, the order a module publish writes them in.
const disabled = async (tx: Tx, ws: WorkspaceId, connection: string): Promise<Refused | undefined> => {
  const owner = await tx.query("select module from core.connections where workspace_id = $1 and name = $2", [ws, connection]);
  const on = await moduleOn(tx, ws, owner.rows[0] ? z.string().parse(owner.rows[0].module) : null);
  const { rows } = await tx.query("select status from core.connections where workspace_id = $1 and name = $2 for share", [ws, connection]);
  if (rows[0]?.status === "disabled") return off;
  return on ? undefined : moduleOff;
};

// The only caller of `check`: everything it decides on is read fresh and share-locked in the caller's transaction, so a
// revocation either commits first and is seen, or waits until the caller's write is claimed.
export async function authorize(tx: Tx, ref: AttemptRef, call: { connection: string; tool: string }, limits: Limits): Promise<Authorized | Refused> {
  await lockModules(tx, ref.ws, call.connection, { attempt: ref.attempt });
  const r = await held(tx, ref);
  if (!r) return stale;
  const shut = await disabled(tx, ref.ws, call.connection);
  if (shut) return shut;
  const grant = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = $4 for share", [ref.ws, r.agent_id, call.connection, call.tool]);
  const toolRow = await tx.query("select access, signs, needs_owner, review, sends, drift from core.tools where workspace_id = $1 and connection = $2 and tool = $3 for share", [ref.ws, call.connection, call.tool]);
  const tool = toolRow.rows[0] ? Tool.parse(toolRow.rows[0]) : undefined;
  // A recipe's work is held to its scope: a tool it does not name counts as ungranted, whatever the agent holds.
  const scope = await scopeOf(tx, ref.ws, r.work_item);
  const inScope = scope === null || scope.includes(`${call.connection}.${call.tool}`);
  // A reply can only lower an attempt's authority, so the lower of the stored and the carried value is the one that holds.
  const authority = lowest([ref.authority, r.authority]);
  const v = check({
    attempt: { state: r.state, fence: ref.fence, storedFence: r.fence },
    task: { status: r.status, assignee: r.assignee_agent_id },
    agent: r.agent_id,
    enabled: r.enabled,
    // A tool with no row is unknown to the install, so nobody holds a grant for it.
    granted: Boolean(grant.rowCount) && tool !== undefined && inScope,
    tool: toolInput(tool),
    authority,
    spend: await spent(tx, ref.ws, limits),
  });
  if (v.kind === "refused") return v;
  if (tool?.drift) return disabledTool(tool.drift);
  return { ...v, access: tool?.access ?? "destructive", signs: tool?.signs ?? null, rule: tool?.review ?? "owner", authority };
}

// A module's own call outside any attempt (E8): its declared `calls.as` agent's grant, the tool's rules, the authority
// the caller carries, the agent enabled and spend, read the same way as `authorize` and decided by the same `check`.
// The agent must be the module's own (the kernel's binding, never the manifest's word), so no module borrows another's grants.
export async function authorizeAgent(tx: Tx, ws: WorkspaceId, by: { module: string; agent: string }, call: { connection: string; tool: string }, authority: Authority, limits: Limits): Promise<(Authorized & { agent: AgentId }) | Refused> {
  await lockModules(tx, ws, call.connection, { module: by.module });
  const { rows } = await tx.query("select id, enabled, module from core.agents where workspace_id = $1 and key = $2 for share", [ws, by.agent]);
  if (!rows[0]) return { kind: "refused", code: "not_granted", why: `no agent ${by.agent} to make this module's calls` };
  if (rows[0].module !== by.module) return { kind: "refused", code: "not_granted", why: `agent ${by.agent} is not module ${by.module}'s own agent` };
  const agent = AgentId.parse(rows[0].id);
  // A switched-off module makes no calls, whatever its worker still has in flight.
  if (!(await moduleOn(tx, ws, by.module))) return { kind: "refused", code: "not_granted", why: `module ${by.module} is switched off, so it makes no calls` };
  const shut = await disabled(tx, ws, call.connection);
  if (shut) return shut;
  const grant = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = $4 for share", [ws, agent, call.connection, call.tool]);
  const toolRow = await tx.query("select access, signs, needs_owner, review, sends, drift from core.tools where workspace_id = $1 and connection = $2 and tool = $3 for share", [ws, call.connection, call.tool]);
  const tool = toolRow.rows[0] ? Tool.parse(toolRow.rows[0]) : undefined;
  const v = check({
    agent,
    enabled: rows[0].enabled === true,
    granted: Boolean(grant.rowCount) && tool !== undefined,
    tool: toolInput(tool),
    authority,
    spend: await spent(tx, ws, limits),
  });
  if (v.kind === "refused") return v;
  if (tool?.drift) return disabledTool(tool.drift);
  return { ...v, access: tool?.access ?? "destructive", signs: tool?.signs ?? null, rule: tool?.review ?? "owner", authority, agent };
}
