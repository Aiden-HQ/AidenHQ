import type { Outside } from "@aidenhq/core-sdk";
import { z } from "zod";
import { AgentId, Capability, isBound, isMap, Principal, RequestPolicy, ToolOutside, UNBOUND, Visibility, type Actor, type AttemptRef, type PolicyCall, type Provenance, type RequestCode, type WorkspaceId } from "../kinds/index.ts";
import { lockFiling, type Tx } from "../store/index.ts";
import { askKeyOf } from "./decide-background.ts";
import { requestRule } from "./decide.ts";
import { audienceFacts } from "./audience.ts";
import { reserveCall } from "./limits.ts";
import { currentPrincipal } from "./principal.ts";
import { readOnlyWhy, scopeOf } from "./scope.ts";

// The request policy's records: asks, policies and decisions, read fresh by every check. Nothing creates a policy until
// admission (L8) and the background filing (L1) do; every row today is unbound.

const PolicyRow = z.object({
  id: z.uuid(),
  root_id: z.uuid(),
  parent_id: z.uuid().nullable(),
  depth: z.number(),
  kind: z.string(),
  provenance: z.string(),
  principal: z.unknown(),
  agent_id: z.uuid(),
  offer: z.string().nullable(),
  offer_version: z.number().nullable(),
  uses: z.unknown(),
  gate: z.string(),
  context: z.string(),
  conversation: z.string().nullable(),
  budget_sender: z.string(),
  budget_conversation: z.string().nullable(),
  revoked: z.boolean(),
});
const toPolicy = (r: z.infer<typeof PolicyRow>): RequestPolicy =>
  RequestPolicy.parse({
    id: r.id,
    root: r.root_id,
    parent: r.parent_id,
    depth: r.depth,
    kind: r.kind,
    provenance: r.provenance,
    principal: r.principal,
    agent: r.agent_id,
    offer: r.offer === null ? null : { name: r.offer, version: r.offer_version },
    uses: r.uses,
    gate: r.gate,
    context: r.context,
    conversation: r.conversation,
    budget: { sender: r.budget_sender, conversation: r.budget_conversation },
    revoked: r.revoked,
  });
// A child is revoked with its root.
const SELECT = `select p.*, (p.revoked_at is not null or r.revoked_at is not null) as revoked
  from core.request_policies p join core.request_policies r on r.workspace_id = p.workspace_id and r.id = p.root_id`;

/** The policy a row names (an attempt's, a write's, a wake's), read fresh in the caller's transaction; null when unbound. */
export async function policyFor(tx: Tx, ref: { ws: WorkspaceId; policy: string | null }): Promise<RequestPolicy | null> {
  if (ref.policy === null) return null;
  // The root too: a child is revoked with it, so a revocation of either waits for the caller or is seen.
  const { rows } = await tx.query(`${SELECT} where p.workspace_id = $1 and p.id = $2 for share of p, r`, [ref.ws, ref.policy]);
  if (!rows[0]) throw new Error(`request policy ${ref.policy} is missing`);
  return toPolicy(PolicyRow.parse(rows[0]));
}

export type NewPolicy = Pick<RequestPolicy, "kind" | "provenance" | "principal" | "agent" | "offer" | "uses" | "gate" | "context" | "conversation" | "budget">;
/**
 * Records a root policy, or with `parent` a derived one (depth + 1, same root: the schema refuses a grandchild). A bound root
 * that already exists for its (conversation, agent, principal, offer) is returned, not duplicated.
 */
