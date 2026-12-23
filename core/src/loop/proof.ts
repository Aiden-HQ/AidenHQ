import { z } from "zod";
import { SandboxId } from "../kinds/index.ts";
import { ModelErrorKind, type ProviderId } from "../models/index.ts";
import { sandboxIdOf, type AgentRunEnd } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import { ProofSpec, settleProof, type AttemptCtx, type ProofSkip, type ProofVerdict, type W } from "../work/index.ts";
import { RunState } from "./codex-tools.ts";

// A release proof's turn (runtime/box-proof.ts files it): the ordinary launch, wait and collect of an agent run, then a verdict
// read from what the kernel recorded, never from the model's words. No pause, nudge, reply or alert: whatever happens, the proof
// closes (done when it passed, cancelled otherwise) and a later occasion files a fresh one. A capable model now and then answers
// without the call it was asked for, so a skipped call alone goes again on a fresh thread up to a bounded number of turns; the
// verdict records how many turns ran and what the skipped ones showed.

const STEP = "proof";
const RETRY = "proof:retry";
const PROOF_TURNS = 3;
const turnName = (i: number): string => (i === 1 ? STEP : i === 2 ? RETRY : `${RETRY}:${i}`);
const skipSummary = (skips: ProofSkip[]): string =>
  skips
    .map((s) => `turn ${s.turn} (${s.sandbox}): exit ${s.exit}, stop ${s.stopReason ?? "none"}, ${s.catalog ? "catalog served" : "catalog missing"}, calls ${s.calls}`)
    .join("; ");
type ProofOutcome = { close: "done" | "cancelled"; note: string; settle: (w: W) => Promise<void> };
type Refusal = { kind: "refused"; code: string; why: string };
const Box = z.object({ gen: z.number().int(), stop_reason: z.string().nullable(), catalog_gen: z.number().int().nullable(), run_state: z.unknown(), envelope: z.string().nullable(), open: z.boolean() });
const Outcomes = z.array(ModelErrorKind);
const FAILED_KINDS = new Set<string>(["auth", "request", "model_unavailable"]);

/**
 * The verdict a proof's run earns, from the box's record, never the model's words. A listener fault fails it whatever followed; the
 * run that served its catalog and had the self-read released, then finished with its envelope closed, passes (a refusal the gateway
 * corrected within the turn says nothing against it); otherwise the last typed provider outcome says why it did not pass.
 */
function proofVerdict(spec: ProofSpec, end: Pick<AgentRunEnd, "exit" | "why" | "stopReason" | "unreachable"> & { runState: unknown }, box: z.infer<typeof Box>, outcomes: ModelErrorKind[]): ProofVerdict {
  // The box never reached the listener: every agent run on this host fails the same way.
  if (end.unreachable) return { verdict: "failed", detail: "listener_unreachable", ...(end.why ? { why: end.why.slice(0, 300) } : {}) };
  if (box.stop_reason === "fault") return { verdict: "failed", detail: "fault", why: z.object({ stalled: z.string().optional() }).catch({}).parse(end.runState).stalled ?? "the box's calls were refused" };
  const released = RunState.parse(end.runState ?? {}).released ?? [];
  // Only the generation that finished: a box relaunched after its read must make it again.
  const called = released.some((c) => c.gen === box.gen && c.tool === "core__task_get" && Number(z.object({ task: z.unknown() }).catch({ task: undefined }).parse(c.args).task) === spec.number);
  const served = box.catalog_gen === box.gen;
  if (end.exit === "done" && served && called && !box.open) return { verdict: "pass", detail: "called" };
  const last = outcomes.at(-1);
  if (last) return FAILED_KINDS.has(last) ? { verdict: "failed", detail: last } : { verdict: "inconclusive", detail: last };
  if (end.exit === "harness_failed") return { verdict: "failed", detail: "harness_failed", ...(end.why ? { why: end.why.slice(0, 300) } : {}) };
  if (end.exit === "timeout" || end.stopReason === "deadline") return { verdict: "inconclusive", detail: "deadline" };
  if (end.exit !== "done") return { verdict: "inconclusive", detail: end.exit, ...(end.why ? { why: end.why.slice(0, 300) } : {}) };
  if (box.open) return { verdict: "inconclusive", detail: "envelope_open" };
  return served ? { verdict: "failed", detail: "model_skipped_call" } : { verdict: "failed", detail: "catalog_missing" };
}

/** What a proof's launch refusal means: the route's pick is gone (failed), or no room or computer now (inconclusive). */
const refusalVerdict = (r: Refusal): ProofVerdict => ({ verdict: "inconclusive", detail: r.code, why: r.why.slice(0, 300) });

type ProofRun = (name: string) => Promise<(Pick<AgentRunEnd, "exit" | "why" | "stopReason" | "unreachable"> & { runState: unknown }) | Refusal>;

