import { z } from "zod";
import type { Refusal, WorkspaceId } from "../kinds/index.ts";
import { releaseUnstarted, stampGeneration, type KeyedBilling, type KeyedStatus } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { MIN_OUTPUT, createPriceCache, type CatalogStore, type PriceCache } from "./prices.ts";
import { deadlines, judged, ranNothing, refusalStatus, retryAfterMs } from "./outcome.ts";
import { buildRequest } from "./request.ts";
import { agentPick, resolveId } from "./roles.ts";
import { GENERATION, StreamCut, StreamFailure, envelopeId, readStream, type Spent } from "./stream.ts";
import {
  ModelError,
  type AgentModels,
  type CallRecord,
  type CatalogModel,
  type Classified,
  type ModelErrorKind,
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

export { createOpenRouter, OPENROUTER, OPENROUTER_WEB_SEARCH_TOKENS, OPENROUTER_WEB_SEARCH_USD, servedBy, ZDR_ROUTING } from "./providers/openrouter.ts";
export { createChatGPT } from "./providers/chatgpt.ts";
export { createOpenRouterSpeech, DEFAULT_VOICE, isVoice, TRANSCRIBE_MODEL, VOICES, type PrivateRoute, type SpeechVendor } from "./providers/openrouter-speech.ts";
export { keyCheck, type ProviderSignin } from "./check.ts";
export { providerSignin } from "./signin.ts";

export { createClaude, kindOf as claudeErrorKind } from "./providers/claude.ts";
export { claudeAccount } from "./providers/claude-signin.ts";
export { launcherClaudeBox } from "./providers/claude-box.ts";
export { activeFromSettings, ModelPicksSetting } from "./live.ts";
export { backoffMs, deadlines, disposition, judged, ranNothing, retryable, retryAfterMs, type Disposition } from "./outcome.ts";
export { GENERATION } from "./stream.ts";
export type { Spent } from "./stream.ts";
export { AgentModels, ModelError, ModelErrorKind, PROVIDER_CONNECTIONS, PROVIDER_IDS, ProviderIdSchema, ROLES, Turn } from "./types.ts";
export type { CallRecord, CatalogModel, Classified, ModelPick, Provider, ProviderId, Receipt, Role, TurnRequest } from "./types.ts";
import { errText } from "../kinds/index.ts";

/** The deadlines of a call: its first output within this of the start, then each parsed event within `STREAM_IDLE_MS` of the last. */
export const FIRST_TOKEN_MS = 300_000;
export const STREAM_IDLE_MS = 120_000;
/** Task search's embedding model (OpenRouter, zero data retention) and its list price, USD per million input tokens. */
export const EMBEDDING_MODEL = "openai/text-embedding-3-large";
/** The one provider that serves embeddings. */
export const EMBEDDING_PROVIDER = "openrouter";
/** The embedding model's list price, USD per million input tokens (task search books its estimate with it). */
export const EMBEDDING_USD_PER_M = 0.13;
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
  release(call?: CallRecord): Promise<void>;
  /** Records how a try that stays held for its true-up came to (an ambiguous end); with what the vendor reported it spent, settles it at that. */
  note?(call: CallRecord, spent?: Spent): Promise<void>;
  onText?(d: string): void;
};