export async function recordPolicy(tx: Tx, ws: WorkspaceId, p: NewPolicy, parent?: RequestPolicy): Promise<RequestPolicy> {
  const { rows } = await tx.query(
    `with n as (select gen_random_uuid() as id)
     insert into core.request_policies (workspace_id, id, root_id, parent_id, depth, kind, provenance, principal, agent_id, offer, offer_version, uses, gate, context, conversation, budget_sender, budget_conversation)
     select $1, n.id, coalesce($2::uuid, n.id), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16 from n
     on conflict do nothing returning id`,
    [ws, parent?.root ?? null, parent?.id ?? null, parent ? parent.depth + 1 : 0, p.kind, p.provenance, JSON.stringify(Principal.parse(p.principal)), p.agent, p.offer?.name ?? null, p.offer?.version ?? null, JSON.stringify(z.array(Capability).parse(p.uses)), p.gate, p.context, p.conversation, p.budget.sender, p.budget.conversation],
  );
  const id = z.uuid().optional().parse(rows[0]?.id);
  if (id) return (await policyFor(tx, { ws, policy: id }))!;
  const same = await tx.query(
    `${SELECT} where p.workspace_id = $1 and p.depth = 0 and p.kind <> 'background' and p.revoked_at is null and p.conversation is not distinct from $2
       and p.agent_id = $3 and p.principal->'subject' = $4::jsonb and p.offer is not distinct from $5`,
    [ws, p.conversation, p.agent, JSON.stringify(p.principal.subject), p.offer?.name ?? null],
  );
  if (!same.rows[0]) throw new Error("request policy insert conflicted with no matching policy");
  return toPolicy(PolicyRow.parse(same.rows[0]));
}

/** Records one ask by its canonical key (`ns|object`): the first event of a key wins, a later one gets the same ask back. */
export async function recordAsk(
  tx: Tx,
  ws: WorkspaceId,
  a: { key: string; position: bigint; principal: Principal; conversation: string; message: string; at: Date; policy?: string },
): Promise<{ id: string; first: boolean }> {
  const ins = await tx.query(
    `insert into core.asks (workspace_id, key, first_position, policy_id, principal, conversation, message, at) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (workspace_id, key) do nothing returning id`,
    [ws, a.key, a.position.toString(), a.policy ?? null, JSON.stringify(Principal.parse(a.principal)), a.conversation, a.message, a.at],
  );
  if (ins.rows[0]) return { id: z.uuid().parse(ins.rows[0].id), first: true };
  const { rows } = await tx.query("select id from core.asks where workspace_id = $1 and key = $2", [ws, a.key]);
  return { id: z.uuid().parse(rows[0]?.id), first: false };
}

/**
 * Whether a conversation's thread holds an ask still waiting for its reply (open, or its reply in flight): a source asks it before
 * it drops a reply it would otherwise keep out of the log, because the usefulness gate re-reads the log for someone else's answer.
 * `resource` is the channel or chat and `thread` the thread's root id; the ask is the root itself (its message ends in that id) or
 * was made inside the thread.
 */
export async function openAskThread(db: Pick<Tx, "query">, ws: WorkspaceId, a: { connection: string; ns: string; resource: string; thread: string }): Promise<boolean> {
  const like = (x: string) => x.replace(/[\\%_]/g, "\\$&");
  const base = `${a.connection}|${a.ns}|${a.resource}|`;
  const { rowCount } = await db.query(
    `select 1 from core.asks
      where workspace_id = $1 and reply_state in ('open', 'reserved') and conversation like $2 || '%'
        and (conversation = $3 or conversation like $5 || '|%' or regexp_replace(message, '^.*:', '') = $4)
      limit 1`,
    [ws, like(base), base + a.thread, a.thread, like(base + a.thread)],
  );
  return (rowCount ?? 0) > 0;
}

export type Decision = { policy: string | null; ask: string | null; stage: "admit" | "call" | "deliver" | "gate" | "limit"; outcome: "allowed" | "refused"; code?: RequestCode | "not_granted"; detail?: string };
/** One admission, call, delivery, gate or limit decision: every refusal leaves one. */
export async function recordDecision(tx: Tx, ws: WorkspaceId, d: Decision): Promise<void> {
  await tx.query("insert into core.request_decisions (workspace_id, policy_id, ask_id, stage, outcome, code, detail) values ($1, $2, $3, $4, $5, $6, $7)", [ws, d.policy, d.ask, d.stage, d.outcome, d.code ?? null, d.detail?.slice(0, 2_000) ?? null]);
}

