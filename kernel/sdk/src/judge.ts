// Shared judge pieces (design §4.4): the AI reviewer and grader keep their own contracts, prompts and credentials, and share the allowed models (provider roles, read once per review), the cross-family choice and the one schema-bound model call over the Responses reader.
// Canonical copy; byte-identical copies live at src/aidenhq-sdk/judge.ts in the reviewer and grading services: edit this one, then run `node scripts/sync-shared.ts`.
import { ModelError, respondLoop, type FnTool } from "./responses.ts";
import type { Usage } from "./provider.ts";

/** Output cap, reasoning included: room for high-effort reasoning; Luna allows 128,000. */
export const MAX_TOKENS = 100_000;
/** The most diff a judge is shown inline; the reviewer's tools read the rest. */
export const MAX_DIFF = 150_000;
/** The most rounds of tool calls one judge call takes; past it the call fails (`max_turns`) and the caller escalates. */
export const MAX_TURNS = 30;

export type JudgeTool = { description: string; parameters: Record<string, unknown>; run: (args: Record<string, unknown>) => string };

export type JudgeRoles = { billing: "metered" | "plan"; roles: Record<string, { model: string; effort?: string }> };

/** The provider's roles, from the gateway (once per review). Throws when the gateway doesn't answer: a review that can't name its models can't run. */
export async function judgeRoles(url: string, cred: string, fetchFn: typeof fetch = fetch): Promise<JudgeRoles> {
  const res = await fetchFn(`${url.replace(/\/$/, "")}/provider`, { headers: { authorization: `Bearer ${cred}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`the provider's roles: the gateway answered ${res.status}`);
  const j = (await res.json()) as Partial<JudgeRoles>;
  if (!j?.roles || (j.billing !== "metered" && j.billing !== "plan")) throw new Error("the provider's roles: the gateway's answer isn't {billing, roles}");
  return { billing: j.billing, roles: j.roles };
}

const FAMILIES: [string, RegExp][] = [["openai", /openai|gpt/i], ["deepseek", /deepseek/i], ["anthropic", /anthropic|claude|opus|sonnet|haiku/i], ["zai", /z-ai|glm/i]];
// An id outside those is its vendor prefix (`google/gemini-…`), so two models of one vendor are one family.
const familyOf = (id: string) => {
  const vendor = id.replace(/^(?:openrouter\/)?~?/, "").split("/");
  return FAMILIES.find(([, re]) => re.test(id))?.[0] ?? (vendor.length > 1 ? vendor[0]! : id);
};
const ids = (r: JudgeRoles, ...roles: string[]) => [...new Set(roles.flatMap((x) => (r.roles[x]?.model ? [r.roles[x]!.model] : [])))];

/** The models to ask, in order. Metered (OpenRouter): the checker then the default, minus the author's own family (never its own, even as fallback); the advisor and chat picks follow so a review that would have no model of its own (the kernel then fails open) still gets an independent one. On a plan there is one family: the checker alone, and the verdict says so (`samePlan`). */
export const judgeModels = (r: JudgeRoles, authorModel = "") =>
  r.billing === "plan" ? ids(r, "checker") : ids(r, "checker", "default", "advisor", "chat").filter((m) => familyOf(m) !== familyOf(String(authorModel)));
export const samePlan = (r: JudgeRoles) => r.billing === "plan";

/** A second opinion's models: never the author's family nor the first judge's. Metered only (chat pick, default, checker); a plan has none. */
export const secondModels = (r: JudgeRoles, authorModel = "", first = "") =>
  r.billing === "plan" ? [] : ids(r, "chat", "default", "checker").filter((m) => ![authorModel, first].some((x) => x && familyOf(m) === familyOf(x)));

/** For callers that go straight to OpenRouter (the evals): ZDR providers only, as the gateway sends it. */
export const zdrFetch: typeof fetch = (url, init) => fetch(url, { ...init, body: init?.body ? JSON.stringify({ ...JSON.parse(String(init.body)), provider: { zdr: true } }) : init?.body });

/** One schema-bound model call over the Responses reader -> { content, refusal, usage, turns }. With `tools` (read-only) the model may call them first, answered by code (the caller fences results), at most MAX_TURNS rounds. `url` is the API base: services pass the gateway's and the kernel-minted token; an eval passes OpenRouter's, its key and `retry`. A plan limit is never retried. */
export function judgeAsk(cred: string, { url, schema, effort = "high", timeoutMs = 600_000, fetchFn, retry, onProgress = () => {} }: {
  url: string; schema: object; effort?: string; timeoutMs?: number; fetchFn?: typeof fetch; retry?: boolean;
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
