import { z } from "zod";
import { head, maskLog, SandboxId } from "../kinds/index.ts";
import { ModelErrorKind, type ProviderId } from "../models/index.ts";
import { sandboxIdOf, type AgentRunEnd } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import { ProofSpec, settleProof, type AttemptCtx, type ProofSkip, type ProofVerdict, type W } from "../work/index.ts";
import { RunState } from "./codex-tools.ts";
import { leaksMarkup, MARKUP_CONTINUE } from "./parse.ts";

// A release proof's turn (runtime/box-proof.ts files it): the ordinary launch, wait and collect of an agent run, then a verdict
// read from what the kernel recorded, never from the model's words. No pause, nudge, reply or alert: whatever happens, the proof
// closes (done when it passed, cancelled otherwise) and a later occasion files a fresh one. A capable model now and then answers
// without the call it was asked for, so a skipped fresh turn gets one bounded same-thread corrective continuation (the DSML
// re-prompt when its words leak markup, else a proof-specific nudge) before the next fresh-thread turn, all within a strict
// continuation bound; the verdict records how many turns ran and what each skipped one showed.

const STEP = "proof";
const RETRY = "proof:retry";
const PROOF_TURNS = 3;
const PROOF_CONTINUES = 2;
const SKIP_CALLS_MAX = 8;
const SKIP_TOOL_MAX = 80;
const SKIP_ARGS_MAX = 200;
const turnName = (i: number): string => (i === 1 ? STEP : i === 2 ? RETRY : `${RETRY}:${i}`);
const proofNudge = (number: number): string =>
  `Your last turn did not make the required core__task_get call. Call core__task_get now with the exact JSON arguments {"task": ${number}}, then answer ok in one word.`;
const finalKindOf = (final: string): "empty" | "text" | "markup" => (leaksMarkup(final) ? "markup" : final.trim() ? "text" : "empty");
const skipSummary = (skips: ProofSkip[]): string =>
  skips
    .map((s) => {
      const extra = [s.failing ? `failing ${s.failing}` : "", s.finalKind ? `final ${s.finalKind}` : "", s.released?.length ? `released ${s.released.map((c) => `${c.tool}(${c.args})`).join(", ")}` : ""].filter(Boolean);
      return `turn ${s.turn} (${s.sandbox}): exit ${s.exit}, stop ${s.stopReason ?? "none"}, ${s.catalog ? "catalog served" : "catalog missing"}, calls ${s.calls}${extra.length ? `, ${extra.join(", ")}` : ""}`;
    })
    .join("; ");
type ProofOutcome = { close: "done" | "cancelled"; note: string; settle: (w: W) => Promise<void> };
type Refusal = { kind: "refused"; code: string; why: string };
const Box = z.object({ gen: z.number().int(), stop_reason: z.string().nullable(), catalog_gen: z.number().int().nullable(), run_state: z.unknown(), envelope: z.string().nullable(), open: z.boolean() });
const Outcomes = z.array(ModelErrorKind);
const FAILED_KINDS = new Set<string>(["auth", "request", "model_unavailable"]);
// The proof's call carries the task number explicitly (`{}` reads the run's own task and is not a pass).
const taskArgOf = (args: unknown): number | undefined => {
  const o = z.object({ task: z.unknown() }).catch({ task: undefined }).parse(args);
  return typeof o.task === "number" && Number.isInteger(o.task) ? o.task : undefined;
};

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
  const called = released.some((c) => c.gen === box.gen && c.tool === "core__task_get" && taskArgOf(c.args) === spec.number);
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

// A fresh proof turn starts a new thread; a corrective continuation resumes the same thread with a prompt chosen from the skip.
type ProofTurnAsk = { kind: "fresh" } | { kind: "continuation"; prompt: string };
type ProofRunEnd = Pick<AgentRunEnd, "exit" | "final" | "why" | "stopReason" | "unreachable"> & { runState: unknown };
type ProofRun = (name: string, turn: ProofTurnAsk) => Promise<ProofRunEnd | Refusal>;