/**
 * Revokes the live bound policies the change touches, in the caller's transaction: an agent (disabled, or one offer's
 * `agent_offers` save), a connection (disabled) or one tool of it (a grant removed). Every check reads `revoked` fresh.
 */
export async function revokePolicies(tx: Tx, ws: WorkspaceId, where: { agent?: AgentId; offer?: string; kind?: string; connection?: string; tool?: string }): Promise<number> {
  if (where.agent === undefined && where.connection === undefined) throw new Error("revokePolicies needs an agent or a connection");
  const { rowCount } = await tx.query(
    `update core.request_policies p set revoked_at = now()
     where p.workspace_id = $1 and p.revoked_at is null and p.kind <> 'background'
       and ($2::uuid is null or p.agent_id = $2) and ($3::text is null or p.offer = $3) and ($6::text is null or p.kind = $6)
       and ($4::text is null or exists (select 1 from jsonb_array_elements(p.uses) u
             where split_part(u->>'name', '.', 1) = $4 and ($5::text is null or u->>'name' = $4 || '.' || $5)))`,
    [ws, where.agent ?? null, where.offer ?? null, where.connection ?? null, where.tool ?? null, where.kind ?? null],
  );
  return rowCount ?? 0;
}

// The provenance seams: what each row a conversation causes is stamped with.

// The asks the logged events at these positions name (by their canonical key, so a revision, a host-marked copy or another
// door's copy of a message names its ask), oldest first.
const Asked = z.object({ id: z.uuid(), conversation: z.string(), principal: Principal });
async function asksAt(tx: Tx, ws: WorkspaceId, positions: readonly string[]): Promise<z.infer<typeof Asked>[]> {
  if (!positions.length) return [];
  const { rows } = await tx.query("select body from events.log where workspace_id = $1 and position = any($2::bigint[]) order by position", [ws, positions]);
  const keys = [...new Set(rows.flatMap((r) => askKeyOf(isMap(r.body) ? MessageBody.parse(r.body) : {}) ?? []))];
  if (!keys.length) return [];
  const asks = await tx.query("select id, conversation, principal from core.asks where workspace_id = $1 and key = any($2::text[]) order by first_position", [ws, keys]);
  return asks.rows.map((r) => Asked.parse(r));
}
const MessageBody = z.looseObject({ id: z.string().optional(), ns: z.string().optional(), account: z.string().optional(), object: z.string().optional() });
// The background policy of one person's messages in one conversation: owner work their messages caused.
// `provenance`: a filing's (work for an agent) or a note's (triage and notes on existing tasks); absent, either, filings first.
const backgroundOf = async (tx: Tx, ws: WorkspaceId, a: z.infer<typeof Asked>, provenance?: "filing" | "note"): Promise<string | undefined> => {
  const { rows } = await tx.query(
    `select id from core.request_policies where workspace_id = $1 and kind = 'background' and depth = 0 and conversation = $2 and principal->'subject' = $3::jsonb
       and ($4::text is null or provenance = $4) order by provenance = 'filing' desc, created_at, id limit 1`,
    [ws, a.conversation, JSON.stringify(a.principal.subject), provenance ?? null],
  );
  return z.uuid().optional().parse(rows[0]?.id);
};

/** The policy and ask of the work an actor's row comes from (an agent's attempt: its own; anyone else: none). */
export async function policyOfActor(w: { tx: Tx; ws: WorkspaceId }, by: Actor): Promise<Provenance> {
  if (by.kind !== "agent") return UNBOUND;
  const { rows } = await w.tx.query("select policy_id, ask_id from core.attempts where workspace_id = $1 and id = $2", [w.ws, by.attempt]);
  return { policy: z.uuid().nullable().parse(rows[0]?.policy_id ?? null), ask: z.uuid().nullable().parse(rows[0]?.ask_id ?? null) };
}
/**
 * The policy a module's filing (a task or note made from source events) carries: from the events it is for (`of`), else the
 * delivered event's. A person's message other than the owner's (an ask) makes it `background`: one policy per person,
 * conversation and provenance, recorded for `agent` (the filing's assignee, else the module's agent) the first time. A `note`
 * (triage, a note on a task) is counted toward the outsider share but never refused by it; a filing is work it may stop. It
 * answers no ask.
 */
