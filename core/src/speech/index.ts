import { randomUUID } from "node:crypto";
import { errText, log, refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { DEFAULT_VOICE, isVoice, VOICES, type PrivateRoute, type SpeechVendor } from "../models/index.ts";
import { stampGeneration, type KeyedBilling } from "../policy/index.ts";
import type { Store } from "../store/index.ts";

/**
 * Speech as the Board and the module host share it: the one engine the `speech` setting names (never a second one on
 * failure), OpenRouter's calls under the spend limit, one request at a time per caller. Audio and text pass through and are
 * never stored or logged.
 */
export type SpeechDeps = {
  store: Store;
  setting(ws: WorkspaceId, key: "speech" | "voice"): Promise<unknown>;
  billing: KeyedBilling;
  /** Absent where the core runs with no OpenRouter provider (test and development worlds). */
  vendor?: SpeechVendor | undefined;
};

const CALL_MS = 90_000;
/** What a vendor's `pcm` runs at when its answer names no rate. */
const PCM_RATE = 24_000;
const WAITING = 2;
// A request that waited longer than this is refused unsent: its caller may have given up, and a call made then would still cost.
const WAIT_MS = 15_000;

const noKey = refuse("no_key", "Speech needs an OpenRouter key. Add one under Settings, or set Speech to On this server.");
const noRoute = refuse("no_private_endpoint", "OpenRouter has no speech endpoint that keeps nothing right now, so nothing was sent. Try again later, or set Speech to On this server.");
const failed = refuse("speech_failed", "The speech service did not answer. Try again.");

export function createSpeech(d: SpeechDeps) {
  const engine = async (ws: WorkspaceId) => ((await d.setting(ws, "speech")) === "server" ? ("server" as const) : ("openrouter" as const));

  // One request at a time per caller: the next one waits its turn, and a pile-up is refused. A waiter whose `signal` aborts
  // leaves the queue at once.
  const turns = new Map<string, { tail: Promise<unknown>; size: number }>();
  async function inTurn<T>(caller: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T | Refusal> {
    const q = turns.get(caller) ?? { tail: Promise.resolve(), size: 0 };
    const busy = refuse("speech_busy", "Still working on your last one. Try again in a moment.");
    if (q.size >= WAITING) return busy;
    turns.set(caller, q);
    q.size++;
    let held = true;
    const leave = () => {
      if (!held) return;
      held = false;
      if (--q.size === 0) turns.delete(caller);
    };
    let started = false;
    const gaveUp = () => {
      if (!started) leave();
    };
    signal?.addEventListener("abort", gaveUp, { once: true });
    const asked = Date.now();
    // An abandoned waiter stays in the chain, so whoever queues behind it still runs after the one in flight.
    const run = q.tail.then(async (): Promise<T | Refusal> => {
      started = true;
      return signal?.aborted || Date.now() - asked > WAIT_MS ? busy : fn();
    });
    q.tail = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      signal?.removeEventListener("abort", gaveUp);
      leave();
    }
  }

  /**
   * One paid call under the install's spend limit. Settled at what `read` reports; a refusal before the vendor ran it
   * settles at nothing; an unknown end stays reserved for the reconciler. A `signal` aborted before the send sends nothing.
   */
  async function metered<T>(
    ws: WorkspaceId,
    model: string,
    price: (route: PrivateRoute) => number,
    send: (vendor: SpeechVendor, route: PrivateRoute, signal: AbortSignal) => Promise<Response>,
    read: (res: Response, route: PrivateRoute) => Promise<{ value: T; costUsd?: number | undefined }>,
    signal?: AbortSignal,
  ): Promise<{ value: T } | Refusal> {
    const vendor = d.vendor;
    if (!vendor?.hasKey()) return noKey;
    let route: PrivateRoute | undefined;
    try {
      signal?.throwIfAborted();
      // The list's read has its own, longer limit: a caller that gives up doesn't wait it out.
      const gaveUp = new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
      route = await Promise.race([vendor.route(model), gaveUp]);
    } catch (e) {
      log("error", "board", "speech: the zero data retention list could not be read", errText(e).slice(0, 200));
      return noRoute;
    }
    if (!route) return noRoute;
    const held = await d.store.tx((tx) => d.billing.reserveKeyed(tx, ws, { key: `speech:${randomUUID()}`, component: "speech", estimateUsd: price(route) }));
    if ("kind" in held) return held;
    const row = { ws, id: held.id };
    const settle = (s: { costUsd?: number | undefined; generationId?: string | undefined }, outcome: string, httpStatus: number | undefined, startedAt: number) =>
      d.store.tx((tx) =>
        d.billing.settle(tx, row, {
          model,
          tokens: { input: 0, cached: 0, output: 0 },
          ...(s.costUsd === undefined ? {} : { costUsd: s.costUsd }),
          ...(s.generationId ? { generationId: s.generationId } : {}),
          call: { latencyMs: Date.now() - startedAt, outcome, provider: "openrouter", ...(httpStatus ? { httpStatus } : {}) },
        }),
      );
    const startedAt = Date.now();
    if (signal?.aborted) {
      await settle({ costUsd: 0 }, "request", undefined, startedAt);
      return failed;
    }
    try {
      const res = await send(vendor, route, AbortSignal.any([AbortSignal.timeout(CALL_MS), ...(signal ? [signal] : [])]));
      if (!res.ok) {
        // Never the body: an upstream may echo what it was sent.
        await res.body?.cancel();
        log("error", "board", `speech: ${model} answered ${res.status}`);
        if (res.status >= 400 && res.status < 500) await settle({ costUsd: 0 }, "request", res.status, startedAt);
        return res.status === 401 || res.status === 402 ? refuse("speech_failed", "OpenRouter refused the key or it has no credit. Check it under Settings.") : failed;
      }
      const generationId = res.headers.get("x-generation-id") ?? undefined;
      // Named as soon as the vendor names it: an answer cut after this still trues up to its real cost.
      if (generationId) await d.store.tx((tx) => stampGeneration(tx, row, generationId));
      const out = await read(res, route);
      // A dictation whose answer reported no cost stays held: the reconciler reads it from the generation.
      if (out.costUsd !== undefined || !generationId) await settle({ costUsd: out.costUsd, generationId }, "ok", res.status, startedAt);
      return { value: out.value };
    } catch (e) {
      log("error", "board", `speech: ${model} failed`, e instanceof Error ? e.name : "error");
      return failed;
    }
  }

  /** `text` read aloud in the owner's `voice`: `mp3`, or `pcm` as the vendor sends it (16-bit little-endian mono, at `rate`). */
  async function say(ws: WorkspaceId, o: { text: string; format: "mp3" | "pcm"; signal?: AbortSignal }): Promise<{ value: { audio: Buffer; rate: number } } | Refusal> {
    if ((await engine(ws)) === "server") return refuse("reading_unavailable", "Reading aloud isn't available when Speech is on this server.");
    const picked = await d.setting(ws, "voice");
    const voice = isVoice(picked) ? picked : DEFAULT_VOICE;
    return metered(
      ws,
      VOICES[voice].model,
      (route) => route.cheapest.usdPerUnit * o.text.length,
      (v, { cheapest }, signal) => v.speak({ voice, text: o.text, format: o.format, only: cheapest.only, signal }),
      // The answer is the audio alone, so it is pinned to the cheapest endpoints, whose listed price is the cost.
      async (res, { cheapest }) => ({ value: { audio: Buffer.from(await res.arrayBuffer()), rate: Number(/;\s*rate="?(\d+)/i.exec(res.headers.get("content-type") ?? "")?.[1] ?? PCM_RATE) }, costUsd: cheapest.usdPerUnit * o.text.length }),
      o.signal,
    );
  }

  return { engine, inTurn, metered, say };
}
