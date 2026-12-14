import type { EligibleOffer, Principal, RequestCode, RequestPolicy } from "../kinds/index.ts";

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
 * `legacy`: today's unbound filing (a summons and its lines until admission is real); `close`: the claim ends quietly;
 * `admit`: under this offer (`route`: a tool-less routing step picks among several); `deny`: terminal, with its code.
 */
export type AdmitDecision = { kind: "legacy" } | { kind: "close" } | { kind: "admit"; offer: EligibleOffer } | { kind: "route"; offers: EligibleOffer[] } | { kind: "deny"; code: RequestCode; why: string };

/** Admission's pure core. Lane 0 stub: a summons is filed as today, a represent claim closes. */
export function admitRequest(f: AdmitFacts): AdmitDecision {
  return f.claim.kind === "represent" ? { kind: "close" } : { kind: "legacy" };
}