export async function policyOfFiling(w: { tx: Tx; ws: WorkspaceId }, src: { of: readonly string[] | undefined; event: string; agent: AgentId; note?: true }): Promise<Provenance> {
  const [a] = await asksAt(w.tx, w.ws, src.of?.length ? src.of : [src.event]);
  return a ? { policy: await background(w.tx, w.ws, a, src.note ? "note" : "filing", src.agent), ask: null } : UNBOUND;
}
/**
 * The policy a module's own call carries, from the source positions it names (`of`): the background policy of their asks (a
 * call made before anything was filed from them records the `note` one, so it never runs unbound).
 */
export async function policyOfPositions(tx: Tx, ws: WorkspaceId, of: readonly string[] | undefined): Promise<Provenance> {
  const [a] = await asksAt(tx, ws, of ?? []);
  if (!a) return UNBOUND;
  return { policy: (await backgroundOf(tx, ws, a)) ?? (await background(tx, ws, a, "note")), ask: null };
}
// One background policy per person, conversation and provenance, whichever filing comes first; recorded for `agent` (else the
// workspace's first agent: a background policy's agent is a label, it bounds nothing).
async function background(tx: Tx, ws: WorkspaceId, a: z.infer<typeof Asked>, provenance: "filing" | "note", agent?: AgentId): Promise<string> {
  await lockFiling(tx, `background:${ws}:${provenance}:${a.conversation}:${JSON.stringify(a.principal.subject)}`);
  const found = await backgroundOf(tx, ws, a, provenance);
  if (found) return found;
  const by = agent ?? AgentId.parse((await tx.query("select id from core.agents where workspace_id = $1 order by key limit 1", [ws])).rows[0]?.id);
  const p = await recordPolicy(tx, ws, { kind: "background", provenance, principal: a.principal, agent: by, offer: null, uses: [], gate: "none", context: "conversation", conversation: a.conversation, budget: { sender: `${a.principal.subject.issuer}:${a.principal.subject.id}`, conversation: a.conversation } });
  return p.id;
}

/**
 * What a new write is stamped with: its attempt's policy and ask, or for a module's own write the policy of the positions it
 * is for; and under a policy, the version of the tool's `outside` capability it is recorded against.
 */
