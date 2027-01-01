import { z } from "zod";
import { ModelError, type Role, type TurnRequest } from "../../models/index.ts";
import { TASK_USD } from "../../policy/index.ts";
import { cap, fence } from "../fence.ts";
import { billedTurn } from "../billing.ts";
import { error, ok, refOf, maskedError, type Handlers, type ToolEnv } from "../core-kit.ts";
import { ADVISOR_BRIEF_MIN, ADVISOR_CALLS } from "../../tool-rows/index.ts";

// Paid side calls: the advisor, fan-out, and the one call they, the chat's promise check and the web search make.

// Fan-out calls at once: the host's model concurrency.
const FANOUT_AT_ONCE = 8;
// What re-enters the run's context: an answer, a fan-out result and a task list are each trimmed so one tool result can't fill the window.
const ADVICE_MAX_CHARS = 6_000;
const FANOUT_RESULT_MAX = 2_000;

export const SIDE_HANDLERS = {
  advisor_ask: async ({ e, name }, p) => {
    const q = p.question.trim();
    const c = p.context?.trim() ?? "";
    if (!q || `${q} ${c}`.trim().length < ADVISOR_BRIEF_MIN || [q, c].some((x) => /^\W*placeholder\W*$/i.test(x)))
      return error("brief_too_short", `ask the real question, with what you tried, the error or facts, and the options (at least ${ADVISOR_BRIEF_MIN} characters in all)`);
    // Answers this run already got; a failed call gives its slot back.
    if (e.counters.advice >= ADVISOR_CALLS) return error("advisor_limit", `${ADVISOR_CALLS} advisor calls a run are used: decide yourself`);
    const r = await sideCall(e, `${name}:advice`, "advisor", e.prompts.advisor.text, `${q}${c ? `\n\n${fence(c, "context")}` : ""}`);
    if ("failed" in r) return maskedError("advisor_failed", r.failed);
    e.counters.advice++;
    return ok(`${cap(r.text, ADVICE_MAX_CHARS)}\n\n(advisor calls left this run: ${ADVISOR_CALLS - e.counters.advice})`);
  },
  fanout_map: async ({ e, name }, p) => {
    const results: string[] = new Array<string>(p.items.length).fill("");
    let nextItem = 0;
    const worker = async () => {
      while (nextItem < p.items.length) {
        const k = nextItem++;
        const r = await sideCall(e, `${name}:f${k}`, "default", e.prompts.fanout.text, `${p.instruction}\n\n${fence(p.items[k] ?? "", "item")}`);
        results[k] = "failed" in r ? "not_covered" : cap(r.text, FANOUT_RESULT_MAX);
      }
    };
    await Promise.all(Array.from({ length: Math.min(FANOUT_AT_ONCE, p.items.length) }, worker));
    return ok(results.map((r, k) => `## Item ${k + 1}\n${r}`).join("\n\n"));
  },
} satisfies Partial<Handlers>;

// What one hosted search may cost beyond its tokens (OpenRouter's Exa: about $0.007 a search, at most two a call, and the
// results' text as input), held with the call's reservation and settled at the real cost.
const WEB_SEARCH_RESERVE_USD = 0.05;
/** How a web search's answer reads: the text with the pages it cited, and whether the search ran. */
type WebAnswer = (text: string, output: Record<string, unknown>[]) => { text: string; searched: boolean };
/**
 * A paid side call (the advisor, fan-out, the chat's promise check, the web search) in its own step: a failure is
 * journaled as such. `web`: the provider's hosted search runs in the call; its fee is reserved beside the tokens, and the
 * answer comes back with the links it cites. `signal` ends the call and its retries.
 */
export async function sideCall(e: Pick<ToolEnv, "a" | "store" | "models" | "billedCall" | "taskSince">, step: string, role: Role, instructions: string, text: string, o: { web?: WebAnswer; signal?: AbortSignal } = {}): Promise<{ text: string; searched?: boolean | undefined } | { failed: string }> {
  const { a } = e;
  const out = await a.step(step, async () => {
    const pick = e.models.resolve(`role:${role}`);
    const req: TurnRequest = { model: pick.model, effort: pick.effort, instructions, input: [{ role: "user", content: text }], tools: [], affinity: a.agent, maxOutput: 0, ...(o.web ? { web: true } : {}) };
    const est = e.models.estimateUsd(req, TASK_USD);
    // Only the provider's failure is this call's own: policy, billing and storage failures end the step as usual.
    const call = (billed: string) => billedTurn(e, refOf(a), billed, req, { taskSince: e.taskSince, ...(o.signal ? { signal: o.signal } : {}), estimate: { usd: est.usd + (o.web ? WEB_SEARCH_RESERVE_USD : 0), maxOutput: est.maxOutput } });
    // The provider call retries itself (`billedTurn` owns that); what comes back is the answer or a failure that stays.
    const turn = await call(step);
    if (turn instanceof ModelError) return { failed: turn.message.slice(0, 300) };
    // A cut-off or tool-calling answer is not an answer.
    return turn.kind === "final" ? (o.web ? o.web(turn.text, turn.output) : { text: turn.text }) : { failed: turn.kind === "incomplete" ? `the answer was cut off (${turn.reason})` : "the answer was not plain text" };
  });
  return z.union([z.object({ text: z.string(), searched: z.boolean().optional() }), z.object({ failed: z.string() })]).parse(out);
}

