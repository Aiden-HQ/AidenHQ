import { z } from "zod";
import { AgentId, Authority, isBound, ToolOutside, Visibility, type AttemptRef, type PolicyCall, type RequestPolicy, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { check, lowest, type Access, type Verdict } from "./decide.ts";
import { audienceFacts, deliverable } from "./audience.ts";
import { currentPrincipal } from "./principal.ts";
import { held } from "./held.ts";
import { reserveCall } from "./limits.ts";
import { policyFor, policyOfPositions } from "./request.ts";
import { readOnlyWhy, scopeOf } from "./scope.ts";
import { spent, type Limits } from "./spend.ts";

type Refused = Extract<Verdict, { kind: "refused" }>;
// `rule` is the destructive tool's declared review ('ai', 'owner' or 'none'), part of the rules a write is claimed under.
// `via`: the routed tool whose grant authorized this leg (`ToolCall.via`).
// `boundReply`: the call is the summoned task's own reply (computed only for a run answering an ask or under a bound policy).
export type Authorized = Exclude<Verdict, { kind: "refused" }> & { access: Access; signs: string | null; rule: string; authority: Authority; via?: string; boundReply?: true };

const Route = z.object({ first: z.string(), then: z.string() });
const Tool = z.object({ access: z.enum(["read", "write", "destructive"]), signs: z.string().nullable(), needs_owner: z.boolean(), review: z.string(), sends: z.object({ refuse: z.string().optional(), route: Route.optional() }).nullable(), drift: z.string().nullable(), visibility: Visibility.nullable(), egress: z.boolean(), outside: ToolOutside.nullable(), grants: z.enum(["any", "owner", "none"]) });
// The tool as `check` sees it; a tool with no row is unknown, so the strictest.
const toolInput = (tool: z.infer<typeof Tool> | undefined) => ({
  access: tool?.access ?? "destructive",
  needsOwner: tool?.needs_owner ?? true,
  ownerGranted: tool?.grants === "owner",
  ...(tool?.sends?.refuse !== undefined ? { refuses: tool.sends.refuse } : {}),
});

// A tool the vendor changed under its declaration is held off until the vendor or the module catches up.
const disabledTool = (why: string): Refused => ({ kind: "refused", code: "tool_refuses", why });
const stale: Refused = { kind: "refused", code: "stale_authority", why: "this attempt no longer holds the task" };
const off: Refused = { kind: "refused", code: "not_granted", why: "the owner disabled this connection" };
/**
 * What `check` decides a tool call on besides the run, read fresh and share-locked: the owner's off switch on the connection (it holds
 * for every grant on it; the row is locked whatever its status, so a disable that races a claim waits for it or is seen), the agent's
 * grant and the tool's row. A tool that only the owner grants (`tools.owner_granted`) counts a grant the owner saved directly, never
 * another; the owner's own page action (`tools.owner_only`) counts none. A `read_only` agent's grant counts for a declared read alone,
 * whoever gave it (AidenHQ's own `core` tools stay).
 */
async function toolFacts(tx: Tx, ws: WorkspaceId, agent: AgentId, call: { connection: string; tool: string }): Promise<Refused | { grant: boolean; tool: z.infer<typeof Tool> | undefined }> {
  if ((await tx.query("select status from core.connections where workspace_id = $1 and name = $2 for share", [ws, call.connection])).rows[0]?.status === "disabled") return off;
  const grant = await tx.query("select g.by_owner, a.read_only from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id where g.workspace_id = $1 and g.agent_id = $2 and g.connection = $3 and g.tool = $4 for share of g", [ws, agent, call.connection, call.tool]);
  const row = await tx.query("select access, signs, needs_owner, review, sends, drift, visibility, egress, outside, grants from core.tools where workspace_id = $1 and connection = $2 and tool = $3 for share", [ws, call.connection, call.tool]);
  const tool = row.rows[0] ? Tool.parse(row.rows[0]) : undefined;
  const counts = tool === undefined || tool.grants === "any" ? Boolean(grant.rowCount) : tool.grants === "owner" && grant.rows[0]?.by_owner === true;
  const reads = grant.rows[0]?.read_only !== true || call.connection === "core" || tool?.access === "read";
  return { grant: counts && reads, tool };
}

// The only caller of `check`: everything it decides on is read fresh and share-locked in the caller's transaction, so a
// revocation either commits first and is seen, or waits until the caller's write is claimed.
// `bound`: a grant the kernel derives from the task itself, for a signed tool only (a summoned task's reply into its own
// conversation, which every summonable agent makes with no grant of its own). It sees the call's args, so it covers only
// that conversation and message.
// `write`: the stored write a claim rechecks (its policy, ask and effect key, never the run's word); `destination` the prepared
// request's target where the caller has one; `gated` a reply `core.answer` recorded after its gate. `nested`: a module's code makes
// the call inside the run's own call of another tool.
type BoundCall = { connection: string; tool: string; args?: unknown; via?: string; account?: string; destination?: string | null; gated?: boolean; nested?: true; effect?: string; write?: { policy: string | null; ask: string | null; capabilityVersion: number | null } };
export type Bound = (tx: Tx, ref: AttemptRef, call: BoundCall) => Promise<boolean>;
export async function authorize(tx: Tx, ref: AttemptRef, call: BoundCall, limits: Limits, bound?: Bound): Promise<Authorized | Refused> {
  const r = await held(tx, ref);
  if (!r) return stale;
  const facts = await toolFacts(tx, ref.ws, r.agent_id, call);
  if ("kind" in facts) return facts;
  const { tool } = facts;
  // A leg of a routed send is granted by the routed tool alone (its grant, its scope, its connection's switch): the agent holds
  // no grant of the leg, and a call that names a tool its route does not name is refused.
  const routed = call.via === undefined ? undefined : await routeFacts(tx, ref.ws, r.agent_id, call.via, call);
  if (routed && "kind" in routed) return routed;
  if (!routed) {
    const only = await secondLegOnly(tx, ref.ws, call);
    if (only) return only;
  }
  // A recipe's work is held to its scope: a tool it does not name counts as ungranted, whatever the agent holds.
  const scope = await scopeOf(tx, ref.ws, r.work_item);
  const inScope = scope === null || scope.includes(call.via ?? `${call.connection}.${call.tool}`);
  // A reply can only lower an attempt's authority, so the lower of the stored and the carried value is the one that holds.
  const authority = lowest([ref.authority, r.authority]);
  const policy = await policyFor(tx, { ws: ref.ws, policy: call.write ? call.write.policy : r.policy_id });
  const ask = call.write ? call.write.ask : r.ask_id;
  // An owner-granted (or owner-only) tool is held by its own grant alone: no route and no summons' reply stands in for it.
  const ownGrant = facts.grant || (tool?.grants === "any" && Boolean(tool.signs) && bound !== undefined && (await bound(tx, ref, call)));
  const boundReply = (isBound(policy) || ask !== null) && Boolean(tool?.signs) && bound !== undefined && (await bound(tx, ref, call));
  const pc = policyCall(call, { ask, boundReply, capabilityVersion: call.write ? call.write.capabilityVersion : (tool?.outside?.version ?? null), scope: { ownTask: false, agentChild: false } });
  const v = check({
    attempt: { state: r.state, fence: ref.fence, storedFence: r.fence },
    task: { status: r.status, assignee: r.assignee_agent_id },
    agent: r.agent_id,
    enabled: r.enabled,
    // A tool with no row is unknown to the install, so nobody holds a grant for it.
    granted: (routed && tool?.grants === "any" ? routed.grant : ownGrant) && tool !== undefined && inScope,
    tool: toolInput(tool),
    authority,
    nested: call.nested === true,
    spend: await spent(tx, limits),
    ...(await requestFacts(tx, ref.ws, policy, pc, tool, call.effect, ref.attempt)),
  });
  if (v.kind === "refused") return v;
  const unread = r.read_only ? readOnlyWhy(scope, call, tool) : undefined;
  if (unread) return { kind: "refused", code: "not_granted", why: unread };
  if (tool?.drift) return disabledTool(tool.drift);
  return { ...v, access: tool?.access ?? "destructive", signs: tool?.signs ?? null, rule: tool?.review ?? "owner", authority, ...(call.via !== undefined ? { via: call.via } : {}), ...(boundReply ? { boundReply: true as const } : {}) };
}

// A route's second leg (another identity, such as the owner's own account) goes only where its first could not: never on a grant of its own.
async function secondLegOnly(tx: Tx, ws: WorkspaceId, call: { connection: string; tool: string }): Promise<Refused | undefined> {
  const { rowCount } = await tx.query("select 1 from core.tools where workspace_id = $1 and sends->'route'->>'then' = $2 limit 1", [ws, `${call.connection}.${call.tool}`]);
  return rowCount ? { kind: "refused", code: "not_granted", why: `${call.connection}.${call.tool} is sent only as a routed send's second leg` } : undefined;
}

/** The routed tool `via` (`<connection>.<tool>`) as it authorizes one of its legs: its connection's switch, the agent's grant of it, and a route naming this leg. */
async function routeFacts(tx: Tx, ws: WorkspaceId, agent: AgentId, via: string, leg: { connection: string; tool: string }): Promise<Refused | { grant: boolean }> {
  const dot = via.indexOf(".");
  const facts = await toolFacts(tx, ws, agent, { connection: via.slice(0, dot), tool: via.slice(dot + 1) });
  if ("kind" in facts) return facts;
  const route = facts.tool?.sends?.route;
  if (dot <= 0 || !route || (route.first !== `${leg.connection}.${leg.tool}` && route.then !== `${leg.connection}.${leg.tool}`)) return { kind: "refused", code: "not_granted", why: `${leg.connection}.${leg.tool} is not a leg of ${via}` };
  if (facts.tool?.drift) return disabledTool(facts.tool.drift);
  return { grant: facts.grant };
}

// A module's own call outside any attempt (E8): its declared `calls.as` agent's grant, the tool's rules, the authority
// the caller carries, the agent enabled and spend, read the same way as `authorize` and decided by the same `check`.
// The agent must be the module's own (the kernel's binding, never the manifest's word), so no module borrows another's grants.
// `of`: the source positions the call is for; their policy (an outsider's message's) is applied like an attempt's.
export async function authorizeAgent(tx: Tx, ws: WorkspaceId, by: { module: string; agent: string; of?: string[] }, call: { connection: string; tool: string; args?: unknown; account?: string; destination?: string | null; effect?: string }, authority: Authority, limits: Limits): Promise<(Authorized & { agent: AgentId }) | Refused> {
  const { rows } = await tx.query("select id, enabled, module from core.agents where workspace_id = $1 and key = $2 for share", [ws, by.agent]);
  if (!rows[0]) return { kind: "refused", code: "not_granted", why: `no agent ${by.agent} to make this module's calls` };
  if (rows[0].module !== by.module) return { kind: "refused", code: "not_granted", why: `agent ${by.agent} is not module ${by.module}'s own agent` };
  const agent = AgentId.parse(rows[0].id);
  const only = await secondLegOnly(tx, ws, call);
  if (only) return only;
  const facts = await toolFacts(tx, ws, agent, call);
  if ("kind" in facts) return facts;
  const { tool } = facts;
  const prov = await policyOfPositions(tx, ws, by.of);
  const policy = await policyFor(tx, { ws, policy: prov.policy });
  // Only a bound policy's own run answers its outsider, where its prepared arguments are checked: never a module's own call.
  if (isBound(policy)) return { kind: "refused", code: "not_offered", why: "a module's own call never answers someone other than the owner" };
  const v = check({
    agent,
    enabled: rows[0].enabled === true,
    granted: facts.grant && tool !== undefined,
    tool: toolInput(tool),
    authority,
    spend: await spent(tx, limits),
    ...(await requestFacts(tx, ws, policy, policyCall(call, { ask: prov.ask, boundReply: false, capabilityVersion: tool?.outside?.version ?? null, scope: { ownTask: false, agentChild: false } }), tool, call.effect, null)),
  });
  if (v.kind === "refused") return v;
  if (tool?.drift) return disabledTool(tool.drift);
  return { ...v, access: tool?.access ?? "destructive", signs: tool?.signs ?? null, rule: tool?.review ?? "owner", authority, agent };
}

const policyCall = (call: BoundCall, o: Pick<PolicyCall, "ask" | "boundReply" | "capabilityVersion" | "scope">): PolicyCall => ({
  connection: call.connection,
  tool: call.tool,
  ...(call.via !== undefined ? { via: call.via } : {}),
  account: call.account ?? "default",
  args: call.args ?? null,
  destination: call.destination ?? null,
  gated: call.gated === true,
  ...o,
});
// The request step's facts beside the run's: the tool's declarations, the policy's reserved calls and, for a bound reply,
// whether its actual recipients may see what the run was given.
async function requestFacts(tx: Tx, ws: WorkspaceId, policy: RequestPolicy | null, call: PolicyCall, tool: z.infer<typeof Tool> | undefined, effect: string | undefined, attempt: string | null) {
  const bound = isBound(policy);
  return {
    // A team principal whose verification lapsed is looked up again before the call is decided.
    policy: bound ? { ...policy, principal: await currentPrincipal(tx, ws, policy) } : policy,
    call,
    audience: bound ? await audienceFacts(tx, ws, policy) : null,
    visibility: tool?.visibility ?? null,
    egress: tool?.egress ?? false,
    outside: tool?.outside ?? null,
    callsReserved: bound && effect !== undefined ? await reserveCall(tx, ws, policy, { effect, attempt }) : 0,
    delivery: bound && call.boundReply ? await deliverable(tx, ws, policy, call) : { ok: true as const },
  };
}
