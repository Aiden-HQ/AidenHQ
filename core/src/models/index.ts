import { z } from "zod";
import { COLD_PRICE, MIN_OUTPUT, createPriceCache, type PriceCache } from "./prices.ts";
import { buildRequest } from "./request.ts";
import { agentPick, resolveId } from "./roles.ts";
import { GENERATION, StreamCut, StreamFailure, envelopeId, readStream, refusalStatus, refusedInBand } from "./stream.ts";
import {
  ModelError,
  type AgentModels,
  type CatalogModel,
  type Classified,
  type GenerationRecord,
  type Log,
  type ModelPick,
  type Picks,
  type Provider,
  type ProviderId,
  type Receipt,
  type Role,
  type Tokens,
  type Turn,
  type TurnRequest,
} from "./types.ts";

export { buildRequest } from "./request.ts";
export { createOpenRouter, OPENROUTER, OPENROUTER_KEY, OPENROUTER_PICKS, OPENROUTER_WEB_SEARCH_TOKENS, OPENROUTER_WEB_SEARCH_USD, servedBy, ZDR_ROUTING } from "./providers/openrouter.ts";
export { createChatGPT } from "./providers/chatgpt.ts";
export { CLIENT_ID as CHATGPT_CLIENT_ID, TOKENS as CHATGPT_TOKENS, read as readChatgptTokens, tokenSet as chatgptTokenSet, usable as chatgptUsable, TokenSet as ChatgptTokenSet } from "./providers/chatgpt-tokens.ts";
export { createClaude, CLAUDE_PICKS, kindOf as claudeErrorKind, type BoxProcess } from "./providers/claude.ts";
export { launcherClaudeBox } from "./providers/claude-box.ts";
export { activeFromSettings, ModelPicksSetting } from "./live.ts";
export { MAX_OUTPUT } from "./prices.ts";
export { GENERATION, refusalStatus, refusedInBand } from "./stream.ts";
export { AgentModels, ModelError, ModelErrorKind, PROVIDER_CONNECTIONS, ROLES, Turn } from "./types.ts";
export type {
  CatalogModel,
  Classified,
  GenerationRecord,
  Item,
  ModelPick,
  Picks,
  Provider,
  ProviderId,
  Receipt,
  RequestBody,
  Role,
  SaveSecretPort,
  SecretPort,
  ToolSchema,
  TurnRequest,
} from "./types.ts";

/** Ported from the gateway: a stream silent this long, before or after its first event, is cut as `transient`. */
const STREAM_IDLE_MS = 120_000;
/** Task search's embedding model (OpenRouter, zero data retention) and its list price, USD per million input tokens. */
export const EMBEDDING_MODEL = "openai/text-embedding-3-large";
const EMBEDDING_USD_PER_M = 0.13;
const EMBED_TIMEOUT_MS = 30_000;
const Embedded = z.looseObject({
  id: z.string().optional(),
  model: z.string().optional(),
  data: z.array(z.looseObject({ embedding: z.array(z.number()), index: z.number().optional() })),
  usage: z.looseObject({ prompt_tokens: z.number().optional(), cost: z.number().nullish() }).optional(),
});
const REFRESH_MS = 3_600_000;

type TurnPorts = {
  signal: AbortSignal;
  effectKey: string;
  /** Names the generation on this try's reservation, before the first delta. */
  stamp(gen: string): Promise<void>;
  /** Settles this try's reservation at 0: only for a call that produced nothing billable (refused, in its answer or its stream before any output, or unreachable). */
  release(): Promise<void>;
  onText?(d: string): void;
};

// About 2,000 tokens at the estimate's three bytes a token.
const IMAGE_EST_BYTES = 6_000;
export type Models = {
  turn(r: TurnRequest, x: TurnPorts): Promise<{ value: Turn; receipt: Receipt }>;
  estimateUsd(r: TurnRequest, room: number): { usd: number; maxOutput: number };
  trueUp(gen: string): Promise<number | undefined>;
  /** The vendor's record of a generation: its cost, `absent` when it has none, undefined when it cannot say now. */
  generation(gen: string): Promise<GenerationRecord | undefined>;
  resolve(modelOrRole: string): ModelPick;
  /** One vector per text, with the call's receipt. A provider with no embeddings, or a failed call, throws a ModelError. */
  embed(texts: string[], x: { effectKey: string; signal?: AbortSignal }): Promise<{ vectors: number[][]; receipt: Receipt }>;
  /** An agent's model for a workload on the active provider. */
  resolveAgent(models: AgentModels, role: Role): ModelPick;
  /** The provider in use now. */
  provider(): ProviderId;
  /** Loads the active provider's price list now (start-up and tests). */
  refresh(): Promise<void>;
  /** The active provider's models with their prices, for the role picker, or the named provider's (an agent computer's
   * gateway prices on OpenRouter whatever runs the agents); `cold` until its list has loaded. */
  catalog(provider?: ProviderId): { provider: string; models: CatalogModel[] } | "cold";
  close(): void;
};

