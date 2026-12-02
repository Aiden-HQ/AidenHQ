// OpenRouter as the gateway's provider (kernel/src/gateway/providers.ts Adapter): every route, priced from OpenRouter's own
// models list (prices.ts), zero data retention forced on every call, an Anthropic model's cache breakpoint, and a cut-off
// call's true-up from OpenRouter's record of its generation. Its errors keep the gateway's own retry and cooldown (classify
// names none), so an OpenRouter install is never paused.
import type { Adapter, AdapterDeps } from "../../../kernel/src/gateway/providers.ts";
import { ProviderError, type Picks, type Route } from "../../../kernel/sdk/src/provider.ts";
import { createPrices } from "./prices.ts";

export const UPSTREAM = "https://openrouter.ai/api/v1";
// One upstream answers DeepSeek Flash's tool calls with `arguments: {}` often enough to break every parameterized tool
// (49 of 60 sampled empty calls came from it; 0 of 60 normal ones): never route a call there. OpenRouter takes the list in
// the same `provider` object as `zdr`.
export const IGNORED_UPSTREAMS = ["sail-research"];
export const PICKS: Picks = {
  default: { model: "~deepseek/deepseek-flash-latest", effort: "" },
  checker: { model: "~openai/gpt-luna-latest", effort: "" },
  advisor: { model: "~openai/gpt-sol-latest", effort: "" },
  chat: { model: "~z-ai/glm-flash-latest", effort: "" },
};

// Any `cache_control` key holding an object (a tool schema's property of that name holds a schema, but is rarely a caller's). Walked with an
// explicit stack: a deeply nested body must not throw between the spend reservation and its settlement.
export const marksCache = (body: unknown): boolean => {
  const pending = [body];
  while (pending.length) {
    const v = pending.pop();
    if (!v || typeof v !== "object") continue;
    if (Array.isArray(v)) { for (const x of v) pending.push(x); continue; }
    for (const [k, x] of Object.entries(v)) {
      if (k === "cache_control" && !!x && typeof x === "object" && typeof (x as { type?: unknown }).type === "string") return true;
      if (x && typeof x === "object") pending.push(x);
    }
  }
  return false;
};

export function createAdapter(deps: Pick<AdapterDeps, "secret" | "log" | "now" | "env">, o: { upstream?: string; modelsUrl?: string; embeddingModelsUrl?: string; priceRetryMs?: number[] } = {}): Adapter {
  const upstream = o.upstream ?? deps.env("AIDENHQ_GATEWAY_UPSTREAM", UPSTREAM);
  const retry = o.priceRetryMs ? { retryMs: o.priceRetryMs } : {};
  const prices = createPrices({ url: o.modelsUrl ?? `${upstream}/models`, now: deps.now, log: deps.log, ...retry });
  // Embedding models are listed apart (OpenRouter's /embeddings/models): their own catalog, read only by embedding calls.
  const embeddingPrices = createPrices({ url: o.embeddingModelsUrl ?? `${upstream}/embeddings/models`, now: deps.now, log: deps.log, ...retry });
  const key = () => deps.secret("openrouter_key");
  const post = (route: Route, body: Record<string, unknown>, signal: AbortSignal, headers: Record<string, string> = {}) =>
    fetch(`${upstream}/${route}`, { method: "POST", headers: { "content-type": "application/json", ...headers, authorization: `Bearer ${key()}` }, body: JSON.stringify(body), signal });
  return {
    id: "openrouter",
    billing: "metered",
    engine: "codex-openrouter",
    routes: ["responses", "chat/completions", "messages", "embeddings"],
    unready: () => (key() ? undefined : "the gateway has no OpenRouter key"),
    catalog: () => prices.catalog(),
    price: (route, ids) => (route === "embeddings" ? embeddingPrices : prices).lookup(ids),
    suggest: () => PICKS,
    invoke(route, body, { signal, headers, affinity }) {
      const caller = body.provider && typeof body.provider === "object" ? (body.provider as { ignore?: unknown }) : {};
      const ignore = [...new Set([...(Array.isArray(caller.ignore) ? caller.ignore : []), ...IGNORED_UPSTREAMS])];
      const b: Record<string, unknown> = { ...body, provider: { ...caller, ignore, zdr: true } };
      // Anthropic caches only at explicit breakpoints. OpenRouter's top-level cache_control caches the whole stable prefix on all three routes
      // (a per-block one on a Responses input_text is not carried). A body that marks its own breakpoints (Claude Code sends up to Anthropic's 4)
      // is left alone: one more would pass the limit.
      if (route !== "embeddings" && /^~?anthropic\//.test(String(b.model)) && !marksCache(b)) b.cache_control = { type: "ephemeral" };
      // OpenRouter keeps its prompt cache per upstream host and picks a host at random for a conversation it has not seen; Codex's
      // prompt_cache_key is new for every task, so each run's first call missed. A session id keeps one caller on one host (an hour past
      // its last call). Not for OpenRouter's router models (a session pins the model one task picked) or a caller's own session id.
      const sticky: Record<string, string> = affinity && route !== "embeddings" && !String(b.model).startsWith("openrouter/") && b.session_id === undefined && !Object.keys(headers).some((h) => h.toLowerCase() === "x-session-id")
        ? { "x-session-id": `aidenhq:${affinity}`.slice(0, 256) } : {};
      return post(route, b, signal, { ...headers, ...sticky });
    },
    classify: () => undefined,
    async probe(model) {
      try {
        const r = await post("responses", { model, input: "Say OK.", max_output_tokens: 16, provider: { zdr: true } }, AbortSignal.timeout(30_000));
        if (r.ok) return true;
        return new ProviderError(r.status === 401 ? "auth" : r.status === 402 ? "quota" : "unavailable", `OpenRouter answered ${r.status}`, { status: r.status });
      } catch (e) {
        return new ProviderError("unavailable", `OpenRouter unreachable (${(e as Error).message})`);
      }
    },
    async trueUp(gen) {
      const k = key();
      if (!k) return undefined;
      const res = await fetch(`${upstream}/generation?id=${encodeURIComponent(gen)}`, { headers: { authorization: `Bearer ${k}` }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return undefined;
      const g = ((await res.json()) as { data?: Record<string, unknown> }).data ?? {};
      if (typeof g.total_cost !== "number") return undefined;
      const n = (f: string) => (Number.isFinite(Number(g[f])) ? Number(g[f]) : 0);
      const cached = n("native_tokens_cached");
      return { model: String(g.model ?? "").slice(0, 120) || "unknown", input: Math.max(0, n("native_tokens_prompt") - cached), cached, output: n("native_tokens_completion"), costUsd: g.total_cost };
    },
    close() { prices.close(); embeddingPrices.close(); },
  };
}