// About 2,000 tokens at the estimate's three bytes a token.
const IMAGE_EST_BYTES = 6_000;
export type Models = {
  turn(r: TurnRequest, x: TurnPorts): Promise<{ value: Turn; receipt: Receipt }>;
  estimateUsd(r: TurnRequest, room: number): { usd: number; maxOutput: number; provider: ProviderId };
  trueUp(gen: string): Promise<number | undefined>;
  /** The vendor's record of a generation: its cost, `absent` when it has none, undefined when it cannot say now. */
  generation(gen: string): Promise<GenerationRecord | undefined>;
  /** `private`: for a private call, so on the provider that can promise nothing is kept, a moving alias as the model it stands for (whose hosts are known). */
  resolve(modelOrRole: string, o?: { private?: true }): ModelPick;
  /** One vector per text, with the call's receipt. A provider with no embeddings, or a failed call, throws a ModelError. */
  embed(texts: string[], x: { effectKey: string; signal?: AbortSignal }): Promise<{ vectors: number[][]; receipt: Receipt }>;
  /** An agent's model for a workload on the active provider; `task`: a model or effort set on the task wins, and only the model that runs is checked. */
  resolveAgent(models: AgentModels, role: Role, task?: { model?: string | undefined; effort?: string | undefined }): ModelPick;
  /** The provider in use now. */
  provider(): ProviderId;
  /** Loads every provider's saved price list into memory (start-up, before the first refresh). */
  hydrate(): Promise<void>;
  /** Loads the active provider's price list now (start-up and tests). */
  refresh(): Promise<void>;
  /** The provider's non-secret account id (its catalog scope), '' when it has one account. */
  account(provider: ProviderId): string;
  /** What this install has learned about a model since the last price refresh; the gateway reads and writes it too. */
  memory: Memory;
  /** The active provider's models with their prices, for the role picker, or the named provider's (an agent computer's
   * gateway prices on OpenRouter whatever runs the agents); `cold` until its list has loaded. */
  catalog(provider?: ProviderId): { provider: string; models: CatalogModel[] } | "cold";
  close(): void;
};

/** The model step's `call` for one request: `stamp` and `release` are policy's `stampGeneration` and `releaseUnstarted`, bound by the caller and named here by the try's reservation id. */
export function modelCall(
  models: Models,
  r: TurnRequest,
  o: { stamp(reservationId: string, gen: string): Promise<void>; release(reservationId: string, call?: CallRecord): Promise<void>; note?(reservationId: string, call: CallRecord, spent?: Spent): Promise<void>; onText?: (d: string) => void },
) {
  return (signal: AbortSignal, effectKey: string, reservationId: string) =>
    models.turn(r, {
      signal,
      effectKey,
      stamp: (gen) => o.stamp(reservationId, gen),
      release: (call) => o.release(reservationId, call),
      ...(o.note ? { note: (call: CallRecord, spent?: Spent) => o.note?.(reservationId, call, spent) ?? Promise.resolve() } : {}),
      ...(o.onText ? { onText: o.onText } : {}),
    });
}

/** A receipt for a call that cost nothing: refused or never sent. */
export const zeroReceipt = (model: string): Receipt => ({ model, tokens: { input: 0, cached: 0, output: 0 }, costUsd: 0 });
/** A JSON answer without the code fence a model may wrap it in. */
export const unfenced = (text: string): string => text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");

/**
 * One model call outside an attempt, billed under its own key: reserved under the install's limits (`roomUsd` as
 * `estimateUsd` takes it), called with its row's stamp and release, and settled at its receipt, with `land` in the same
 * transaction so what the call bought commits with its charge. A key already held buys nothing and answers with its row's
 * status. A call that fails answers `failed`: proven never to have left, it settles at zero; otherwise its reservation is
 * kept for the reconciler.
 */
export async function keyedTurn(
  d: { store: Store; models: Models; billing: KeyedBilling },
  ws: WorkspaceId,
  o: { key: string; component: string; request: TurnRequest; roomUsd: number; timeoutMs: number; signal?: AbortSignal; land?: (tx: Tx, r: { turn: Turn; receipt: Receipt }) => Promise<unknown> },
): Promise<Refusal | { held: KeyedStatus } | { failed: unknown } | { turn: Turn; receipt: Receipt }> {
  const est = d.models.estimateUsd(o.request, o.roomUsd);
  const held = await d.store.tx(async (tx) => {
    // The caller's time may have run out waiting for the database: then no spend is held.
    o.signal?.throwIfAborted();
    return d.billing.reserveKeyed(tx, ws, { key: o.key, component: o.component, estimateUsd: est.usd, model: o.request.model, provider: est.provider });
  });
  if ("kind" in held) return held;
  if (!held.fresh) return { held: held.status };
  const row = { ws, id: held.id };
  const out = await modelCall(d.models, { ...o.request, maxOutput: est.maxOutput }, {
    stamp: (id, gen) => d.store.tx((tx) => stampGeneration(tx, { ws, id }, gen)),
    release: (id, call) => d.store.tx((tx) => releaseUnstarted(tx, { ws, id }, call)),
    // A failure the vendor billed settles at what it reported; any other stays held for the reconciler.
    note: async (_id, call, spent) => {
      if (spent) await d.store.tx((tx) => d.billing.settle(tx, row, { ...spent, call }));
    },
  })(AbortSignal.any([AbortSignal.timeout(o.timeoutMs), ...(o.signal ? [o.signal] : [])]), o.key, held.id).catch(async (e: unknown) => {
    if (e instanceof ModelError && e.unsent) await d.store.tx((tx) => d.billing.settle(tx, row, zeroReceipt(o.request.model)));
    return { failed: e };
  });
  if ("failed" in out) return out;
  const r = { turn: out.value, receipt: out.receipt };
  await d.store.tx(async (tx) => {
    await d.billing.settle(tx, row, out.receipt);
    await o.land?.(tx, r);
  });
  return r;
}

