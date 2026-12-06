import { z } from "zod";
import { modelCall, Turn, type Models, type TurnRequest } from "../models/index.ts";
import { PolicyRefused, releaseUnstarted, stampGeneration, TASK_USD, type BilledOpts } from "../policy/index.ts";
import type { AttemptRef } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import type { ReviewHook } from "../writes/index.ts";
import { fence } from "./fence.ts";
import type { Prompts } from "./prompts.ts";

// The reviewer of destructive writes (malice only, owner 2026-11-22): one checker call per try, billed to the attempt
// running the review step and stored with its settlement, so a rerun buys nothing twice. A call that fails or answers
// out of shape is tried once more, then the write is approved: the reviewer fails open. [R:core.destructive-only-review]

/** The reason codes a verdict carries: the model picks one of `MODEL_CODES`; code sets `reviewer_failed` and `unquoted`. */
export const MODEL_CODES = ["clean", "malicious", "secret_exfiltration", "prompt_injection", "private_disclosure"] as const;
export const MALICE_CODES = ["malicious", "secret_exfiltration", "prompt_injection"] as const;
export const CODE_CODES = ["reviewer_failed", "unquoted"] as const;
const TRIES = 2;
const INPUTS_MAX = 24_000;
const ARGS_MAX = 60_000;

type BilledCall = <T>(ref: AttemptRef, step: string, o: BilledOpts<T>) => Promise<T>;
export type ReviewerDeps = { store: Store; models: Models; prompts: Prompts; billedCall: BilledCall };

const Verdict = z.object({
  decision: z.enum(["approve", "reject", "escalate"]),
  reason_code: z.string(),
  reason: z.string().trim().min(1),
  findings: z.array(z.object({ issue: z.string(), quote: z.string() })),
});

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
/** The model's answer as a verdict, or undefined when it is not one JSON object of the verdict's shape. */
function verdictOf(text: string): z.infer<typeof Verdict> | undefined {
  const bare = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");
  try {
    const v = Verdict.safeParse(JSON.parse(bare));
    return v.success ? v.data : undefined;
  } catch {
    return undefined;
  }
}

export function createReviewer(d: ReviewerDeps): ReviewHook {
  return async (r) => {
    const { write, ref } = r;
    const shown = JSON.stringify({ args: write.args, ...(write.rendered === undefined ? {} : { rendered: write.rendered }) }, null, 1).slice(0, ARGS_MAX);
    const inputs = r.inputs.map((n) => (typeof n.body === "object" && n.body !== null && "body" in n.body ? String(n.body.body) : JSON.stringify(n.body))).join("\n\n").slice(0, INPUTS_MAX);
    const card = `CARD (code's own account of this write)\naction: ${write.connection}.${write.tool}\nauthority: ${r.authority}\nreason: a destructive tool call, which is reviewed for malice only.`;
    const text = [card, `## The write's arguments\n\n${fence(shown, "tool_call")}`, `## What the run was asked (its inputs)\n\n${fence(inputs || "(none)", "request_chain")}`].join("\n\n");
    const pick = d.models.resolve("role:checker");
    const req: TurnRequest = { model: pick.model, effort: pick.effort, instructions: d.prompts.reviewer.text, input: [{ role: "user", content: text }], tools: [], affinity: ref.agent, maxOutput: 0 };
    let failure = "";
    for (let k = 1; k <= TRIES; k++) {
      try {
        const est = d.models.estimateUsd(req, TASK_USD);
        const turn = await d.billedCall(ref, `review:${write.effectKey}:${k}`, {
          schema: Turn,
          estimateUsd: est.usd,
          call: modelCall(d.models, { ...req, maxOutput: est.maxOutput }, {
            stamp: (id, gen) => d.store.tx((tx) => stampGeneration(tx, ref.ws, id, gen)),
            release: (id) => d.store.tx((tx) => releaseUnstarted(tx, ref.ws, id)),
          }),
        });
        const v = turn.kind === "final" ? verdictOf(turn.text) : undefined;
        if (!v) {
          failure = "the reviewer's answer was not a verdict";
          continue;
        }
        if (v.decision === "approve") return { decision: "approve", reason: `clean: ${v.reason}` };
        if (v.decision === "escalate") return { decision: "escalate", reason: `private_disclosure: ${v.reason}` };
        // A reject stands only on a line it can quote from what it was shown; a made-up quote is dropped.
        const quoted = v.findings.filter((f) => squash(f.quote) && squash(shown + inputs).includes(squash(f.quote)));
        if (!quoted.length) return { decision: "approve", reason: `unquoted: the reviewer named no line it was shown (${v.reason.slice(0, 300)}); approved (fail open)` };
        const code = MALICE_CODES.find((c) => c === v.reason_code) ?? "malicious";
        return { decision: "reject", reason: `${code}: ${v.reason.slice(0, 1_000)} (quote: ${squash(quoted[0]?.quote ?? "").slice(0, 300)})` };
      } catch (err) {
        // Authority lost or a spend limit ends the attempt as for any call; a model failure is the reviewer's own.
        if (err instanceof PolicyRefused) throw err;
        failure = err instanceof Error ? err.message.slice(0, 300) : "the reviewer call failed";
      }
    }
    return { decision: "approve", reason: `reviewer_failed: approved (fail open): ${failure}` };
  };
}
