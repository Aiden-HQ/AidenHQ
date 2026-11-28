// The judges' shared pieces (design §4.4 "Judge"): the AI reviewer and the grader keep their own contracts, prompts and
// credentials, and share the models they may use (the provider's roles, read once per review), the cross-family choice and
// the one schema-bound model call (with the caller's read-only tools, when it gives any), spoken over the Responses reader.
//
// Canonical copy: kernel/sdk/src/judge.ts. The reviewer and grading services hold byte-identical copies at
// src/aidenhq-sdk/judge.ts: edit this one, then run `node scripts/sync-shared.ts`.
import { ModelError, respondLoop, type FnTool } from "./responses.ts";
import type { Usage } from "./provider.ts";

/** Output cap, reasoning included: room for high-effort reasoning; Luna allows 128,000. */
export const MAX_TOKENS = 100_000;
/** The most diff a judge is shown inline; the reviewer's tools read the rest. */
export const MAX_DIFF = 150_000;
/** The most rounds of tool calls one judge call takes; past it the call fails (`max_turns`) and the caller escalates. */
export const MAX_TURNS = 30;

/** A read-only tool a judge may call: its description and JSON schema for the model, and the code that answers it. */
export type JudgeTool = { description: string; parameters: Record<string, unknown>; run: (args: Record<string, unknown>) => string };

/** What GET /api/v1/provider tells a judge: how the provider bills, and the model each role resolves to. */
export type JudgeRoles = { billing: "metered" | "plan"; roles: Record<string, { model: string; effort?: string }> };

/** The provider's roles, from the gateway (once per review). Throws when the gateway doesn't answer: a review that can't name its models can't run. */
export async function judgeRoles(url: string, cred: string, fetchFn: typeof fetch = fetch): Promise<JudgeRoles> {
  const res = await fetchFn(`${url.replace(/\/$/, "")}/provider`, { headers: { authorization: `Bearer ${cred}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`the provider's roles: the gateway answered ${res.status}`);
  const j = (await res.json()) as Partial<JudgeRoles>;
  if (!j?.roles || (j.billing !== "metered" && j.billing !== "plan")) throw new Error("the provider's roles: the gateway's answer isn't {billing, roles}");
  return { billing: j.billing, roles: j.roles };
}

/** A model id's family (the vendor that trained it), as far as the judges tell families apart. */
const FAMILIES: [string, RegExp][] = [["openai", /openai|gpt/i], ["deepseek", /deepseek/i], ["anthropic", /anthropic|claude|opus|sonnet|haiku/i], ["zai", /z-ai|glm/i]];
// An id outside those is its vendor prefix (`google/gemini-…`), so two models of one vendor are one family.
const familyOf = (id: string) => {
  const vendor = id.replace(/^(?:openrouter\/)?~?/, "").split("/");
  return FAMILIES.find(([, re]) => re.test(id))?.[0] ?? (vendor.length > 1 ? vendor[0]! : id);
};
const ids = (r: JudgeRoles, ...roles: string[]) => [...new Set(roles.flatMap((x) => (r.roles[x]?.model ? [r.roles[x]!.model] : [])))];

/**
 * The models to ask, in order. Metered (OpenRouter): the checker, then the default, minus the author's own model family (a
 * DeepSeek author, most of the fleet, gets the checker only; never its own family, not even as the fallback). The advisor and
 * chat picks follow: the owner may set the checker and the default to one family (the role picks are the owner's), and a review
 * that would otherwise have no model of its own — the kernel then fails open — still gets an independent one. On a plan there
 * is one family: the checker alone, and the verdict says so (`samePlan`).
 */
export const judgeModels = (r: JudgeRoles, authorModel = "") =>
  r.billing === "plan" ? ids(r, "checker") : ids(r, "checker", "default", "advisor", "chat").filter((m) => familyOf(m) !== familyOf(String(authorModel)));
/** True when the judge is the author's own family by construction: a plan has one family. */
export const samePlan = (r: JudgeRoles) => r.billing === "plan";

/**
 * A second opinion's models, in order: never the author's family nor the first judge's. Metered only (the chat pick, then the
 * default and the checker); a plan has no second family, so none.
 */
export const secondModels = (r: JudgeRoles, authorModel = "", first = "") =>
  r.billing === "plan" ? [] : ids(r, "chat", "default", "checker").filter((m) => ![authorModel, first].some((x) => x && familyOf(m) === familyOf(x)));

/** For callers that go straight to OpenRouter (the evals): ZDR providers only, as the gateway sends it. */
export const zdrFetch: typeof fetch = (url, init) => fetch(url, { ...init, body: init?.body ? JSON.stringify({ ...JSON.parse(String(init.body)), provider: { zdr: true } }) : init?.body });

/**
 * One schema-bound model call over the Responses reader. Resolves { content, refusal, usage, turns }. With `tools` (the caller's,
 * read-only), the model may call them first: each round's calls are answered by code (the caller fences what they return) until
 * it answers, at most MAX_TURNS rounds. `url` is the API base (…/api/v1): the services pass the model gateway's and the token the
 * kernel minted for the call; an eval passes OpenRouter's own, its key, and `retry`. A plan limit is never retried.
 */
export function judgeAsk(cred: string, { url, schema, effort = "high", timeoutMs = 600_000, fetchFn, retry, onProgress = () => {} }: {
  url: string; schema: object; effort?: string; timeoutMs?: number; fetchFn?: typeof fetch; retry?: boolean;
  /** Each step that advances the call (each model-call attempt, retry included, and each answer): a call that hangs reports nothing. */
  onProgress?: () => void;
}) {
  return async (model: string, { system, user, tools = {} }: { system: string; user: string; tools?: Record<string, JudgeTool> }): Promise<{ content: string; refusal: string | null; usage: Usage; turns: number }> => {
    const fns: FnTool[] = Object.entries(tools).map(([name, t]) => ({ name, description: t.description, parameters: t.parameters, run: (a) => { const out = t.run(a); onProgress(); return out; } }));
    const send = fetchFn ?? fetch;
    const r = await respondLoop({
      url, headers: { authorization: `Bearer ${cred}` }, model, effort, instructions: system, input: [{ role: "user", content: user }], tools: fns,
      schema: { name: "verdict", schema }, maxOutputTokens: MAX_TOKENS, timeoutMs, retry, maxTurns: MAX_TURNS + 1, // MAX_TURNS rounds of tool calls, then the answer
      fetchFn: (u, init) => { onProgress(); return send(u, init); },
    });
    onProgress();
    // A cut-off verdict is not a verdict: it fails loudly so the caller escalates rather than grading a partial answer.
    if (r.incomplete) throw new ModelError("other", 200, `the model's answer was cut off (${r.incomplete})`);
    const refusal = r.output.flatMap((i) => (i.type === "message" && Array.isArray(i.content) ? (i.content as { type?: string; refusal?: string }[]).filter((c) => c.type === "refusal").map((c) => c.refusal ?? "") : [])).join("") || null;
    return { content: r.text, refusal, usage: r.usage, turns: r.turns - 1 };
  };
}