export async function runProof(a: AttemptCtx, d: { store: Pick<Store, "pool">; provider: ProviderId }, spec: ProofSpec, run: ProofRun): Promise<ProofOutcome> {
  const r = spec.route;
  let v: ProofVerdict;
  if (r.unavailable) v = { verdict: "failed", detail: "unavailable", why: r.unavailable };
  else if (r.provider !== d.provider) v = { verdict: "inconclusive", detail: "provider_changed" };
  else {
    const skips: ProofSkip[] = [];
    let turns = 0;
    const attempt = async (i: number) => {
      const name = turnName(i);
      const { verdict, skip, ran } = await proofTurn(a, d.store, spec, { name, end: await run(name) });
      if (ran) turns += 1;
      if (skip) skips.push(skip);
      return verdict;
    };
    v = await attempt(1);
    while (v.detail === "model_skipped_call" && turns < PROOF_TURNS) {
      v = await attempt(turns + 1);
    }
    if (skips.length) {
      const diagnostics = skipSummary(skips);
      const why =
        v.verdict === "pass"
          ? `recovered after ${skips.length} skipped turn${skips.length === 1 ? "" : "s"}: ${diagnostics}`
          : v.detail === "model_skipped_call"
            ? `all ${turns} turns skipped its call: ${diagnostics}`
            : `${v.why ? `${v.why}; ` : ""}${skips.length} earlier turn${skips.length === 1 ? "" : "s"} skipped its call: ${diagnostics}`;
      v = { ...v, ...(turns > 1 ? { retried: true } : {}), ...(turns > 0 ? { turns } : {}), skipped: skips.length, skips, why: why.slice(0, 1_000) };
    } else if (turns > 0) {
      v = { ...v, turns };
    }
  }
  return proofEnd(a, spec, v);
}

/** One proof turn's verdict: how its run (named for its box and steps) ended, read with the box's record. */
async function proofTurn(a: AttemptCtx, store: Pick<Store, "pool">, spec: ProofSpec, { name, end }: { name: string; end: Awaited<ReturnType<ProofRun>> }): Promise<{ verdict: ProofVerdict; skip?: ProofSkip; ran: boolean }> {
  if ("kind" in end) return { verdict: refusalVerdict(end), ran: false };
  const id = SandboxId.parse(sandboxIdOf(a.item, name));
  const read = z.object({ box: Box, outcomes: Outcomes }).parse(
    await a.step(`${name}:record`, async () => {
      const { rows } = await store.pool.query(
        `select s.gen, s.stop_reason, (s.spec->>'toolCatalogGen')::int as catalog_gen, s.run_state, s.envelope::text as envelope,
                exists (select 1 from core.spend e where e.workspace_id = s.workspace_id and e.id = s.envelope and e.status = 'reserved') as open
         from core.sandboxes s where s.workspace_id = $1 and s.id = $2`,
        [a.ws, id],
      );
      const box = Box.parse(rows[0]);
      const calls = box.envelope
        ? await store.pool.query("select outcome from core.spend where workspace_id = $1 and parent_id = $2 and outcome is not null and outcome <> 'ok' order by at", [a.ws, box.envelope])
        : { rows: [] };
      return { box, outcomes: calls.rows.map((c) => String(c.outcome)).filter((k) => ModelErrorKind.safeParse(k).success) };
    }),
  );
  const verdict = proofVerdict(spec, end, read.box, read.outcomes);
  if (verdict.detail !== "model_skipped_call") return { verdict, ran: true };
  return {
    verdict,
    ran: true,
    skip: { turn: name, sandbox: id, exit: end.exit, stopReason: end.stopReason ?? null, catalog: read.box.catalog_gen === read.box.gen, calls: RunState.parse(end.runState ?? {}).calls },
  };
}

/** How a proof ends: closed (done only on a pass) with its verdict, which its finish records with the route's incident. */
function proofEnd(a: Pick<AttemptCtx, "task">, spec: ProofSpec, v: ProofVerdict): ProofOutcome {
  const skipNote = v.retried ? ` (${v.turns} turns ran, ${v.skipped} skipped its call${v.verdict === "pass" ? "; the last called" : ""})` : "";
  const note = `Release proof of ${spec.release} on ${spec.route.model} (${spec.route.provider}): ${v.verdict}, ${v.detail}${v.why ? `: ${v.why}` : ""}${skipNote}.`;
  return { close: v.verdict === "pass" ? "done" : "cancelled", note, settle: (w) => settleProof(w, a.task, spec, v) };
}

/** A proof on a kernel that runs no agent computers: inconclusive at once (never the owner's "no computers" wait). */
export async function proofWithoutComputers(a: Pick<AttemptCtx, "ws" | "task">, store: Pick<Store, "pool">): Promise<ProofOutcome | undefined> {
  const { rows } = await store.pool.query("select executor->'proof' as proof from core.tasks where workspace_id = $1 and id = $2", [a.ws, a.task]);
  const spec = rows[0]?.proof ? ProofSpec.parse(rows[0].proof) : undefined;
  return spec ? proofEnd(a, spec, { verdict: "inconclusive", detail: "no_computer" }) : undefined;
}
