import { createHash } from "node:crypto";
import { z } from "zod";
import { OpenRouterModels, openRouterModel } from "../prices.ts";
import { typedErrorStatus } from "../stream.ts";
import type { CatalogModel, Classified, GenerationRecord, Picks, Provider, RequestBody, SecretPort } from "../types.ts";

export const OPENROUTER = "https://openrouter.ai/api/v1";
/** The vault secret holding the pasted OpenRouter key. */
export const OPENROUTER_KEY = "openrouter_key";
/** The one OpenRouter routing every call carries: zero data retention. */
export const ZDR_ROUTING: Readonly<{ zdr: true }> = Object.freeze({ zdr: true });
// OpenRouter's hosted search (its `openrouter:web_search` server tool, billed per search on the generation), on Exa, a
// few results and at most two searches a call, so one `web.search` stays a few cents.
const OPENROUTER_WEB_SEARCH = Object.freeze({ type: "openrouter:web_search", parameters: Object.freeze({ engine: "exa", max_results: 5, max_uses: 2 }) });
/** An estimate of one call's searches (Exa at $4 per 1,000 results, 5 results, 2 searches): what a box call's reservation adds. */
export const OPENROUTER_WEB_SEARCH_USD = (OPENROUTER_WEB_SEARCH.parameters.max_uses * OPENROUTER_WEB_SEARCH.parameters.max_results * 4) / 1000;
/** An estimate of the input the searches' results add to the call: a reservation only, the true-up settles the real cost. */
export const OPENROUTER_WEB_SEARCH_TOKENS = OPENROUTER_WEB_SEARCH.parameters.max_uses * OPENROUTER_WEB_SEARCH.parameters.max_results * 2000;
export const OPENROUTER_PICKS: Picks = {
  default: { model: "~deepseek/deepseek-flash-latest", effort: "high" },
  checker: { model: "~openai/gpt-luna-latest", effort: "" },
  advisor: { model: "amazon/ergo-1.0", effort: "medium" },
  vision: { model: "~moonshotai/kimi-pro-latest", effort: "high" },
  chat: { model: "~z-ai/glm-flash-latest", effort: "high" },
};

/** Whether a body marks its own cache breakpoints: any `cache_control` holding an object with a string `type`. */
function marksCache(body: unknown): boolean {
  // An explicit stack: a deeply nested body must not throw between the reservation and its settlement.
  const pending: unknown[] = [body];
  while (pending.length) {
    const v = pending.pop();
    if (!v || typeof v !== "object") continue;
    if (Array.isArray(v)) {
      pending.push(...v);
      continue;
    }
    for (const [k, x] of Object.entries(v)) {
      if (k === "cache_control" && x && typeof x === "object" && "type" in x && typeof x.type === "string") return true;
      if (x && typeof x === "object") pending.push(x);
    }
  }
  return false;
}

// A 402 about one request, not the key: it asks for more output than the remaining credit buys.
const ONE_REQUEST = /requires more credits|fewer max_tokens|can only afford/i;
// The key's own words for being spent (OpenRouter answers a key limit 402 or 403 depending on the limit).
const KEY_SPENT = /insufficient credits|key limit exceeded|credit limit|out of credits/i;
// A 404 that says the model has no usable route (zero data retention, or an empty allow-list), not a missing path.
const NO_ROUTE = /no endpoints? found|no allowed providers|data policy|zero data retention/i;
const ErrorFields = z.looseObject({
  message: z.unknown().optional(),
  reset_at: z.unknown().optional(),
  metadata: z.looseObject({ limit_source: z.unknown().optional() }).nullish(),
  code: z.unknown().optional(),
  type: z.unknown().optional(),
  error_type: z.unknown().optional(),
  param: z.unknown().optional(),
});
const ErrorBody = z.looseObject({
  type: z.unknown().optional(),
  error: ErrorFields.optional(),
  response: z.looseObject({ error: ErrorFields.optional() }).optional(),
});

/** An OpenRouter refusal (an HTTP answer's body, or an in-band error event's data, which rides a 200) → its kind. */
function classifyOpenRouter(status: number, text: string): Classified {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = {};
  }
  const body = ErrorBody.safeParse(raw);
  const top = ErrorFields.safeParse(raw);
  const e = (body.success ? (body.data.error ?? body.data.response?.error) : undefined) ?? (top.success ? top.data : {});
  const code = Number(e.code);
  const at = Number.isFinite(code) && code >= 400 ? code : typedErrorStatus(e.type) ?? typedErrorStatus(e.error_type) ?? status;
  const said = typeof e.message === "string" ? e.message.trim().slice(0, 300) : "";
  const message = said || `OpenRouter answered ${at}`;
  // The key's room frees as its own calls end; credit does not come back by waiting.
  if (e.metadata?.limit_source === "openrouter_in_flight_budget") return { kind: "transient", message };
  // Credit that cannot buy this request's output bound: waiting does not change the request, and a smaller one could run.
  if (ONE_REQUEST.test(said)) return { kind: "request", message };
  if (at === 402 || KEY_SPENT.test(said)) {
    return { kind: "quota", message: said || "the key has no credit left", ...(typeof e.reset_at === "string" ? { resetAt: e.reset_at } : {}) };
  }
  if (at === 401) return { kind: "auth", message };
  // A rate limit by status, or by its code in a stream's failure event (`rate_limit_exceeded`, which rides a 200).
  if (at === 429 || e.code === "rate_limit_exceeded") return { kind: "transient", message };
  // The model has no route this account may use now (no zero-data-retention endpoint, none allowed): asking again changes nothing.
  if (at === 404 && NO_ROUTE.test(said)) return { kind: "model_unavailable", message };
  if (at < 400 || at === 408 || at >= 500) return { kind: "transient", message };
  return { kind: "request", message: typeof e.param === "string" ? `${message} (param ${e.param})` : message };
}