/** The model step's `call` for one request: `stamp` and `release` are policy's `stampGeneration` and `releaseUnstarted`, bound by the caller and named here by the try's reservation id. */
export function modelCall(
  models: Models,
  r: TurnRequest,
  o: { stamp(reservationId: string, gen: string): Promise<void>; release(reservationId: string): Promise<void>; onText?: (d: string) => void },
) {
  return (signal: AbortSignal, effectKey: string, reservationId: string) =>
    models.turn(r, {
      signal,
      effectKey,
      stamp: (gen) => o.stamp(reservationId, gen),
      release: () => o.release(reservationId),
      ...(o.onText ? { onText: o.onText } : {}),
    });
}

type ModelsOptions = {
  providers: Provider[];
  /** The install's chosen provider and picks, read on every call; undefined is OpenRouter with its own picks. */
  active(): { provider: string; picks?: Partial<Picks> } | undefined;
  /** Why a provider can't take a call now (the Board's own reading of its connection); undefined when it can. */
  ready?(provider: string): Promise<string | undefined>;
  /** The provider answered that its sign-in is no good (a revoked or expired login): record it so `ready` refuses the next call. */
  authFailed?(provider: string, startedAt: number): Promise<void>;
  log: Log;
  streamIdleMs?: number;
  refreshMs?: number;
};

class IdleCut extends Error {}

