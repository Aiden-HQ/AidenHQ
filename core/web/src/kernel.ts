// The kernel's Board API (core/src/board): one fetch wrapper, typed by the contract. The web imports the contract as types
// only (dependency-cruiser `web-contract-only`), so a shape lives once, in core/src/board/contract.ts.
import type * as C from "../../src/board/contract";

/** The value a contract schema parses to (its `z.infer`), without importing zod into the web. */
export type Of<S extends { parse(v: unknown): unknown }> = ReturnType<S["parse"]>;
/** What a route accepts before its defaults apply (its `z.input`). */
export type In<S extends { _zod: { input: unknown } }> = S["_zod"]["input"];
export type { C };

/** A refusal's body: `code` and `why`, and for a stale save the subject, its current value and revision. */
export type RefusalBody = Of<typeof C.RefusalBody>;

/** A 401: not signed in, the session ended, or (on the sign-in forms) the credentials were wrong. */
export class SignInRequired extends Error {
  constructor() {
    super("sign in");
  }
}

// The session ended (the kernel's session gate answered 401 `signed_out`): App shows Sign in from then on, until a sign-in reloads
// the page. Credentials a sign-in form got wrong answer 401 with their own code and end nothing.
let ended = false;
const endedListeners = new Set<() => void>();
export const isSignedOut = () => ended;
/** Calls `f` on each 401 the session gate answers; returns the unsubscribe. */
export function onSignedOut(f: () => void): () => void {
  endedListeners.add(f);
  return () => void endedListeners.delete(f);
}
/** For tests: signed in again. */
export const resetSignedOutForTest = () => void (ended = false);

/** A refused request with its HTTP status: 409 is a conflict the page can resolve (a stale save, an already decided card). */
export class HttpStatusError extends Error {
  readonly status: number;
  readonly body: RefusalBody;
  constructor(status: number, body: RefusalBody) {
    super(body.why);
    this.status = status;
    this.body = body;
  }
  get code() {
    return this.body.code;
  }
  /** The kernel refused before running anything (any 4xx, or the held kernel's "updating"): unlike a 5xx, the write did not land. */
  get refused() {
    return this.status < 500 || this.code === "updating";
  }
}

const isBody = (v: unknown): v is RefusalBody =>
  typeof v === "object" && v !== null && "code" in v && typeof v.code === "string" && "why" in v && typeof v.why === "string";

/** Reads that hit a restart (a dropped connection, or a 502, 503 or 504 that is not one of the kernel's own refusals) are asked again this often, each for its own window of this length (another read landing does not extend it). */
export const reconnect = { everyMs: 2_000, forMs: 90_000 };
let waiting = 0;
const listeners = new Set<() => void>();
const setWaiting = (by: number) => ((waiting += by), listeners.forEach((l) => l()));
/** How many reads are waiting for the board to come back: the shell shows one "Reconnecting" line while it is above 0. */
export const reconnecting = {
  subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
  get: () => waiting > 0,
};

const GATEWAY = new Set([502, 503, 504]);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const UNCONFIRMED = "Couldn't confirm. Check before sending again.";

// Reads of a path that are waiting out a restart: a poll of the same path joins that wait instead of starting its own, so a page polling every
// few seconds during an outage holds one retry loop, not one per tick.
const waitingReads = new Map<string, Promise<unknown>>();

function call<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
  if (method !== "GET") return once<T>(method, path, body, timeoutMs);
  const joined = timeoutMs === undefined ? waitingReads.get(path) : undefined;
  if (joined) return joined as Promise<T>;
  const read: Promise<T> = retrying<T>(path, body, timeoutMs, () => timeoutMs === undefined && waitingReads.set(path, read));
  const done = () => waitingReads.get(path) === read && waitingReads.delete(path);
  read.then(done, done);
  return read;
}

