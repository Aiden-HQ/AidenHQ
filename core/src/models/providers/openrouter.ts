import { createHash } from "node:crypto";
import { z } from "zod";
import { refusalStatus, spent } from "../outcome.ts";
import { MAX_OUTPUT, MIN_OUTPUT } from "../prices.ts";
import { privateEndpoints } from "./openrouter-private.ts";
import type { CatalogModel, Classified, GenerationRecord, Picks, Provider, RequestBody, SecretPort } from "../types.ts";

export const OPENROUTER = "https://openrouter.ai/api/v1";
/** The vault secret holding the pasted OpenRouter key. */
export const OPENROUTER_KEY = "openrouter_key";
/** The one OpenRouter routing every call carries: zero data retention. */
export const ZDR_ROUTING: Readonly<{ zdr: true }> = Object.freeze({ zdr: true });
/** The same, for a call pinned to the hosts that keep nothing at all (openrouter-private.ts). */
export const pinnedRouting = (only: readonly string[]) => ({ ...ZDR_ROUTING, only });
// OpenRouter's hosted search (its `openrouter:web_search` server tool, billed per search on the generation), on Exa, a
// few results and at most two searches a call, so one `web.search` stays a few cents.
const OPENROUTER_WEB_SEARCH = Object.freeze({ type: "openrouter:web_search", parameters: Object.freeze({ engine: "exa", max_results: 5, max_uses: 2 }) });
/** An estimate of one call's searches (Exa at $4 per 1,000 results, 5 results, 2 searches): what a box call's reservation adds. */
export const OPENROUTER_WEB_SEARCH_USD = (OPENROUTER_WEB_SEARCH.parameters.max_uses * OPENROUTER_WEB_SEARCH.parameters.max_results * 4) / 1000;
/** An estimate of the input the searches' results add to the call: a reservation only, the true-up settles the real cost. */
export const OPENROUTER_WEB_SEARCH_TOKENS = OPENROUTER_WEB_SEARCH.parameters.max_uses * OPENROUTER_WEB_SEARCH.parameters.max_results * 2000;
export const OPENROUTER_PICKS: Picks = {
  default: { model: "~deepseek/deepseek-flash-latest", effort: "high" },
  checker: { model: "~openai/gpt-terra-latest", effort: "medium" },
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
// The output tokens that 402 says the remaining credit does buy.
const AFFORDS = /can only afford (\d+)/i;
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

const perM = (v: unknown) => {
  const n = Number(v);
  // A router's -1 and a missing field aren't prices.
  return v !== undefined && v !== null && v !== "" && Number.isFinite(n) && n >= 0 ? n * 1e6 : undefined;
};
const Tier = z.record(z.string(), z.unknown());
const Entry = z.looseObject({
  id: z.string(),
  name: z.unknown().optional(),
  created: z.unknown().optional(),
  supported_parameters: z.unknown().optional(),
  reasoning: z.unknown().optional(),
  alias_target: z.looseObject({ slug: z.string() }).nullish().catch(undefined),
  context_length: z.unknown().optional(),
  pricing: z.looseObject({ overrides: z.array(Tier).optional() }).optional(),
  top_provider: z.looseObject({ max_completion_tokens: z.unknown().optional() }).nullish(),
  architecture: z.looseObject({ input_modalities: z.unknown().optional(), output_modalities: z.unknown().optional() }).nullish(),
});
const OpenRouterModels = z.looseObject({ data: z.array(z.unknown()) });
const ZdrEndpoint = z.looseObject({
  model_id: z.string(),
  safety_retention: z.boolean().optional(),
  max_completion_tokens: z.unknown().optional(),
});
const ZdrEndpoints = z.looseObject({ data: z.array(z.unknown()) });

/** The highest output ceiling any zero-data-retention endpoint of each model accepts, by model id; empty when the list can't be read. */
async function zdrCeilings(upstream: string): Promise<Map<string, number>> {
  const ceilings = new Map<string, number>();
  try {
    const res = await fetch(`${upstream}/endpoints/zdr`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return ceilings;
    const list = ZdrEndpoints.safeParse(await res.json());
    if (!list.success) return ceilings;
    for (const raw of list.data.data) {
      const e = ZdrEndpoint.safeParse(raw);
      if (!e.success || e.data.safety_retention !== false) continue;
      const tokens = Number(e.data.max_completion_tokens);
      if (!Number.isFinite(tokens) || tokens <= 0) continue;
      ceilings.set(e.data.model_id, Math.max(ceilings.get(e.data.model_id) ?? 0, tokens));
    }
  } catch {
    // ignore: an unreadable endpoint list drops its ceilings, so each model keeps its top_provider figure
  }
  return ceilings;
}

/** One OpenRouter `/models` entry as a catalog row, priced at its dearest tier (a long prompt's override, a cache write as input). */
function openRouterModel(raw: unknown, ceilings: ReadonlyMap<string, number>): CatalogModel | undefined {
  const p = Entry.safeParse(raw);
  if (!p.success) return undefined;
  const e = p.data;
  // A `:batch` model answers only the batch endpoint.
  if (e.id.endsWith(":batch")) return undefined;
  const modes = (v: unknown) => (Array.isArray(v) ? v : ["text"]);
  if (!modes(e.architecture?.input_modalities).includes("text") || !modes(e.architecture?.output_modalities).includes("text")) return undefined;
  const base = e.pricing ?? {};
  const prompt = perM(base["prompt"]);
  const completion = perM(base["completion"]);
  if (prompt === undefined || completion === undefined) return undefined;
  const tiers = [base, ...(e.pricing?.overrides ?? [])];
  const most = (keys: string[]) => Math.max(0, ...tiers.flatMap((t) => keys.map((k) => perM(t[k]) ?? 0)));
  // An explicit cache-read price of 0 is a price, not a missing one.
  const reads = tiers.map((t) => perM(t["input_cache_read"])).filter((n): n is number => n !== undefined);
  // An alias's moving id is not in the endpoint list: take the ceiling of the model it stands for there.
  const routed = ceilings.get(e.alias_target?.slug ?? e.id);
  const ceiling = routed ?? (Number(e.top_provider?.max_completion_tokens) || Number(e.context_length) || MAX_OUTPUT);
  const supports = Array.isArray(e.supported_parameters) ? e.supported_parameters : undefined;
  const reasoning = z.looseObject({ mandatory: z.unknown().optional(), supported_efforts: z.unknown().optional() }).safeParse(e.reasoning);
  const efforts = reasoning.success && Array.isArray(reasoning.data.supported_efforts) ? reasoning.data.supported_efforts.filter((v): v is string => typeof v === "string") : undefined;
  const context = Number(e.context_length);
  const created = Number(e.created);
  return {
    id: e.id,
    in: most(["prompt", "input_cache_write", "input_cache_write_1h"]),
    cachedIn: reads.length ? Math.max(...reads) : prompt,
    out: most(["completion"]),
    output: Math.min(MAX_OUTPUT, Math.max(1, Math.floor(ceiling))),
    ...(typeof e.name === "string" && e.name ? { name: e.name } : {}),
    ...(Number.isFinite(context) && context > 0 ? { context } : {}),
    ...(Number.isFinite(created) && created > 0 && created < 8.64e12 / 1000 ? { created } : {}),
    ...(supports ? { tools: supports.includes("tools"), reasoning: supports.includes("reasoning") } : {}),
    ...(reasoning.success && reasoning.data.mandatory === true ? { reasoningMandatory: true } : {}),
    ...(efforts?.length ? { reasoningEfforts: efforts } : {}),
    ...(e.alias_target ? { alias: e.alias_target.slug } : {}),
  };
}


/**
 * The status an Anthropic Messages error class stands for (OpenRouter's errors reference): the Messages skin reports a
 * failure as Anthropic-native `error.type` strings, with the canonical `error_type` beside them, not a numeric code.
 */
const MESSAGES_STATUS: Record<string, number> = {
  authentication_error: 401, authentication: 401,
  permission_error: 403, permission_denied: 403,
  billing_error: 402, payment_required: 402,
  not_found_error: 404, not_found: 404, image_not_found: 404,
  rate_limit_error: 429, rate_limit_exceeded: 429,
  overloaded_error: 503, provider_overloaded: 503, timeout: 504,
  invalid_request_error: 400, invalid_request: 400, invalid_prompt: 400, context_length_exceeded: 400,
  precondition_failed: 412, payload_too_large: 413, unprocessable: 422,
  refusal: 403, content_policy_violation: 403,
  api_error: 502, server: 500, provider_unavailable: 502, unmapped: 500,
};
const typedErrorStatus = (v: unknown): number | undefined => (typeof v === "string" ? MESSAGES_STATUS[v] : undefined);

const Code = z.union([z.number(), z.string()]).optional();
const ErrorCode = z.looseObject({ code: Code, type: z.unknown().optional(), error_type: z.unknown().optional() });
const Failed = z.looseObject({
  code: Code,
  error: ErrorCode.nullish().catch(undefined),
  response: z.looseObject({
    error: ErrorCode.nullish().catch(undefined),
    error_type: z.unknown().optional(),
    usage: z.unknown().optional(),
  }).optional().catch(undefined),
});
/**
 * Whether a stream's failure event is the vendor refusing the call it never ran: an error with a refusal status (an
 * upstream's rate limit, no credit, a bad request) and no usage reported. A 5xx, a timeout or a code that isn't a status
 * may follow billed work.
 */
function refusedInBand(data: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const f = Failed.safeParse(raw);
  if (!f.success) return false;
  if (spent(f.data.response?.usage)) return false;
  const status = Number(f.data.error?.code ?? f.data.response?.error?.code ?? f.data.code);
  const typed = typedErrorStatus(f.data.error?.type) ?? typedErrorStatus(f.data.error?.error_type) ?? typedErrorStatus(f.data.response?.error_type);
  return refusalStatus(Number.isFinite(status) ? status : typed ?? NaN);
}

/** An OpenRouter refusal (an HTTP answer's body, or an in-band error event's data, which rides a 200) → its kind. */
function classifyOpenRouter(status: number, text: string): Classified {
  return { ...readOpenRouter(status, text), refused: refusedInBand(text) };
}

function readOpenRouter(status: number, text: string): Classified {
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
  // Under the least bound a call is ever given, none can: the key is out of credit.
  const affordable = Number(AFFORDS.exec(said)?.[1] ?? NaN);
  if (ONE_REQUEST.test(said) && !(affordable < MIN_OUTPUT)) return { kind: "request", message, ...(affordable ? { affordable } : {}) };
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
  const endpoints = privateEndpoints(upstream);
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
      const ceilings = zdrCeilings(upstream);
      const res = await fetch(`${upstream}/models`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`OpenRouter's models list answered ${res.status}`);
      const list = OpenRouterModels.parse(await res.json());
      const byModel = await ceilings;
      return list.data.map((m) => openRouterModel(m, byModel)).filter((m): m is CatalogModel => m !== undefined);
    },
    async privateHosts(model, signal) {
      if (!key()) return { why: "no OpenRouter key is saved, and only OpenRouter can promise that nothing is kept" };
      const only = (await endpoints(model, signal)).map((e) => e.tag);
      return only.length ? { only } : { why: `no host of ${model.slice(0, 120)} promises to keep nothing` };
    },
    send(body: RequestBody, x) {
      const model = String(body["model"]);
      // ZDR is written last, so nothing in the body can unset it.
      const b: RequestBody = { ...body, provider: x.only ? pinnedRouting(x.only) : ZDR_ROUTING };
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
    classify: classifyOpenRouter,
  };
}