/** A `Retry-After` header (seconds, or an HTTP date) as milliseconds from now; undefined when absent or unreadable. */
export function retryAfterMs(v: string | null | undefined, now = Date.now()): number | undefined {
  if (!v?.trim()) return undefined;
  const secs = Number(v.trim());
  if (Number.isFinite(secs)) return secs >= 0 ? secs * 1000 : undefined;
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

const UNCONNECTED = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "FailedToOpenSocket"]);
// Only an explicit error answer to a request the gateway would not take (a 4xx other than a timeout, with no generation)
// proves the embedding was never processed; a 5xx or a bare answer may follow work the vendor bills.
const ErrorAnswer = z.object({ error: z.object({ message: z.string() }) });
const refusedUnsent = (res: Response, text: string): boolean => {
  if (res.status < 400 || res.status > 499 || res.status === 408 || GENERATION.test(res.headers.get("x-generation-id") ?? "") || envelopeId(text)) return false;
  try {
    return ErrorAnswer.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
};
const unconnected = (e: unknown) => e instanceof Error && "code" in e && typeof e.code === "string" && UNCONNECTED.has(e.code);

export function createModels(o: ModelsOptions): Models {
  const caches = new Map<string, PriceCache>(o.providers.map((p) => [p.id, createPriceCache(p, o.log)]));
  const current = (): { p: Provider; prices: PriceCache; override: Partial<Picks> } => {
    const a = o.active();
    const id = a?.provider ?? "openrouter";
    const p = o.providers.find((x) => x.id === id);
    const prices = caches.get(id);
    if (!p || !prices) throw new ModelError("refused", `no model provider ${id} is installed`);
    return { p, prices, override: a?.picks ?? {} };
  };
  const priceOf = (prices: PriceCache, model: string): CatalogModel => {
    const m = prices.lookup(model);
    if (m === "unlisted") throw new ModelError("unlisted", `the active provider lists no model ${model.slice(0, 120)}`);
    return m === "cold" ? COLD_PRICE : m;
  };
  const listed = (prices: PriceCache, pick: ModelPick): ModelPick => {
    if (prices.lookup(pick.model) === "unlisted") throw new ModelError("unlisted", `the active provider lists no model ${pick.model.slice(0, 120)}`);
    return pick;
  };
  const costOf = (prices: PriceCache, model: string, t: Tokens): number | undefined => {
    const m = prices.lookup(model);
    if (typeof m === "string") return undefined;
    return (t.input * m.in + t.cached * m.cachedIn + t.output * m.out) / 1e6;
  };

  // The chosen provider may be uninstalled or malformed: that fails the calls, never the timer. OpenRouter's list is kept
  // fresh too, whichever provider is chosen: agent computers' gateway prices on it.
  const refreshActive = async () => {
    try {
      const active = current().prices, or = caches.get("openrouter");
      await Promise.all([active.refresh(), ...(or && or !== active ? [or.refresh()] : [])]);
    } catch (e) {
      o.log("model catalog refresh failed", { err: String(e instanceof Error ? e.message : e).slice(0, 200) });
    }
  };
  void refreshActive();
  const timer = setInterval(() => void refreshActive(), o.refreshMs ?? REFRESH_MS);
  timer.unref();

  // A failed record never hides the call's own error.
  const authError = async (id: string, startedAt: number, c: Classified, retryAfter?: string | null) => {
    if (c.kind === "auth") await o.authFailed?.(id, startedAt).catch((e: unknown) => o.log("recording a provider sign-in failure failed", { err: String(e instanceof Error ? e.message : e).slice(0, 200) }));
    return new ModelError(c.kind, c.message, c.resetAt, false, c.limited ? { retryAfterMs: retryAfterMs(retryAfter) } : undefined);
  };

  async function turn(r: TurnRequest, x: TurnPorts): Promise<{ value: Turn; receipt: Receipt }> {
    const startedAt = Date.now();
    const { p, prices } = current();
    const why = await o.ready?.(p.id);
    if (why) {
      await x.release();
      throw new ModelError("auth", why, undefined, true);
    }
    const { body, affinity } = buildRequest(r);
    const idleMs = p.idleMs ?? o.streamIdleMs ?? STREAM_IDLE_MS;
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poke = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new IdleCut("the model's stream went quiet")), idleMs);
    };
    const signal = AbortSignal.any([x.signal, idle.signal]);
    poke();
    try {
      let res: Response;
      try {
        res = await p.send(body, { signal, affinity });
      } catch (e) {
        // Only a refused connection proves nothing reached the vendor; any other transport failure keeps the hold.
        if (!signal.aborted && unconnected(e)) await x.release();
        throw e;
      }
      poke();
      const header = res.headers.get("x-generation-id") ?? "";
      const gen = GENERATION.test(header) ? header : undefined;
      if (gen) await x.stamp(gen);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        // A body that went quiet says nothing about the refusal: it is a passing failure, and the hold stays.
        if (idle.signal.aborted) throw new ModelError("transient", "the model's error answer went quiet");
        const bodyGen = gen ? undefined : envelopeId(text);
        if (bodyGen) await x.stamp(bodyGen);
        // A refusal (a 4xx other than a timeout: an upstream's rate limit, no credit) ran nothing, even one that named a
        // generation; any other error answer that named one may follow billed work.
        if ((!gen && !bodyGen) || refusalStatus(res.status)) await x.release();
        throw await authError(p.id, startedAt, p.classify(res.status, text), res.headers.get("retry-after"));
      }
      if (!res.body) throw new ModelError("transient", "the model call answered without a body");
      let streamGen: string | undefined;
      const s = await readStream(res.body, {
        model: r.model,
        onBytes: poke,
        generation: async (id) => {
          if (gen) return;
          streamGen = id;
          await x.stamp(id);
        },
        ...(x.onText ? { onText: x.onText } : {}),
      });
      const generationId = gen ?? streamGen;
      // No usage reported means the cost is unknown: the reservation's estimate stands, never a zero.
      const costUsd = s.costUsd ?? (s.usage ? costOf(prices, r.model, s.tokens) : undefined);
      const receipt: Receipt = { model: s.model, tokens: s.tokens, ...(generationId ? { generationId } : {}), ...(costUsd === undefined ? {} : { costUsd }) };
      return { value: s.turn, receipt };
    } catch (e) {
      if (e instanceof ModelError) throw e;
      if (idle.signal.aborted && !x.signal.aborted) throw new ModelError("transient", "the model's stream went quiet");
      if (x.signal.aborted) throw e;
      if (e instanceof StreamFailure) {
        // The vendor refusing in the stream before any output (an upstream's rate limit) ran nothing: it cost nothing, though
        // a generation id was already named. Any other failure keeps its hold for the true-up.
        if (!e.produced && refusedInBand(e.data)) await x.release();
        throw await authError(p.id, startedAt, p.classify(200, e.data));
      }
      if (e instanceof StreamCut) throw new ModelError("transient", e.message);
      throw new ModelError("transient", `the model call failed: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    turn,
    estimateUsd(r, room) {
      const { p, prices } = current();
      const price = priceOf(prices, r.model);
      // An attached image is billed as the vendor's image tokens, not as its base64 text.
      const raw = JSON.stringify({ instructions: r.instructions, input: r.input, tools: r.tools }, (k, v) => (k === "image_url" && typeof v === "string" && v.startsWith("data:") ? "x".repeat(IMAGE_EST_BYTES) : v));
      const inUsd = (Math.ceil(Buffer.byteLength(raw) / 3) * price.in) / 1e6;
      const perOut = price.out / 1e6;
      const ceiling = r.maxOutput > 0 ? Math.min(r.maxOutput, price.output) : price.output;
      // A provider that can't bound output may write its whole ceiling, so that is what is reserved.
      if (!p.boundsOutput) return { usd: inUsd + perOut * price.output, maxOutput: price.output };
      const fits = perOut > 0 ? Math.floor((room - inUsd) / perOut) : ceiling;
      const maxOutput = Math.min(ceiling, Math.max(MIN_OUTPUT, fits));
      return { usd: inUsd + perOut * maxOutput, maxOutput };
    },
    async embed(texts, x) {
      const p = o.providers.find((q) => q.embed);
      if (!p?.embed) throw new ModelError("refused", "no installed provider serves embeddings", undefined, true);
      const signal = AbortSignal.any([AbortSignal.timeout(EMBED_TIMEOUT_MS), ...(x.signal ? [x.signal] : [])]);
      try {
        let res: Response;
        try {
          res = await p.embed(EMBEDDING_MODEL, texts, { signal });
        } catch (e) {
          // As for a turn: only a refused connection proves nothing reached the vendor.
          throw new ModelError("transient", `the embedding call failed: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`, undefined, !signal.aborted && unconnected(e));
        }
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          const c = p.classify(res.status, text);
          throw new ModelError(c.kind, c.message, c.resetAt, refusedUnsent(res, text));
        }
        const body = Embedded.parse(await res.json());
        if (body.data.length !== texts.length) throw new ModelError("refused", "the embedding answer had the wrong number of vectors");
        const tokens = body.usage?.prompt_tokens;
        // No usage reported means the cost is unknown: the reservation's estimate stands, never a zero.
        const costUsd = body.usage?.cost ?? (tokens === undefined ? undefined : (tokens * EMBEDDING_USD_PER_M) / 1e6);
        const vectors = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
        return { vectors, receipt: { model: body.model ?? EMBEDDING_MODEL, tokens: { input: tokens ?? 0, cached: 0, output: 0 }, ...(costUsd === undefined ? {} : { costUsd }), ...(body.id ? { generationId: body.id } : {}) } };
      } catch (e) {
        o.log("embedding call failed", { effectKey: x.effectKey, err: String(e instanceof Error ? e.message : e).slice(0, 200) });
        if (e instanceof ModelError) throw e;
        throw new ModelError("transient", `the embedding call failed: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`);
      }
    },
    async generation(gen) {
      const p = o.providers.find((x) => x.generation);
      return p?.generation ? p.generation(gen) : undefined;
    },
    async trueUp(gen) {
      // Generation ids are issued by the one provider that reads them back, whichever is active now.
      const p = o.providers.find((x) => x.trueUp);
      return p?.trueUp ? p.trueUp(gen) : undefined;
    },
    resolve(modelOrRole) {
      const { p, prices, override } = current();
      const r = resolveId(modelOrRole, p.picks(), override);
      switch (r.kind) {
        case "pick":
          return r.pick;
        case "literal":
          return listed(prices, { model: r.model, effort: p.picks().default.effort });
        case "bad_role":
          throw new ModelError("refused", `no model role ${r.role.slice(0, 60)}`);
        default: {
          const never: never = r;
          return never;
        }
      }
    },
    provider() {
      return current().p.id;
    },
    resolveAgent(models, role) {
      const { p, prices, override } = current();
      const a = agentPick(models, role, { provider: p.id, picks: p.picks(), override });
      return a.own ? listed(prices, a.pick) : a.pick;
    },
    async refresh() {
      await current().prices.refresh();
    },
    catalog(provider) {
      const id = provider ?? current().p.id;
      const prices = caches.get(id);
      if (!prices) throw new ModelError("refused", `no model provider ${id} is installed`);
      const list = prices.list();
      return list === "cold" ? "cold" : { provider: id, models: list };
    },
    close() {
      clearInterval(timer);
      for (const p of o.providers) p.close?.();
    },
  };
}