async function retrying<T>(path: string, body: unknown, timeoutMs: number | undefined, onWait: () => void): Promise<T> {
  const method = "GET";
  let counted = false;
  // This read's own window: it starts at this read's first restart-like failure.
  let outageStart: number | null = null;
  try {
    for (;;) {
      try {
        // A retry that connects but stalls ends with the window too.
        const out = await once<T>(method, path, body, timeoutMs ?? (!counted || outageStart === null ? undefined : Math.max(outageStart + reconnect.forMs - Date.now(), 1)));
        return out;
      } catch (e) {
        // Anything but a restart-like failure means the board answered (or this read timed out on its own).
        if (!(e instanceof Restarting)) throw e;
        outageStart ??= Date.now();
        if (Date.now() + reconnect.everyMs > outageStart + reconnect.forMs) throw e.error;
        if (!counted) (counted = true), setWaiting(1), onWait();
        await sleep(reconnect.everyMs);
      }
    }
  } finally {
    if (counted) setWaiting(-1);
  }
}

/** A read that failed the way a restart fails; `error` is what it throws once the wait is over. */
class Restarting {
  constructor(readonly error: Error) {}
}

async function once<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
  // The deadline is its own signal, so any abort of it (fetch or a stalled body read) reads as this call's timeout.
  const signal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  let res: Response;
  let text: string;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      // A mutation is JSON from the board's own page: the kernel's CSRF check reads the content type and the origin.
      // Every method but GET says JSON, a DELETE with no body too: the check refuses a mutation without it.
      headers: { accept: "application/json", ...(method === "GET" ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    text = await res.text();
  } catch (e) {
    if (signal?.aborted) throw new Error("the board took too long to answer — check the board before trying again");
    const err = e instanceof Error ? e : new Error(String(e));
    // The connection dropped: a write may or may not have committed, so it is never sent again for the person.
    if (method === "GET") throw new Restarting(err);
    throw new Error(UNCONFIRMED);
  }
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch (e) {
    // A proxy's HTML error page is not the kernel's JSON: the status still decides, so a restart reads as one.
    if (res.ok) throw e;
  }
  if (res.status === 401) {
    if (isBody(data) && data.code === "signed_out") {
      ended = true;
      for (const f of endedListeners) f();
    }
    throw new SignInRequired();
  }
  const refusal = isBody(data) ? data : undefined;
  // The held kernel says so; a gateway answer with no refusal body, or Caddy's own "unavailable" one, is the proxy's, not the kernel's.
  const updating = refusal?.code === "updating" || (GATEWAY.has(res.status) && (!refusal || refusal.code === "unavailable"));
  if (updating && method === "GET") throw new Restarting(new HttpStatusError(res.status, refusal ?? { code: "http_error", why: `the board answered ${res.status}` }));
  // The held kernel refused before running anything, so unlike a dropped answer this write can simply be sent again.
  if (refusal?.code === "updating") throw new HttpStatusError(res.status, { code: "updating", why: "AidenHQ is updating. Nothing was sent; try again in a moment." });
  if (updating) throw new Error(UNCONFIRMED);
  if (!res.ok) throw new HttpStatusError(res.status, isBody(data) ? data : { code: "http_error", why: `the board answered ${res.status}` });
  return data as T;
}

const query = (params?: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
};

/** Path segments are encoded here, so a caller never builds a path from raw ids. */
export const path = (strings: TemplateStringsArray, ...parts: string[]) =>
  strings.reduce((out, s, i) => out + s + (i < parts.length ? encodeURIComponent(parts[i]!) : ""), "");

export const kernel = {
  get: <T>(p: string, params?: Record<string, string | number | undefined>, timeoutMs?: number) => call<T>("GET", p + query(params), undefined, timeoutMs),
  post: <T>(p: string, body: unknown = {}, timeoutMs?: number) => call<T>("POST", p, body, timeoutMs),
  put: <T>(p: string, body: unknown = {}) => call<T>("PUT", p, body),
  patch: <T>(p: string, body: unknown = {}) => call<T>("PATCH", p, body),
  del: <T>(p: string) => call<T>("DELETE", p),
};