export async function provenanceOfWrite(tx: Tx, ws: WorkspaceId, by: { attempt: string } | { of: readonly string[] | undefined }, call: { connection: string; tool: string }): Promise<Provenance & { capabilityVersion: number | null }> {
  const prov =
    "attempt" in by
      ? z.object({ policy_id: z.uuid().nullable(), ask_id: z.uuid().nullable() }).transform((r) => ({ policy: r.policy_id, ask: r.ask_id })).parse((await tx.query("select policy_id, ask_id from core.attempts where workspace_id = $1 and id = $2", [ws, by.attempt])).rows[0] ?? { policy_id: null, ask_id: null })
      : await policyOfPositions(tx, ws, by.of);
  if (prov.policy === null) return { ...prov, capabilityVersion: null };
  const { rows } = await tx.query("select (outside->>'version')::int as version from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, call.connection, call.tool]);
  return { ...prov, capabilityVersion: z.number().nullable().parse(rows[0]?.version ?? null) };
}

const ToolFacts = z.object({ visibility: Visibility.nullable(), egress: z.boolean(), outside: ToolOutside.nullable() });
/**
 * The request step for a call that does not pass through `check` (a kernel tool, a web tool, `ask`): the attempt's own policy
 * and ask, whether its task can only read, the tool's declarations, and the same rule `check` applies. Answers the policy for the result's release.
 */
export async function requestStep(
  tx: Tx,
  ref: AttemptRef,
  // `scope`: resolved only under a policy, so the owner's own runs pay nothing for it.
  call: { connection: string; tool: string; args: unknown; access: "read" | "write" | "destructive"; scope?: () => Promise<PolicyCall["scope"]>; effect: string },
): Promise<{ kind: "refused"; code: RequestCode | "not_granted"; why: string } | { kind: "allow"; policy: RequestPolicy | null }> {
  const at = z.object({ policy_id: z.uuid().nullable(), ask_id: z.uuid().nullable(), work_item: z.string(), read_only: z.boolean() }).optional().parse(
    (await tx.query("select a.policy_id, a.ask_id, a.work_item, t.read_only from core.attempts a join core.tasks t on t.workspace_id = a.workspace_id and t.id = a.task_id where a.workspace_id = $1 and a.id = $2", [ref.ws, ref.attempt])).rows[0],
  );
  const policy = await policyFor(tx, { ws: ref.ws, policy: at?.policy_id ?? null });
  if (policy === null && !at?.read_only) return { kind: "allow", policy };
  const row = await tx.query("select visibility, egress, outside from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ref.ws, call.connection, call.tool]);
  const facts = ToolFacts.parse(row.rows[0] ?? { visibility: null, egress: false, outside: null });
  const unread = at?.read_only ? readOnlyWhy(await scopeOf(tx, ref.ws, at.work_item), call, { access: call.access, egress: facts.egress }) : undefined;
  if (unread) return { kind: "refused", code: "not_granted", why: unread };
  if (policy === null) return { kind: "allow", policy };
  const bound = isBound(policy);
  const refused = requestRule({
    agent: ref.agent,
    policy: bound ? { ...policy, principal: await currentPrincipal(tx, ref.ws, policy) } : policy,
    call: { connection: call.connection, tool: call.tool, account: "default", args: call.args, destination: null, ask: at?.ask_id ?? null, boundReply: false, gated: false, capabilityVersion: facts.outside?.version ?? null, scope: call.scope ? await call.scope() : { ownTask: false, agentChild: false } },
    audience: bound ? await audienceFacts(tx, ref.ws, policy) : null,
    access: call.access,
    ...facts,
    callsReserved: bound ? await reserveCall(tx, ref.ws, policy, { effect: call.effect, attempt: ref.attempt }) : 0,
    delivery: { ok: true },
  });
  return refused ? { kind: "refused", ...refused } : { kind: "allow", policy };
}

/** The principal a stored write's `outside` carries when it is sent: its policy's, as of now (a lapsed member is `anyone`). */
export async function principalNow(tx: Tx, ws: WorkspaceId, policy: string): Promise<Principal> {
  const p = await policyFor(tx, { ws, policy });
  if (!p) throw new Error(`request policy ${policy} is missing`);
  return currentPrincipal(tx, ws, p);
}

/**
 * The `outside` facts of a capability call an attempt makes under a bound policy (the tool declares `outside`): who asks, the
 * offer, the capability and how its result may be released. Null for every other call.
 */
export async function outsideOf(tx: Tx, ref: AttemptRef, call: { connection: string; tool: string }): Promise<{ policy: RequestPolicy; outside: Outside } | null> {
  const at = z.object({ policy_id: z.uuid().nullable(), ask_id: z.uuid().nullable() }).optional().parse((await tx.query("select policy_id, ask_id from core.attempts where workspace_id = $1 and id = $2", [ref.ws, ref.attempt])).rows[0]);
  const policy = await policyFor(tx, { ws: ref.ws, policy: at?.policy_id ?? null });
  if (!isBound(policy)) return null;
  const row = await tx.query("select outside from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ref.ws, call.connection, call.tool]);
  const cap = ToolOutside.nullable().parse(row.rows[0]?.outside ?? null);
  if (!cap) return null;
  return { policy, outside: { principal: await currentPrincipal(tx, ref.ws, policy), offer: policy.offer, capability: { name: `${call.connection}.${call.tool}`, version: cap.version }, policy: policy.id, ask: at?.ask_id ?? null, release: cap.release } };
}
