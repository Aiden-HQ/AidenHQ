// ChatGPT (Sign in with ChatGPT) as the gateway's provider (kernel/src/gateway/providers.ts Adapter): only POST /v1/responses
// (store:false, stream:true, done at response.completed) with the plan's token, the catalog from GET /v1/models. This is the
// only code that reads or refreshes the token set (tokens.ts). Calls are billed to the plan: prices.ts is an estimate.
import type { Adapter, AdapterDeps } from "../../../kernel/src/gateway/providers.ts";
import { ProviderError, type CatalogModel, type Picks, type Route } from "../../../kernel/sdk/src/provider.ts";
import { errorKind } from "../../../kernel/sdk/src/responses.ts";
import { priceOf } from "./prices.ts";
import { RESOURCE, RefreshError, read, refresh, usable, type Opts, type Store } from "./tokens.ts";

/** Fields the preview rejects, plus the gateway's and OpenRouter's own (provider, cache_control, usage). */
const STRIP = ["background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "multi_agent", "prompt", "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation", "user", "previous_response_id", "provider", "cache_control", "usage", "service_tier"];
const CATALOG_MS = 300_000;
const SKEW_MS = 120_000;

const json = (status: number, code: string, message: string) => new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json" } });

/** `gpt-6.1-sol` → [6, 1]; a model that isn't a family's numbered release → undefined. */
const version = (id: string, family: string) => { const m = new RegExp(`^gpt-(\\d+(?:\\.\\d+)*)-${family}$`).exec(id); return m ? m[1]!.split(".").map(Number) : undefined; };
const newer = (a: number[], b: number[]) => { for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0); return 0; };
const newest = (ids: string[], family: string) => ids.filter((i) => version(i, family)).sort((x, y) => newer(version(y, family)!, version(x, family)!))[0];