type ModelsOptions = {
  providers: Provider[];
  /** The install's chosen provider and picks, read on every call; undefined is OpenRouter with its own picks. */
  active(of?: ProviderId): { provider: string; picks?: Partial<Picks> } | undefined;
  /** Why a provider can't take a call now (the Board's own reading of its connection); undefined when it can. */
  ready?(provider: string): Promise<string | undefined>;
  /** The provider answered that its sign-in is no good (a revoked or expired login): record it so `ready` refuses the next call. */
  authFailed?(provider: string, startedAt: number): Promise<void>;
  log: Log;
  /** Where each provider's last good price list is kept (per account); absent, lists live in memory only. */
  catalogs?: CatalogStore;
  streamIdleMs?: number;
  firstTokenMs?: number;
  refreshMs?: number;
};

/** What the install has learned about a provider's models since its price list last refreshed, per provider and account (never a key): a model it has no route to, a model that takes no deferred tools. */
export type Memory = { get(scope: string, model: string): string | undefined; set(scope: string, model: string, value: string): void; remove(scope: string, model: string): void; clear(): void };
/** An entry is forgotten after this, whatever the price list does: a model's route can come back between refreshes. */
const MEMORY_TTL_MS = 300_000;
export function createMemory(now: () => number = Date.now): Memory {
  const seen = new Map<string, { value: string; expires: number }>();
  const key = (scope: string, model: string) => `${scope}\0${model}`;
  return {
    get(scope, model) {
      const e = seen.get(key(scope, model));
      if (e && e.expires > now()) return e.value;
      seen.delete(key(scope, model));
      return undefined;
    },
    set: (scope, model, value) => void seen.set(key(scope, model), { value, expires: now() + MEMORY_TTL_MS }),
    remove: (scope, model) => void seen.delete(key(scope, model)),
    clear: () => seen.clear(),
  };
}