const Generation = z.looseObject({ data: z.looseObject({ total_cost: z.number().optional() }).optional() });
const ProviderList = z.looseObject({ data: z.array(z.looseObject({ name: z.string(), slug: z.string().min(1).max(200) })) });
const ServedBy = z.looseObject({ data: z.looseObject({ provider_name: z.string().min(1).max(200) }) });

/**
 * The upstream that served a generation, as the slug OpenRouter's `provider.ignore` takes (its Responses answers carry none;
 * its generation record gives a display name, which its provider list maps to the slug).
 * Its record appears a few seconds after the answer ends, so a missing one is asked again until `deadlineMs` passes or
 * `signal` aborts; undefined when it never says.
 */
export async function servedBy(o: { upstream: string; key: string; generation: string; deadlineMs?: number; waitMs?: number; signal?: AbortSignal }): Promise<string | undefined> {
  const signal = AbortSignal.any([AbortSignal.timeout(o.deadlineMs ?? 15_000), ...(o.signal ? [o.signal] : [])]);
  for (let first = true; !signal.aborted; first = false) {
    if (!first) await Bun.sleep(o.waitMs ?? 1000);
    if (signal.aborted) break;
    const res = await fetch(`${o.upstream}/generation?id=${encodeURIComponent(o.generation)}`, { headers: { authorization: `Bearer ${o.key}` }, signal }).catch(() => undefined);
    if (!res || res.status === 404) continue;
    if (!res.ok) return undefined;
    const g = ServedBy.safeParse(await res.json().catch(() => undefined));
    if (!g.success) return undefined;
    const list = await fetch(`${o.upstream}/providers`, { headers: { authorization: `Bearer ${o.key}` }, signal }).catch(() => undefined);
    const known = list?.ok ? ProviderList.safeParse(await list.json().catch(() => undefined)) : undefined;
    return known?.success ? known.data.data.find((p) => p.name === g.data.data.provider_name)?.slug : undefined;
  }
  return undefined;
}

export function createOpenRouter(o: { secret: SecretPort; upstream?: string }): Provider {
  const upstream = o.upstream ?? OPENROUTER;
  const key = () => o.secret.secret(OPENROUTER_KEY) ?? "";
  // OpenRouter answers 404 for an id it never billed (a refused or rate-limited call that still named one).
  const generation = async (gen: string): Promise<GenerationRecord | undefined> => {
    const k = key();
    if (!k) return undefined;
    const res = await fetch(`${upstream}/generation?id=${encodeURIComponent(gen)}`, {
      headers: { authorization: `Bearer ${k}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return "absent";
    if (!res.ok) return undefined;
    const g = Generation.safeParse(await res.json());
    const cost = g.success ? g.data.data?.total_cost : undefined;
    return cost === undefined ? undefined : { cost };
  };
  return {
    id: "openrouter",
    terms: "Zero data retention on every call.",
    key: { secret: OPENROUTER_KEY },
    boundsOutput: true,
    // The account a list and what was learned about its models belong to: a digest of the key, never the key.
    catalogKey: () => {
      const k = key();
      return k ? createHash("sha256").update(k).digest("hex").slice(0, 12) : "";
    },
    picks: () => OPENROUTER_PICKS,
    async prices(): Promise<CatalogModel[]> {
      const res = await fetch(`${upstream}/models`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`OpenRouter's models list answered ${res.status}`);
      const list = OpenRouterModels.parse(await res.json());
      return list.data.map(openRouterModel).filter((m): m is CatalogModel => m !== undefined);
    },
    send(body: RequestBody, x) {
      const model = String(body["model"]);
      // ZDR is written last, so nothing in the body can unset it.
      const b: RequestBody = { ...body, provider: ZDR_ROUTING };
      if (Array.isArray(b["tools"])) b["tools"] = b["tools"].map((t: unknown) => (t && typeof t === "object" && "type" in t && t.type === "web_search" ? OPENROUTER_WEB_SEARCH : t));
      // Anthropic caches only at explicit breakpoints; a body marking its own is left alone (one more passes the limit of 4).
      if (/^~?anthropic\//.test(model) && !marksCache(b)) b["cache_control"] = { type: "ephemeral" };
      // OpenRouter keeps its prompt cache per upstream host: one session id keeps one agent on one host. Not for its router
      // models, where a session would pin the model one task picked.
      const sticky: Record<string, string> = x.affinity && !model.startsWith("openrouter/") ? { "x-session-id": `aidenhq:${x.affinity}`.slice(0, 256) } : {};
      return fetch(`${upstream}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream", ...sticky, authorization: `Bearer ${key()}` },
        body: JSON.stringify(b),
        signal: x.signal,
      });
    },
    embed(model, texts, x) {
      return fetch(`${upstream}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key()}` },
        body: JSON.stringify({ model, input: texts, provider: ZDR_ROUTING }),
        signal: x.signal,
      });
    },
    generation,
    async trueUp(gen) {
      const r = await generation(gen);
      return r === undefined || r === "absent" ? undefined : r.cost;
    },
    classify: classifyOpenRouter,
  };
}
