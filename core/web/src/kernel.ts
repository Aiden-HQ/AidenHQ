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
}

const isBody = (v: unknown): v is RefusalBody =>
  typeof v === "object" && v !== null && "code" in v && typeof v.code === "string" && "why" in v && typeof v.why === "string";

async function call<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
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
    throw e;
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
