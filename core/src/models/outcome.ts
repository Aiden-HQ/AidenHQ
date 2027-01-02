import type { ModelErrorKind } from "./types.ts";
import { backoff } from "@aidenhq/core-sdk";

/**
 * What an attempt-ending provider error means for the work: `resume` is a machinery interruption (the same work goes on
 * again), `park` is permanent until a person or the provider's reset changes it (a quota waits for its `resetAt`).
 */
export type Disposition = "resume" | "park";
export const disposition = (kind: ModelErrorKind): Disposition => (kind === "transient" || kind === "ambiguous" ? "resume" : "park");

/** Only a call proven to have run nothing is replayed, and only by its one owner (the gateway, `billedTurn`). */
export const retryable = (kind: ModelErrorKind): boolean => kind === "transient";

const BACKOFF = { firstMs: 1_000, maxMs: 30_000 };
/** How long to wait before try `n` (1 is the first retry): exponential with jitter, never shorter than the upstream's own ask. */
export function backoffMs(n: number, retryAfterMs?: number, random = Math.random): number {
  const own = backoff(Math.min(n - 1, 10), BACKOFF);
  return Math.max(retryAfterMs ?? 0, Math.round(own * (0.5 + random() / 2)));
}

/** A `Retry-After` header (seconds, or an HTTP date) as milliseconds from now; undefined when absent or unreadable. */
export function retryAfterMs(v: string | null | undefined, now = Date.now()): number | undefined {
  if (!v?.trim()) return undefined;
  const secs = Number(v.trim());
  if (Number.isFinite(secs)) return secs >= 0 ? secs * 1000 : undefined;
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

// A connection that breaks once made is ECONNRESET to Bun's fetch, whatever the network said, so these are only ever one never made.
const UNCONNECTED = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "FailedToOpenSocket"]);
/** Whether a failed fetch never connected, which proves nothing reached the vendor. */
export const unconnected = (e: unknown): boolean => e instanceof Error && "code" in e && typeof e.code === "string" && UNCONNECTED.has(e.code);

/** A status the vendor answers a call it refused, and never ran, with: a 4xx other than a timeout. The one such rule. */
export const refusalStatus = (status: number): boolean => Number.isInteger(status) && status >= 400 && status <= 499 && status !== 408;

/** Whether a failure event reports work done (tokens or a cost): a failure that does is never a refusal that ran nothing. Each field is read on its own, so a null or malformed one never hides another. */
export const spent = (usage: unknown): boolean => {
  if (typeof usage !== "object" || usage === null) return false;
  return ["input_tokens", "output_tokens", "cost"].some((k) => {
    const v: unknown = Reflect.get(usage, k);
    return typeof v === "number" && v > 0;
  });
};

/**
 * Whether an HTTP refusal proves the vendor ran nothing: a refusal status (an upstream's rate limit, no credit, a bad
 * request), or any error answer that names no generation. Anything else (a 5xx or a cut that named a generation) may
 * follow billed work, so it is `ambiguous`, never replayed.
 */
export const ranNothing = (status: number, generation: boolean): boolean => refusalStatus(status) || !generation;

/** The kind a refusal reads as once delivery is judged: a transient one that may have run work is `ambiguous`. */
export const judged = (kind: Exclude<ModelErrorKind, "ambiguous">, status: number, generation: boolean): ModelErrorKind => (kind === "transient" && !ranNothing(status, generation) ? "ambiguous" : kind);

type Timer = ReturnType<typeof setTimeout>;
/**
 * A call's two deadlines. The first output (a token or an item) must come within `firstMs` of `start()`; after it, a read
 * may wait at most `idleMs` since the last parsed event (`progress()`). Only `output()` and `progress()` move them, so a
 * keep-alive comment or any other bytes never do. `cut` fires with which deadline passed.
 */
export function deadlines(o: { firstMs: number; idleMs: number; cut(which: "first" | "idle"): void }) {
  let first: Timer | undefined;
  let idle: Timer | undefined;
  let last = Date.now();
  let produced = false;
  return {
    start() {
      clearTimeout(first);
      first = setTimeout(() => o.cut("first"), o.firstMs);
    },
    /** The first output arrived. */
    output() {
      if (produced) return;
      produced = true;
      clearTimeout(first);
      last = Date.now();
    },
    /** A parsed event arrived. */
    progress() {
      last = Date.now();
    },
    /** A read is pending: it is cut when `idleMs` have passed since the last event (never while the caller is slow to take what was read). */
    waiting() {
      if (!produced) return;
      clearTimeout(idle);
      idle = setTimeout(() => o.cut("idle"), Math.max(0, o.idleMs - (Date.now() - last)));
    },
    settled: () => clearTimeout(idle),
    clear() {
      clearTimeout(first);
      clearTimeout(idle);
    },
  };
}
