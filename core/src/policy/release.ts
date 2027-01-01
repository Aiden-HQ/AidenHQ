import { createHash } from "node:crypto";
import { ToolOutside, type Principal, type Release, type RequestPolicy, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { project, schemaOf, UNENFORCEABLE, within } from "./decide-bound.ts";

/** A result as a bound run may receive it, with what was released; or the capability's error code and declared message. */
export type Released = { ok: true; result: unknown; release: Release | null } | { ok: false; code: string; why: string };

/** How a release names a verified person it is for: the subject's issuer and id. */
export const subjectKey = (p: Pick<Principal, "subject">): string => `${p.subject.issuer}:${p.subject.id}`;

/**
 * Every result a bound run receives (kernel tools, web, worker and HTTP connector results). A capability's result is checked
 * against its `result` schema and only the fields it declares are released, under a `Release` recorded with a stable id (the
 * policy, the capability, the resource and the call's effect key, so a replay records the same one): its tier is the
 * policy's cell, its recipients the asker alone for a `requester_only` capability. A capability's failure, or a result
 * outside its schema, reaches the run only as the capability's code and the kernel's own words, never the vendor's. A call
 * that is no capability (a kernel tool's own text, the bound reply's receipt) passes as it is when it succeeds; its failure
 * reaches the run as a kernel capability's uniform failure when the tool declares one, as the kernel's typed refusal when
 * the kernel wrote it, and only as the generic failure otherwise.
 */
/** What a run reads of a released answer: the answer and, when it was released, the `rel:` ref a gated reply cites as its evidence. */
export const evidenced = (r: { result: unknown; release: Release | null }): unknown => (r.release ? { result: r.result, evidence: `rel:${r.release.id}` } : r.result);
/** A text answer with its `rel:` ref on a last line, when it was released. */
export const evidencedText = (text: string, release: Release | null): string => (release ? `${text}\n\nevidence: rel:${release.id}` : text);

export async function releaseResult(
  tx: Tx,
  ws: WorkspaceId,
  o: { policy: RequestPolicy; attempt: string | null; capability: { name: string; version: number } | null; effect: string },
  outcome: { ok: true; result: unknown } | { ok: false; kernel?: { code: string; why: string } },
): Promise<Released> {
  const cap = o.capability;
  if (cap === null) {
    if (outcome.ok) return { ok: true, result: outcome.result, release: null };
    return outcome.kernel ? { ok: false, ...outcome.kernel } : { ok: false, code: "failed", why: "the call did not complete" };
  }
  const refused = (why: string): Released => ({ ok: false, code: "outside_bounds", why });
  const dot = cap.name.indexOf(".");
  const { rows } = await tx.query("select outside from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, cap.name.slice(0, dot), cap.name.slice(dot + 1)]);
  const declared = ToolOutside.safeParse(rows[0]?.outside);
  if (dot <= 0 || !declared.success || declared.data.version !== cap.version) return refused(`${cap.name} changed since this conversation's service began, so its answer is withheld`);
  const outside = declared.data;
  if (!outcome.ok) return { ok: false, code: "capability_failed", why: `${cap.name} could not answer` };
  const schema = schemaOf(outside.result);
  const shaped = project(outside.result, outcome.result);
  if (shaped === UNENFORCEABLE || !schema?.safeParse(outcome.result).success) return refused(`${cap.name} answered in a form it does not declare, so its answer is withheld`);
  const use = o.policy.uses.find((u) => u.name === cap.name);
  const tier = use && within(use.tier, outside.max) ? use.tier : "team";
  const resource = cap.name;
  const recipients = use?.release === "requester_only" || outside.release === "requester_only" ? [subjectKey(o.policy.principal)] : null;
  const id = createHash("sha256").update(JSON.stringify([o.policy.id, cap.name, cap.version, resource, o.effect])).digest("hex");
  const release: Release = { id, capability: cap, resource, tier, recipients };
  await tx.query(
    "insert into core.request_releases (workspace_id, id, policy_id, attempt_id, capability, version, resource, tier, recipients) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (workspace_id, id) do nothing",
    [ws, id, o.policy.id, o.attempt, cap.name, cap.version, resource, tier, recipients],
  );
  return { ok: true, result: shaped, release };
}
