import { z } from "zod";
import type { EligibleOffer, Principal, RequestCode, RequestPolicy, Tier } from "../kinds/index.ts";

/** What admission decides on: the claim, who asks, the conversation's audience, the limits and the eligible offers. */
export type AdmitFacts = {
  claim: { kind: "summon" | "represent"; policy: RequestPolicy | null };
  principal: Principal;
  audienceFloor: "team" | "anyone";
  limits: { ok: true } | { ok: false; why: string };
  offers: EligibleOffer[];
  named: string | null;
};
/**
 * `legacy`: today's unbound filing (the owner's own summons and its lines); `close`: the claim ends quietly; `admit`: under
 * this offer (`route`: a tool-less routing step picks among several); `deny`: terminal, with its code.
 */
export type AdmitDecision = { kind: "legacy" } | { kind: "close" } | { kind: "admit"; offer: EligibleOffer } | { kind: "route"; offers: EligibleOffer[] } | { kind: "deny"; code: RequestCode; why: string };

/**
 * Admission's pure core. A represent claim (the owner was addressed) answers only through the representative's
 * `owner_addressed` offer and otherwise ends quietly; a summons (an agent was addressed) picks among its `addressed` offers:
 * the one the message names, else the claim's own, else the only one, else a routing step. Nothing eligible, or over a
 * limit: a summons is denied, a represent claim closes.
 */
export function admitRequest(f: AdmitFacts): AdmitDecision {
  const represent = f.claim.kind === "represent";
  const quiet = (code: RequestCode, why: string): AdmitDecision => (represent ? { kind: "close" } : { kind: "deny", code, why });
  if (!f.limits.ok) return quiet("request_limit", f.limits.why);
  const when = represent ? "owner_addressed" : "addressed";
  const offers = f.offers.filter((o) => o.when === when);
  if (offers.length === 0) return quiet("not_offered", represent ? "nobody represents the owner here" : "this agent offers nothing this person may ask for here");
  const named = f.named === null ? undefined : offers.find((o) => o.name === f.named);
  if (named) return { kind: "admit", offer: named };
  const held = f.claim.policy?.offer;
  const kept = held ? offers.find((o) => o.name === held.name) : undefined;
  if (kept) return { kind: "admit", offer: kept };
  const [only, ...rest] = offers;
  if (only && rest.length === 0) return { kind: "admit", offer: only };
  return { kind: "route", offers };
}

/**
 * A follow-up line on an admitted claim: admitted under the claim's own policy only when it is the same principal's, that
 * offer is still eligible and the limits hold. A claim with no policy (an owner-opened or legacy one) keeps today's flow.
 */
export function admitFollowUp(f: { policy: RequestPolicy | null; principal: Principal; limits: AdmitFacts["limits"]; offers: EligibleOffer[] }): AdmitDecision {
  if (f.policy === null) return { kind: "legacy" };
  if (f.policy.revoked) return { kind: "deny", code: "request_revoked", why: "this conversation's service was switched off" };
  if (!sameSubject(f.policy.principal, f.principal)) return { kind: "deny", code: "not_offered", why: "another person's line never joins this request" };
  if (!f.limits.ok) return { kind: "deny", code: "request_limit", why: f.limits.why };
  const offer = f.offers.find((o) => o.name === f.policy?.offer?.name);
  return offer ? { kind: "admit", offer } : { kind: "deny", code: "not_offered", why: "this service is no longer offered to this person here" };
}

const sameSubject = (a: Principal, b: Principal): boolean => a.subject.issuer === b.subject.issuer && a.subject.id === b.subject.id;

/**
 * The service a message names: an offer name standing as a word after the agent's mention (anywhere when the mention is not
 * found), the earliest wins. `snake_case` names match with spaces too ("between us").
 */
export function namedOffer(text: string, names: readonly string[], mention?: string): string | null {
  const lower = text.toLowerCase();
  const at = mention ? lower.indexOf(mention.toLowerCase()) : -1;
  const tail = at < 0 ? lower : lower.slice(at + (mention?.length ?? 0));
  let best: { name: string; at: number } | null = null;
  for (const name of names) {
    const words = name.toLowerCase().split(/[_-]+/).map(escape).join("[\\s_-]+");
    const m = new RegExp(`(?:^|[^\\p{L}\\p{N}])(${words})(?![\\p{L}\\p{N}])`, "u").exec(tail);
    if (m && (best === null || m.index < best.at)) best = { name, at: m.index };
  }
  return best?.name ?? null;
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The routing step's answer: one offer it names among those it was shown, or none (abstaining is quiet). */
export function routedOffer(answer: string, offers: readonly EligibleOffer[]): EligibleOffer | null {
  let v: unknown;
  try {
    v = JSON.parse(answer);
  } catch {
    return null;
  }
  const r = z.strictObject({ offer: z.string().nullable() }).safeParse(v);
  return r.success && r.data.offer !== null ? (offers.find((o) => o.name === r.data.offer) ?? null) : null;
}

// A tier's reach: Team is the workspace's people, Anyone everyone. The less trusted of two facts is the wider reach.
const RANK = { team: 1, anyone: 2 } as const;
const wider = (a: Tier, b: Tier): Tier => (RANK[a] >= RANK[b] ? a : b);
/** The lowest tier among an audience's people (agents aside); an audience nobody could read is `anyone`. */
export function floorOf(members: readonly { principal: Principal; agent: boolean }[]): Tier {
  const people = members.filter((m) => !m.agent);
  return people.length > 0 && people.every((m) => m.principal.team) ? "team" : "anyone";
}

/**
 * The offers a principal may be admitted to in an audience. An offer's `to` must admit both the principal's tier and the
 * audience floor (a Team offer in a room with a guest is not admitted), and each capability's tier becomes min(its cell,
 * principal tier, floor): a Team capability is dropped for an Anyone reach. `resolved` is the owner's view (module ceilings
 * already narrowed by `agent_offers`).
 */
export function eligibleFrom(resolved: readonly EligibleOffer[], principal: Principal, floor: Tier): EligibleOffer[] {
  // Who the answer may reach: Anyone when the asker or anyone in the room is not Team.
  const reach = wider(principal.team ? "team" : "anyone", floor);
  return resolved.flatMap((o) => {
    if (RANK[o.to] < RANK[reach]) return [];
    // A cell admits its tier's people: a Team cell only when everyone it reaches is Team. Kept cells are held at the reach.
    const uses = o.uses.filter((c) => RANK[c.tier] >= RANK[reach]).map((c) => ({ ...c, tier: reach }));
    return [{ ...o, uses }];
  });
}
