import { z } from "zod";

// The request policy's shared types: who asks (Principal), what an agent offers them (EligibleOffer, Capability) and what one
// conversation with one principal about one offer may cause (RequestPolicy). Authority stays owner | external beside it.

export const Tier = z.enum(["team", "anyone"]);
export type Tier = z.infer<typeof Tier>;
export const Cell = z.enum(["off", "team", "anyone"]);
export type Cell = z.infer<typeof Cell>;
/** Where a write can be seen: inside the workspace, beyond it, or by a person it is sent to. */
export const Visibility = z.enum(["workspace", "external", "person"]);
export type Visibility = z.infer<typeof Visibility>;

const Subject = z.object({ issuer: z.string().min(1), id: z.string().min(1) });
/** Who is asking. `team` holds only while `verifiedAt` is fresh; `delegation` stays null until verified delegation exists. */
export const Principal = z.object({
  subject: Subject,
  represents: Subject.nullable(),
  org: z.string().nullable(),
  // From the verified identity source only; null until one is connected.
  email: z.string().nullable(),
  team: z.boolean(),
  verifiedAt: z.iso.datetime({ offset: true }).nullable(),
  delegation: z.object({ grant: z.string(), actor: Subject, scope: z.array(z.string()), expires: z.string(), revokedAt: z.string().nullable() }).nullable(),
});
export type Principal = z.infer<typeof Principal>;

const ReleaseMode = z.enum(["conversation", "requester_only"]);
/** One capability an offer uses, at the tier the policy grants it. */
export const Capability = z.object({ name: z.string().min(1), version: z.number().int().positive(), tier: Tier, release: ReleaseMode, consequential: z.boolean(), transitions: z.array(z.string()) });
export type Capability = z.infer<typeof Capability>;

const OfferShape = { name: z.string().min(1), version: z.number().int().positive() };
const Gate = z.enum(["none", "useful"]);
const Context = z.enum(["conversation", "asker"]);
// `to`: the offer's admission ceiling, the narrower of the module's `to` and the owner's.
export const EligibleOffer = z.object({ ...OfferShape, when: z.enum(["addressed", "owner_addressed"]), to: Tier, brief: z.string(), gate: Gate, context: Context, uses: z.array(Capability) });
export type EligibleOffer = z.infer<typeof EligibleOffer>;

export const POLICY_KINDS = ["service", "represent", "background"] as const;
export const RequestPolicy = z.object({
  id: z.uuid(),
  root: z.uuid(),
  parent: z.uuid().nullable(),
  depth: z.union([z.literal(0), z.literal(1)]),
  kind: z.enum(POLICY_KINDS),
  provenance: z.enum(["claim", "filing", "note", "derived"]),
  principal: Principal,
  agent: z.uuid(),
  offer: z.object(OfferShape).nullable(),
  uses: z.array(Capability),
  gate: Gate,
  context: Context,
  conversation: z.string().nullable(),
  budget: z.object({ sender: z.string(), conversation: z.string().nullable() }),
  revoked: z.boolean(),
});
export type RequestPolicy = z.infer<typeof RequestPolicy>;

/** A policy that answers an outsider (a bound run's): `service` or `represent`. */
export const isBound = (p: RequestPolicy | null): p is RequestPolicy => p !== null && p.kind !== "background";

/** One result released to a bound run. `id` is stable (policy, capability, resource, the call's effect key); `recipients` null: anyone at `tier`. */
export type Release = { id: string; capability: { name: string; version: number }; resource: string; tier: Tier; recipients: string[] | null };

/** What a gated run's `core.answer` says about its reply (`Verdict` is already `check`'s). */
export const AnswerVerdict = z.object({ kind: z.enum(["answer", "progress", "none"]), confidence: z.enum(["high", "medium", "low"]), evidence: z.array(z.string()), new: z.boolean(), text: z.string() });
export type AnswerVerdict = z.infer<typeof AnswerVerdict>;

/**
 * One call as the request step sees it, every field host-derived: `args` and `destination` the prepared request, `ask` the work
 * item's stored ask, `boundReply` the summoned task's own reply, `gated` a reply `core.answer` recorded after its gate passed,
 * `capabilityVersion` the `outside` version the call is made against (a write's: the one stored at intent).
 */
export type PolicyCall = {
  connection: string;
  tool: string;
  via?: string;
  account: string;
  args: unknown;
  destination: string | null;
  ask: string | null;
  boundReply: boolean;
  gated: boolean;
  capabilityVersion: number | null;
  scope: { ownTask: boolean; agentChild: boolean };
};

export const REQUEST_CODES = ["not_offered", "outside_bounds", "request_revoked", "request_limit", "background_silent", "policy_mismatch", "review_refused", "action_taken"] as const;
export type RequestCode = (typeof REQUEST_CODES)[number];

/** The policy (and the ask it answers) a row carries; both null for every row the owner's own work causes. */
export type Provenance = { policy: string | null; ask: string | null };
export const UNBOUND: Provenance = { policy: null, ask: null };

/** A tool's `outside` capability as its manifest declares it (`core.tools.outside`). */
export const ToolOutside = z.object({
  version: z.number().int().positive(),
  max: Tier,
  credential: z.enum(["owner", "service"]),
  release: ReleaseMode,
  consequential: z.boolean(),
  transitions: z.array(z.string()),
  args: z.record(z.string(), z.unknown()),
  releases: z.string(),
  result: z.record(z.string(), z.unknown()),
});
export type ToolOutside = z.infer<typeof ToolOutside>;

/** Whether the bound reply may reach its actual recipients (`deliverable`); only a bound reply's claim checks it. */
export type Delivery = { ok: true } | { ok: false; why: string };

/**
 * What the request step decides a call on, beside the run's own facts. Under a bound policy its principal is current (a lapsed
 * team member looked up again) and `audience` is the conversation's: the lowest tier among its members, and whether it is a
 * verified one-to-one with the principal.
 */
const RunAgent = z.uuid().brand<"AgentId">();
export type RequestFacts = {
  // The run's agent, so a bound policy is honoured only for its own agent (branded as kinds' AgentId).
  agent: z.infer<typeof RunAgent>;
  policy: RequestPolicy | null;
  call: PolicyCall;
  audience: { floor: Tier; oneToOne: boolean } | null;
  access: "read" | "write" | "destructive";
  visibility: Visibility | null;
  egress: boolean;
  outside: ToolOutside | null;
  callsReserved: number;
  delivery: Delivery;
};
/** One `core.ask_audiences` row: a conversation member as fetched when the request was admitted. */
export const AskAudience = z.object({ policy: z.uuid(), ask: z.uuid(), issuer: z.string().min(1), subject: z.string().min(1), isAgent: z.boolean(), whole: z.boolean(), fetchedAt: z.date() });
export type AskAudience = z.infer<typeof AskAudience>;

/** One `core.principal_facts` row: what the verified identity source last said about a person. */
export const PrincipalFacts = z.object({ issuer: z.string().min(1), subject: z.string().min(1), member: z.boolean(), guest: z.boolean(), org: z.string().nullable(), email: z.string().nullable(), verifiedAt: z.date() });
export type PrincipalFacts = z.infer<typeof PrincipalFacts>;

export type RequestRefusal = { code: RequestCode; why: string };