export async function runProof(a: AttemptCtx, d: { store: Pick<Store, "pool">; provider: ProviderId }, spec: ProofSpec, run: ProofRun): Promise<ProofOutcome> {
  const r = spec.route;
  let v: ProofVerdict;
  if (r.unavailable) v = { verdict: "failed", detail: "unavailable", why: r.unavailable };
  else if (r.provider !== d.provider) v = { verdict: "inconclusive", detail: "provider_changed" };
  else {
    const skips: ProofSkip[] = [];
    let freshTurns = 0;
    let corrections = 0;
    let skippedFresh = 0;
    const attempt = async (name: string, turn: ProofTurnAsk) => {
      const res = await proofTurn(a, d.store, spec, { name, end: await run(name, turn) });
      if (res.ran) {
        if (turn.kind === "fresh") freshTurns += 1;
        else corrections += 1;
      }
      if (res.skip) {
        skips.push(res.skip);
        if (turn.kind === "fresh") skippedFresh += 1;
      }
      return res;
    };
    v = { verdict: "inconclusive", detail: "unstarted" };
    for (let i = 1; i <= PROOF_TURNS; i++) {
      const name = turnName(i);
      const fresh = await attempt(name, { kind: "fresh" });
      v = fresh.verdict;
      if (v.detail !== "model_skipped_call") break;
      // One same-thread corrective continuation after a skipped fresh turn, never chained from a continuation.
      if (spec.recovery === "same-thread" && fresh.ran && corrections < PROOF_CONTINUES) {
        const prompt = leaksMarkup(fresh.final) ? MARKUP_CONTINUE : proofNudge(spec.number);
        const correction = await attempt(`${name}:continue`, { kind: "continuation", prompt });
        v = correction.verdict;
        if (v.detail !== "model_skipped_call") break;
      }
    }
    if (skips.length) {
      const diagnostics = skipSummary(skips);
      const correctionNote = corrections > 0 ? ` after ${corrections} same-thread corrective continuation${corrections === 1 ? "" : "s"}` : "";
      const why =
        v.verdict === "pass"
          ? `recovered${correctionNote} (${skips.length} skipped turn${skips.length === 1 ? "" : "s"}): ${diagnostics}`
          : v.detail === "model_skipped_call"
            ? `all ${freshTurns} turns skipped its call${correctionNote}: ${diagnostics}`
            : `${v.why ? `${v.why}; ` : ""}${skips.length} earlier turn${skips.length === 1 ? "" : "s"} skipped its call: ${diagnostics}`;
      v = {
        ...v,
        ...(freshTurns > 1 ? { retried: true } : {}),
        ...(corrections > 0 ? { continued: true, corrections } : {}),
        ...(freshTurns > 0 ? { turns: freshTurns } : {}),
        ...(freshTurns + corrections > 0 ? { totalTurns: freshTurns + corrections } : {}),
        skipped: skips.length,
        ...(skippedFresh > 0 ? { skippedFresh } : {}),
        skips,
        why: why.slice(0, 1_000),
      };
    } else if (freshTurns > 0) {
      v = { ...v, turns: freshTurns, ...(freshTurns + corrections > 0 ? { totalTurns: freshTurns + corrections } : {}) };
    }
  }
  return proofEnd(a, spec, v);
}

/** One proof turn's verdict: how its run (named for its box and steps) ended, read with the box's record. */
async function proofTurn(a: AttemptCtx, store: Pick<Store, "pool">, spec: ProofSpec, { name, end }: { name: string; end: Awaited<ReturnType<ProofRun>> }): Promise<{ verdict: ProofVerdict; skip?: ProofSkip; ran: boolean; final: string }> {
  if ("kind" in end) return { verdict: refusalVerdict(end), ran: false, final: "" };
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
  const final = end.final;
  if (verdict.detail !== "model_skipped_call") return { verdict, ran: true, final };
  const own = RunState.parse(end.runState ?? {});
  // Bounded, masked: the final generation's released calls (names and arguments). The final words are classified, never
  // stored: they may carry anything the model wrote, including a secret the kernel cannot mask here.
  const released = (own.released ?? [])
    .filter((c) => c.gen === read.box.gen)
    .slice(-SKIP_CALLS_MAX)
    .map((c) => ({ tool: head(maskLog(c.tool), SKIP_TOOL_MAX), args: head(maskLog(JSON.stringify(c.args ?? {})), SKIP_ARGS_MAX) }));
  return {
    verdict,
    ran: true,
    final,
    skip: {
      turn: name,
      sandbox: id,
      exit: end.exit,
      stopReason: end.stopReason ?? null,
      catalog: read.box.catalog_gen === read.box.gen,
      calls: own.calls,
      failing: own.failing,
      finalKind: finalKindOf(final),
      released,
    },
  };
}

/** How a proof ends: closed (done only on a pass) with its verdict, which its finish records with the route's incident. */
function proofEnd(a: Pick<AttemptCtx, "task">, spec: ProofSpec, v: ProofVerdict): ProofOutcome {
  const parts: string[] = [];
  if (v.retried) parts.push(`${v.turns ?? 0} fresh turns ran`);
  if (v.corrections) parts.push(`${v.corrections} same-thread correction${v.corrections === 1 ? "" : "s"}`);
  if (v.skipped) parts.push(`${v.skipped} skipped its call`);
  if (v.verdict === "pass" && (v.retried || v.continued)) parts.push("the last called");
  const skipNote = parts.length ? ` (${parts.join(", ")})` : "";
  const note = `Release proof of ${spec.release} on ${spec.route.model} (${spec.route.provider}): ${v.verdict}, ${v.detail}${v.why ? `: ${v.why}` : ""}${skipNote}.`;
  return { close: v.verdict === "pass" ? "done" : "cancelled", note, settle: (w) => settleProof(w, a.task, spec, v) };
}

/** A proof on a kernel that runs no agent computers: inconclusive at once (never the owner's "no computers" wait). */
export async function proofWithoutComputers(a: Pick<AttemptCtx, "ws" | "task">, store: Pick<Store, "pool">): Promise<ProofOutcome | undefined> {
  const { rows } = await store.pool.query("select executor->'proof' as proof from core.tasks where workspace_id = $1 and id = $2", [a.ws, a.task]);
  const spec = rows[0]?.proof ? ProofSpec.parse(rows[0].proof) : undefined;
  return spec ? proofEnd(a, spec, { verdict: "inconclusive", detail: "no_computer" }) : undefined;
}