export function createAdapter(deps: Pick<AdapterDeps, "secret" | "saveSecret" | "log" | "now" | "env">, o: Opts = {}): Adapter {
  const s: Store = deps;
  const api = o.apiBase ?? RESOURCE;
  const f = o.fetch ?? fetch;
  let cached: { at: number; list: CatalogModel[] } | undefined;

  /** A live access token: refreshed before it expires. */
  async function access(): Promise<string> {
    const t = read(s);
    if (!usable(t)) throw new RefreshError(true, "not signed in to ChatGPT");
    return t.expires_at - deps.now() > SKEW_MS ? t.access_token : (await refresh(s, o, t.access_token)).access_token;
  }
  /** The request with the plan token; a 401 refreshes once and tries again. A login that ended answers as `auth`, a refresh that failed in passing as `unavailable`. */
  async function send(method: "GET" | "POST", path: string, body: string | undefined, signal: AbortSignal): Promise<Response> {
    let token: string;
    try { token = await access(); } catch (e) { return failure(e); }
    const go = (t: string) => f(`${api}${path}`, { method, headers: { authorization: `Bearer ${t}`, ...(body ? { "content-type": "application/json", accept: "text/event-stream" } : {}) }, ...(body ? { body } : {}), signal });
    let res = await go(token);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      try { token = (await refresh(s, o, token)).access_token; } catch (e) { return failure(e); }
      res = await go(token);
    }
    return res;
  }
  const failure = (e: unknown) => e instanceof RefreshError && !e.terminal ? json(503, "subscription_sharing_user_unavailable", e.message) : json(401, "subscription_sharing_invalid_user", e instanceof Error ? e.message : String(e));

  const a: Adapter = {
    id: "chatgpt",
    billing: "plan",
    engine: "codex-openrouter",
    routes: ["responses"],
    concurrency: { max: 4, interactive: 1 },
    manageUrl: "https://chatgpt.com/#settings/Usage",
    unready: () => (usable(read(s)) ? undefined : "ChatGPT isn't signed in"),
    async catalog() {
      if (cached && deps.now() - cached.at < CATALOG_MS) return cached.list;
      try {
        const res = await send("GET", "/models", undefined, AbortSignal.timeout(20_000));
        if (!res.ok) throw new Error(`the models list answered ${res.status}`);
        const rows = ((await res.json()) as { models?: Record<string, unknown>[] }).models ?? [];
        const list = rows.filter((m) => m.visibility === "list" && typeof m.slug === "string").map((m): CatalogModel => {
          const id = m.slug as string, p = priceOf(id);
          const context = Number(m.context_window ?? m.max_context_window) || 272_000;
          return { id, name: typeof m.display_name === "string" && m.display_name ? m.display_name : id, provider: "openai", created: 0, context, output: p.max_output, in: p.in, cached_in: p.cached_in, out: p.out, tools: true, reasoning: true };
        });
        cached = { at: deps.now(), list };
        return list;
      } catch (e) {
        deps.log("chatgpt catalog failed", { err: String((e as Error).message).slice(0, 200) });
        return cached?.list ?? [];
      }
    },
    async price(_route: Route, ids) { return { prices: ids.map(priceOf) }; },
    suggest(c): Picks {
      const ids = c.map((m) => m.id);
      const luna = newest(ids, "luna") ?? (ids.includes("gpt-6-luna") || !ids.length ? "gpt-6-luna" : ids[0]!);
      const sol = newest(ids, "sol");
      const pro = read(s)?.plan === "pro";
      return { default: { model: pro && sol ? sol : luna, effort: "" }, checker: { model: luna, effort: "" }, advisor: { model: sol ?? luna, effort: "high" } };
    },
    async invoke(route, body, { signal }) {
      if (route !== "responses") return json(400, "unsupported", `ChatGPT serves only the Responses route, not ${route}`);
      const b: Record<string, unknown> = { ...body };
      for (const k of STRIP) delete b[k];
      // An explicit system message is rejected; a developer message says the same.
      if (Array.isArray(b.input)) b.input = b.input.map((i) => (i && typeof i === "object" && (i as { role?: unknown }).role === "system" ? { ...i, role: "developer" } : i));
      b.store = false;
      b.stream = true;
      return send("POST", "/responses", JSON.stringify(b), signal);
    },
    classify(status, text) {
      let j: { error?: { code?: unknown; message?: unknown; param?: unknown }; response?: { error?: { code?: unknown; message?: unknown; param?: unknown } } } = {};
      try { j = JSON.parse(text); } catch {}
      const e = j.error ?? j.response?.error ?? {};
      const kind = errorKind(String(e.code ?? ""));
      const message = String(e.message ?? (text.slice(0, 200) || `ChatGPT answered ${status}`)).slice(0, 500);
      if (kind) return new ProviderError(kind, message, { status, ...(typeof e.param === "string" ? { param: e.param } : {}) });
      if (status === 401) return new ProviderError("auth", message, { status });
      if (status === 403) return new ProviderError("ineligible", message, { status });
      if (status === 503) return new ProviderError("unavailable", message, { status });
      return undefined;
    },
    async probe(model) {
      // The preview rejects max_output_tokens, so the probe is a short prompt read to response.completed.
      try {
        const res = await a.invoke("responses", { model, input: "Say OK." }, { signal: AbortSignal.timeout(60_000), headers: {} });
        const text = await res.text();
        if (!res.ok) return a.classify(res.status, text) ?? new ProviderError("unavailable", `ChatGPT answered ${res.status}`, { status: res.status });
        if (/"type"\s*:\s*"response\.completed"/.test(text)) return true;
        const failed = /data:\s*(\{[^\n]*"type"\s*:\s*"(?:response\.failed|error)"[^\n]*\})/.exec(text)?.[1];
        return (failed && a.classify(res.status, failed)) || new ProviderError("unavailable", "ChatGPT's answer ended before response.completed");
      } catch (e) {
        return new ProviderError("unavailable", `ChatGPT unreachable (${(e as Error).message})`);
      }
    },
  };
  return a;
}