const UNCONNECTED = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "FailedToOpenSocket"]);
// Only an explicit error answer to a request the gateway would not take (a 4xx other than a timeout, with no generation)
// proves the embedding was never processed; a 5xx or a bare answer may follow work the vendor bills.
const ErrorAnswer = z.object({ error: z.object({ message: z.string() }) });
const refusedUnsent = (res: Response, text: string): boolean => {
  if (!refusalStatus(res.status) || GENERATION.test(res.headers.get("x-generation-id") ?? "") || envelopeId(text)) return false;
  try {
    return ErrorAnswer.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
};
const unconnected = (e: unknown) => e instanceof Error && "code" in e && typeof e.code === "string" && UNCONNECTED.has(e.code);

export function createModels(o: ModelsOptions): Models {
  const caches = new Map<string, PriceCache>(o.providers.map((p) => [p.id, createPriceCache(p, o.log, o.catalogs)]));
  const memory = createMemory();
  const accountOf = (id: string): string => o.providers.find((p) => p.id === id)?.catalogKey?.() ?? "";
  const current = (private_ = false): { p: Provider; prices: PriceCache; override: Partial<Picks> } => {
    const id = private_ ? o.providers.find((x) => x.privateHosts)?.id : (o.active()?.provider ?? "openrouter");
    if (id === undefined) throw new ModelError("request", "no installed model provider can promise that nothing is kept", { unsent: true });
    const p = o.providers.find((x) => x.id === id);
    const prices = caches.get(id);
    if (!p || !prices) throw new ModelError("request", `no model provider ${id} is installed`);
    return { p, prices, override: o.active(p.id)?.picks ?? {} };
  };
  // A list that never loaded sent nothing: the call is made again once the start's list does.
  const NO_LIST = (provider: string) => new ModelError("transient", `no model list for ${provider} has ever loaded (the start could not reach it): its calls are made again once it does`, { unsent: true });
  const priceOf = (p: Provider, prices: PriceCache, model: string): CatalogModel => {
    const m = prices.lookup(model);
    if (m === "unlisted") throw new ModelError("model_unavailable", `the active provider lists no model ${model.slice(0, 120)}`);
    if (m === "cold") throw NO_LIST(p.id);
    return m;
  };
  const listed = (prices: PriceCache, pick: ModelPick): ModelPick => {
    const m = prices.lookup(pick.model);
    if (m === "unlisted") throw new ModelError("model_unavailable", `the active provider lists no model ${pick.model.slice(0, 120)}`);
    // A list that never loaded cannot tell: the pick stands, and the call that uses it fails loudly with its own reason.
    return pick;
  };
  const costOf = (prices: PriceCache, model: string, t: Tokens): number | undefined => {
    const m = prices.lookup(model);
    if (typeof m === "string") return undefined;
    return (t.input * m.in + t.cached * m.cachedIn + t.output * m.out) / 1e6;
  };

  // The chosen provider may be uninstalled or malformed: that fails the calls, never the timer. OpenRouter's list is kept
  // fresh too, whichever provider is chosen: agent computers' gateway prices on it. A refresh also forgets what was learned
  // about models since the last one (a model with no route may have one now).
  const refreshActive = async () => {
    try {
      const active = current().prices, or = caches.get("openrouter");
      await Promise.all([active.refresh(), ...(or && or !== active ? [or.refresh()] : [])]);
      memory.clear();
    } catch (e) {
      o.log("model catalog refresh failed", { err: e });
    }
  };
  void refreshActive();
  const timer = setInterval(() => void refreshActive(), o.refreshMs ?? REFRESH_MS);
  timer.unref();

  // A failed record never hides the call's own error.
  const failure = async (id: string, startedAt: number, kind: ModelErrorKind, c: Classified, x: { status?: number; retryAfter?: string | null }) => {
    if (kind === "auth") await o.authFailed?.(id, startedAt).catch((e: unknown) => o.log("recording a provider sign-in failure failed", { err: e }));
    return new ModelError(kind, c.message, { resetAt: c.resetAt, retryAfterMs: retryAfterMs(x.retryAfter), status: x.status });
  };

  async function turn(r: TurnRequest, x: TurnPorts): Promise<{ value: Turn; receipt: Receipt }> {
    const startedAt = Date.now();
    const { p, prices } = current(r.private);
    const rec = (outcome: string, status?: number): CallRecord => ({ latencyMs: Date.now() - startedAt, ...(firstAt === undefined ? {} : { firstTokenMs: firstAt - startedAt }), outcome, ...(status === undefined ? {} : { httpStatus: status }), provider: p.id });
    let firstAt: number | undefined;
    const why = await o.ready?.(p.id);
    if (why) {
      await x.release(rec("auth"));
      throw new ModelError("auth", why, { unsent: true });
    }
    const scope = `${p.id}:${accountOf(p.id)}:unavailable`;
    const known = memory.get(scope, r.model);
    if (known) {
      await x.release(rec("model_unavailable"));
      throw new ModelError("model_unavailable", known, { unsent: true });
    }
    const hosts = r.private && (await (p.privateHosts?.(r.model, x.signal) ?? Promise.resolve({ why: `${p.id} can't promise that nothing is kept` })).catch((e: unknown) => ({ unread: errText(e).slice(0, 200) })));
    // Stopped before anything was sent: nothing ran, so the reservation is released at once.
    if (x.signal.aborted) {
      await x.release(rec("transient"));
      throw x.signal.reason ?? new Error("the call was stopped before it was sent");
    }
    if (hosts && !("only" in hosts)) {
      const kind = "unread" in hosts ? "transient" : "model_unavailable";
      await x.release(rec(kind));
      throw new ModelError(kind, "unread" in hosts ? hosts.unread : hosts.why, { unsent: true });
    }
    const { body, affinity } = buildRequest(r);
    const cut = new AbortController();
    let cutBy: "first" | "idle" | undefined;
    const limit = deadlines({
      firstMs: o.firstTokenMs ?? FIRST_TOKEN_MS,
      idleMs: p.idleMs ?? o.streamIdleMs ?? STREAM_IDLE_MS,
      cut: (which) => ((cutBy = which), cut.abort(new Error("the model's stream went quiet"))),
    });
    const signal = AbortSignal.any([x.signal, cut.signal]);
    limit.start();
    // Whether the vendor may have run (and billed) the call: it named a generation, or sent output.
    let named = false;
    let retryHeader: string | null = null;
    try {
      let res: Response;
      try {
        res = await p.send(body, { signal, affinity, ...(hosts ? { only: hosts.only } : {}) });
      } catch (e) {
        // Only a refused connection proves nothing reached the vendor; any other transport failure keeps the hold.
        if (!signal.aborted && unconnected(e)) {
          await x.release(rec("transient"));
          throw new ModelError("transient", `the model could not be reached: ${errText(e).slice(0, 200)}`, { unsent: true, cause: e });
        }
        throw e;
      }
      retryHeader = res.headers.get("retry-after");
      const header = res.headers.get("x-generation-id") ?? "";
      const gen = GENERATION.test(header) ? header : undefined;
      if (gen) {
        named = true;
        await x.stamp(gen);
      }
      if (!res.ok) {
        let text: string;
        try {
          text = await res.text();
        } catch (e) {
          // The caller stopping is not the provider's answer.
          if (x.signal.aborted) throw e;
          // The unread rest may have named (and billed) a generation: never a refusal that ran nothing.
          await x.note?.(rec("ambiguous", res.status));
          throw new ModelError("ambiguous", "the model's error answer went quiet", { status: res.status });
        }
        // A body that went quiet says nothing about the refusal: it may follow work, and the hold stays.
        if (cut.signal.aborted) {
          await x.note?.(rec("ambiguous", res.status));
          throw new ModelError("ambiguous", "the model's error answer went quiet", { status: res.status });
        }
        const bodyGen = gen ? undefined : envelopeId(text);
        if (bodyGen) {
          named = true;
          await x.stamp(bodyGen);
        }
        const c = p.classify(res.status, text);
        const kind = judged(c.kind, res.status, named);
        // A refusal (a 4xx other than a timeout: an upstream's rate limit, no credit) ran nothing, even one that named a
        // generation; any other error answer that named one may follow billed work.
        if (ranNothing(res.status, named)) await x.release(rec(kind, res.status));
        else await x.note?.(rec(kind, res.status));
        if (kind === "model_unavailable" && !r.private) memory.set(scope, r.model, c.message);
        throw await failure(p.id, startedAt, kind, c, { status: res.status, retryAfter: res.headers.get("retry-after") });
      }
      if (!res.body) {
        await x.note?.(rec("ambiguous", res.status));
        throw new ModelError("ambiguous", "the model call answered without a body", { status: res.status });
      }
      let streamGen: string | undefined;
      const s = await readStream(res.body, {
        model: r.model,
        onEvent: () => (limit.progress(), limit.waiting()),
        onOutput: () => {
          firstAt ??= Date.now();
          limit.output();
          limit.waiting();
        },
        generation: async (id) => {
          named = true;
          if (gen) return;
          streamGen = id;
          await x.stamp(id);
        },
        ...(x.onText ? { onText: x.onText } : {}),
      });
      const generationId = gen ?? streamGen;
      // Nothing came back that names a call, prices it or carries output: nothing ran, so it is a retryable pre-output failure,
      // never an estimated row.
      if (!generationId && !s.usage && s.costUsd === undefined && s.turn.kind === "final" && !s.produced && !s.turn.text && !s.turn.output.length) {
        await x.release(rec("transient", res.status));
        throw new ModelError("transient", "the model answered with nothing: no generation, no usage and no output", { unsent: true, status: res.status });
      }
      // No usage reported means the cost is unknown: the reservation's estimate stands, never a zero.
      const costUsd = s.costUsd ?? (s.usage ? costOf(prices, r.model, s.tokens) : undefined);
      const receipt: Receipt = { model: s.model, tokens: s.tokens, call: rec("ok", res.status), ...(generationId ? { generationId } : {}), ...(costUsd === undefined ? {} : { costUsd }) };
      return { value: s.turn, receipt };
    } catch (e) {
      if (e instanceof ModelError) throw e;
      if (x.signal.aborted) throw e;
      // A deadline passed with the call sent: it may be running or billed, so it is never replayed.
      if (cut.signal.aborted) {
        await x.note?.(rec("ambiguous"));
        throw new ModelError("ambiguous", cutBy === "first" ? "the model gave no output in time" : "the model's stream went quiet");
      }
      if (e instanceof StreamFailure) {
        // The vendor refusing in the stream before any output (an upstream's rate limit) ran nothing: it cost nothing, though
        // a generation id was already named. A failure that reports usage was billed: it settles at that and is never made
        // again. Any other failure keeps its hold for the true-up.
        const c = p.classify(200, e.data);
        const refused = !e.produced && !e.spent && c.refused === true;
        const ran = e.produced || e.started || named || e.spent !== undefined;
        const kind = refused ? c.kind : ran && c.kind === "transient" ? "ambiguous" : c.kind;
        // A cost it can't price (no cost reported, the model unlisted) keeps the hold for the true-up instead.
        const usd = e.spent && (e.spent.costUsd ?? costOf(prices, r.model, e.spent.tokens));
        const spent = e.spent && usd !== undefined ? { ...e.spent, costUsd: usd } : undefined;
        if (refused || (!ran && kind === "transient")) await x.release(rec(kind));
        else await x.note?.(rec(kind), spent);
        if (kind === "model_unavailable" && !r.private) memory.set(scope, r.model, c.message);
        throw await failure(p.id, startedAt, kind, c, { retryAfter: retryHeader });
      }
      if (e instanceof StreamCut) {
        const ran = e.ran || named;
        if (ran) await x.note?.(rec("ambiguous"));
        else await x.release(rec("transient"));
        throw new ModelError(ran ? "ambiguous" : "transient", e.message, ran ? {} : { unsent: true });
      }
      // A failure after the request left: the vendor may have it, so the hold stays and the call is never replayed.
      await x.note?.(rec("ambiguous"));
      throw new ModelError("ambiguous", `the model call failed after it was sent: ${errText(e).slice(0, 300)}`, { cause: e });
    } finally {
      limit.clear();
    }
  }

  const generation = async (gen: string): Promise<GenerationRecord | undefined> => {
    const p = o.providers.find((x) => x.generation);
    return p?.generation ? p.generation(gen) : undefined;
  };
  return {
    turn,
    estimateUsd(r, room) {
      const { p, prices } = current(r.private);
      const price = priceOf(p, prices, r.model);
      // An attached image is billed as the vendor's image tokens, not as its base64 text.
      const raw = JSON.stringify({ instructions: r.instructions, input: r.input, tools: r.tools }, (k, v) => (k === "image_url" && typeof v === "string" && v.startsWith("data:") ? "x".repeat(IMAGE_EST_BYTES) : v));
      const inUsd = (Math.ceil(Buffer.byteLength(raw) / 3) * price.in) / 1e6;
      const perOut = price.out / 1e6;
      const ceiling = r.maxOutput > 0 ? Math.min(r.maxOutput, price.output) : price.output;
      // A provider that can't bound output may write its whole ceiling, so that is what is reserved.
      if (!p.boundsOutput) return { usd: inUsd + perOut * price.output, maxOutput: price.output, provider: p.id };
      const fits = perOut > 0 ? Math.floor((room - inUsd) / perOut) : ceiling;
      const maxOutput = Math.min(ceiling, Math.max(MIN_OUTPUT, fits));
      return { usd: inUsd + perOut * maxOutput, maxOutput, provider: p.id };
    },
    async embed(texts, x) {
      const p = o.providers.find((q) => q.embed);
      if (!p?.embed) throw new ModelError("request", "no installed provider serves embeddings", { unsent: true });
      const signal = AbortSignal.any([AbortSignal.timeout(EMBED_TIMEOUT_MS), ...(x.signal ? [x.signal] : [])]);
      const startedAt = Date.now();
      try {
        let res: Response;
        try {
          res = await p.embed(EMBEDDING_MODEL, texts, { signal });
        } catch (e) {
          // As for a turn: only a refused connection proves nothing reached the vendor.
          const unsent = !signal.aborted && unconnected(e);
          throw new ModelError(unsent ? "transient" : "ambiguous", `the embedding call failed: ${errText(e).slice(0, 300)}`, { unsent, cause: e });
        }
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          const c = p.classify(res.status, text);
          throw new ModelError(c.kind, c.message, { resetAt: c.resetAt, unsent: refusedUnsent(res, text), status: res.status, retryAfterMs: retryAfterMs(res.headers.get("retry-after")) });
        }
        const body = Embedded.parse(await res.json());
        if (body.data.length !== texts.length) throw new ModelError("request", "the embedding answer had the wrong number of vectors");
        const tokens = body.usage?.prompt_tokens;
        // No usage reported means the cost is unknown: the reservation's estimate stands, never a zero.
        const costUsd = body.usage?.cost ?? (tokens === undefined ? undefined : (tokens * EMBEDDING_USD_PER_M) / 1e6);
        const vectors = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
        const call = { latencyMs: Date.now() - startedAt, outcome: "ok", httpStatus: res.status, provider: p.id };
        return { vectors, receipt: { model: body.model ?? EMBEDDING_MODEL, tokens: { input: tokens ?? 0, cached: 0, output: 0 }, ...(costUsd === undefined ? {} : { costUsd }), ...(body.id ? { generationId: body.id } : {}), call } };
      } catch (e) {
        if (e instanceof ModelError) throw e;
        throw new ModelError("ambiguous", `the embedding call failed: ${errText(e).slice(0, 300)}`, { cause: e });
      }
    },
    generation,
    async trueUp(gen) {
      // Generation ids are issued by the one provider that reads them back, whichever is active now.
      const r = await generation(gen);
      return r === undefined || r === "absent" ? undefined : r.cost;
    },
    resolve(modelOrRole, x) {
      const { p, prices, override } = current(x?.private);
      const r = resolveId(modelOrRole, p.picks(), override);
      switch (r.kind) {
        case "pick": {
          const m = x?.private ? prices.lookup(r.pick.model) : undefined;
          return { ...r.pick, model: (typeof m === "object" ? m.alias : undefined) ?? r.pick.model };
        }
        case "literal":
          return listed(prices, { model: r.model, effort: p.picks().default.effort });
        case "bad_role":
          throw new ModelError("request", `no model role ${r.role.slice(0, 60)}`);
        default: {
          const never: never = r;
          return never;
        }
      }
    },
    provider() {
      return current().p.id;
    },
    resolveAgent(models, role, task) {
      const { p, prices, override } = current();
      const a = agentPick(models, role, { provider: p.id, picks: p.picks(), override });
      const pick = { model: task?.model ?? a.pick.model, effort: task?.effort ?? a.pick.effort };
      return a.own || task?.model ? listed(prices, pick) : pick;
    },
    async hydrate() {
      await Promise.all([...caches.values()].map((c) => c.hydrate()));
    },
    async refresh() {
      await current().prices.refresh();
    },
    account: accountOf,
    memory,
    catalog(provider) {
      const id = provider ?? current().p.id;
      const prices = caches.get(id);
      if (!prices) throw new ModelError("request", `no model provider ${id} is installed`);
      const list = prices.list();
      return list === "cold" ? "cold" : { provider: id, models: list };
    },
    close() {
      clearInterval(timer);
      for (const p of o.providers) p.close?.();
    },
  };
}
