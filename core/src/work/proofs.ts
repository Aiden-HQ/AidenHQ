import { z } from "zod";
import type { TaskId } from "../kinds/index.ts";
import { ProviderIdSchema } from "../models/index.ts";
import { openIncidents, raiseIncident, resolveIncident } from "./incidents.ts";
import type { W } from "./tasks.ts";

// A release proof's record (runtime/box-proof.ts files it, loop/proof.ts runs it): the spec its task carries in `executor.proof`, the
// filing's evidence, and how its verdict becomes the canary's incident for the route.

export const CANARY = "core:canary";
export const PROOF_FILER = CANARY;

const ProofRoute = z.object({
  harness: z.enum(["codex", "claude"]),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  effort: z.string(),
  // The pick no longer resolves (why): its proof fails without a run.
  unavailable: z.string().optional(),
});
export const ProofSpec = z.object({ release: z.string().min(1), cause: z.string().min(1), route: ProofRoute, number: z.number().int().positive() });
export type ProofSpec = z.infer<typeof ProofSpec>;
export const ProofEvidence = z.object({ episode: z.string().optional(), verdict: z.enum(["pass", "failed", "inconclusive"]).optional(), detail: z.string().optional(), retried: z.boolean().optional() });
/**
 * `detail`: the verdict's one-word reason (`fault`, `auth`, `model_skipped_call`, `deadline`…); `why`: what the kernel saw, for the
 * incident; `retried`: the verdict is the second turn's, as the first skipped its call (loop/proof.ts).
 */
export type ProofVerdict = { verdict: "pass" | "failed" | "inconclusive"; detail: string; why?: string; retried?: true };

// A model id goes into the cause as an incident key allows it (`~` and other marks become `_`).
export const proofCause = (r: Pick<z.infer<typeof ProofRoute>, "harness" | "provider" | "model">) => `box:${r.harness}:${r.provider}:${r.model.replace(/[^A-Za-z0-9_.:/@-]/g, "_").slice(0, 120)}`;

/**
 * A proof's verdict on its filing and the route's incident, in the transaction its run records it in: a failure raises (an open
 * incident keeps its episode, so a recheck that fails again says nothing new), a pass resolves the episode the proof was filed
 * against, and an inconclusive run changes nothing.
 */
export async function settleProof(w: W, task: TaskId, spec: ProofSpec, v: ProofVerdict): Promise<void> {
  const { rows } = await w.tx.query("select marker, evidence from core.task_markers where workspace_id = $1 and task_id = $2 and filer = $3 for update", [w.ws, task, PROOF_FILER]);
  const row = rows[0];
  if (!row) throw new Error(`release proof ${task} has no filing`);
  const e = ProofEvidence.parse(row.evidence ?? {});
  await w.tx.query("update core.task_markers set evidence = $4 where workspace_id = $1 and task_id = $2 and marker = $3", [w.ws, task, row.marker, JSON.stringify({ ...e, verdict: v.verdict, detail: v.detail, retried: v.retried === true })]);
  const r = spec.route;
  // Only the route's newest proof speaks for it: an older one finishing last never resolves (or raises over) what a newer one found.
  const newer = await w.tx.query(
    `select 1 from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.filer = $2 and m.marker like 'box-proof:%' and split_part(m.marker, '|', 2) = $3 and m.task_id <> $4
       and t.created_at > (select created_at from core.tasks where workspace_id = $1 and id = $4)`,
    [w.ws, PROOF_FILER, spec.cause, task],
  );
  if (newer.rowCount) return;
  const incidents = await openIncidents(w, CANARY);
  if (v.verdict === "failed") {
    const open = incidents.find((i) => i.cause === spec.cause);
    await raiseIncident(w, CANARY, {
      cause: spec.cause,
      episode: open?.episode ?? String(w.now().getTime()),
      title: `Agents on ${r.model} can't work after the update to ${spec.release}`.slice(0, 200),
      body: `The release proof of ${spec.release} ran an agent on ${r.model} through ${r.provider} (${r.harness === "claude" ? "Claude Code" : "Codex"}), and it failed: ${v.detail}${v.why ? ` (${v.why})` : ""}${v.retried ? ", on a second try after the first skipped its call" : ""}. Agents set to this model fail the same way until it is fixed: choose another model in Settings, or get the fix released. The kernel proves it again every hour.`.slice(0, 4_000),
      facts: { harness: r.harness, provider: r.provider, model: r.model.slice(0, 500), detail: v.detail.slice(0, 500) },
    });
  } else if (v.verdict === "pass" && e.episode) {
    await resolveIncident(w, CANARY, { cause: spec.cause, episode: e.episode, evidence: `the release proof of ${spec.release} ran an agent on ${r.model} that called its tools.`.slice(0, 500) });
  }
}
