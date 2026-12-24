import { NeedsAuthorization, retryAfterMs, z, type HostApi, type PlanRequest } from "@aidenhq/core-sdk";

// Google's REST APIs as module code reaches them: reads through the kernel's `http.fetch` with the invocation's own
// credential, writes as planned requests the kernel sends. The worker never holds a token.

/** Where each Google API lives. Production uses Google's hosts; a test points them all at its fake vendor. */
export type Api = { www: string; gmail: string; docs: string; sheets: string; slides: string };
export const GOOGLE: Api = {
  www: "https://www.googleapis.com",
  gmail: "https://gmail.googleapis.com",
  docs: "https://docs.googleapis.com",
  sheets: "https://sheets.googleapis.com",
  slides: "https://slides.googleapis.com",
};

/** The signed-in user's Gmail API root. */
export const gmailRoot = (g: { api: Api }) => `${g.api.gmail}/gmail/v1/users/me`;
/** Gmail's profile answer: the mailbox's address. */
export const Profile = z.looseObject({ emailAddress: z.string() });

/** A Google answer that was not a success, with its HTTP status (404 gone, 409 an id already taken, 412 a changed ETag). */
export class GoogleApiError extends Error {
  readonly status: number;
  /** Google's own machine-readable reasons (`notFound`, `insufficientFilePermissions`), one per error in the answer. */
  readonly reasons: string[];
  /** What Google's `Retry-After` asked for, when it sent one. */
  readonly retryAfterMs: number | undefined;
  constructor(message: string, status: number, reasons: string[] = [], retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.reasons = reasons;
    this.retryAfterMs = retryAfterMs;
  }
}

type Params = Record<string, string | number | boolean | undefined>;
const withParams = (url: string, params: Params) => {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, String(v));
  return u.toString();
};

/** Keep one stalled vendor request inside the source call budget so its failure is observed and retried. */
export const GOOGLE_REQUEST_TIMEOUT_MS = 30_000;

const Reason = z.looseObject({ error: z.looseObject({ errors: z.array(z.looseObject({ reason: z.string().optional() })).optional() }) });
function reasonOf(body: string): string[] {
  try {
    return (Reason.parse(JSON.parse(body)).error.errors ?? []).flatMap((e) => (e.reason ? [e.reason] : []));
  } catch {
    return [];
  }
}

// Google reports some rate limits as a 403 naming one (`rateLimitExceeded`, `userRateLimitExceeded`, `quotaExceeded`),
// and a Retry-After asks for a wait whatever the status says.
const RATE_LIMIT_REASON = /rateLimitExceeded|quotaExceeded/i;

/** Whether Google refused the call for a rate or quota limit: a 429, or a 403 naming one or asking for a wait. */
export const rateLimited = (err: unknown): boolean =>
  err instanceof GoogleApiError &&
  (err.status === 429 || (err.status === 403 && (err.retryAfterMs !== undefined || RATE_LIMIT_REASON.test(err.message) || err.reasons.some((r) => RATE_LIMIT_REASON.test(r)))));

function problem(status: number, body: string, headers: Record<string, string> = {}): GoogleApiError {
  // Google's own words for the most common account problems, so the agent can say what the owner should change.
  const hint = status === 401 ? " The Google sign-in lapsed: reconnect the account on the Connections page." : status === 403 ? " Google refused: the account may lack the scope, or the API is off in its Cloud project." : "";
  return new GoogleApiError(`Google API ${status}: ${body.slice(0, 300)}${hint}`, status, reasonOf(body), retryAfterMs(headers));
}

// Every answer is parsed with the caller's schema: Google's documented shape, loose where Google adds fields.
export type Google = {
  api: Api;
  get<S extends z.ZodType>(schema: S, url: string, params?: Params): Promise<z.infer<S>>;
  /** A body as text, at most `maxBytes` (cut back to a whole character): a file export. */
  getText(url: string, params?: Params, maxBytes?: number, o?: { range?: boolean }): Promise<{ text: string; truncated: boolean }>;
  /** A POST the manifest declares as a read (`http.read_posts`): Calendar's freeBusy. */
  readPost<S extends z.ZodType>(schema: S, url: string, body: unknown): Promise<z.infer<S>>;
};

export function client(ctx: Pick<HostApi, "http">, api: Api): Google {
  const call = async (url: string, method: "GET" | "POST", body?: unknown, extra: Record<string, string> = {}) => {
    const res = await ctx.http.fetch({
      url, method, timeout_ms: GOOGLE_REQUEST_TIMEOUT_MS, credential: true,
      headers: { accept: "application/json", ...extra, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // A 401 is a sign-in only the owner can renew: a source's pass waits on it instead of retrying every hour.
    if (res.status === 401) throw new NeedsAuthorization({ cause: "expired", message: problem(res.status, res.body).message.slice(0, 1000) });
    if (res.status < 200 || res.status > 299) throw problem(res.status, res.body, res.headers);
    return res.body;
  };
  const json = <S extends z.ZodType>(schema: S, text: string): z.infer<S> => {
    const r = schema.safeParse(text ? JSON.parse(text) : undefined);
    if (!r.success) throw new GoogleApiError(`Google answered in an unexpected shape: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 300)}`, 502);
    return r.data;
  };
  return {
    api,
    get: async (schema, url, params = {}) => json(schema, await call(withParams(url, params), "GET")),
    async getText(url, params = {}, maxBytes = 2_000_000, o = {}) {
      // A byte range asks Google for no more than the page needs, so a large file never meets the kernel's body limit.
      const text = await call(withParams(url, params), "GET", undefined, o.range ? { range: `bytes=0-${maxBytes}` } : {}).catch((err: unknown) => {
        // An empty file has no byte 0 to start a range at.
        if (o.range && err instanceof GoogleApiError && err.status === 416) return "";
        throw err;
      });
      const buf = Buffer.from(text, "utf8");
      if (buf.length <= maxBytes) return { text, truncated: false };
      let end = maxBytes;
      while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
      return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
    },
    readPost: async (schema, url, body) => json(schema, await call(url, "POST", body)),
  };
}

/** A JSON write request, its query values as text. */
export function request(method: PlanRequest["method"], url: string, o: { query?: Params; body?: unknown; headers?: Record<string, string> } = {}): PlanRequest {
  const query = Object.fromEntries(Object.entries(o.query ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
  return { method, path: url, ...(Object.keys(query).length ? { query } : {}), ...(o.body === undefined ? {} : { body: o.body }), ...(o.headers ? { headers: o.headers } : {}) };
}

/** An answer, or undefined when Google no longer holds the thing (404). */
export const unlessGone = <T>(read: Promise<T>): Promise<T | undefined> => read.catch((err: unknown) => (err instanceof GoogleApiError && err.status === 404 ? undefined : Promise.reject(err)));

/** A Drive, Docs or Sheets link's file id (`/d/<id>`), a `?id=` link's, or the id itself. */
export const fileIdFrom = (input: string): string => /\/d\/([A-Za-z0-9_-]+)/.exec(input)?.[1] ?? /[?&#]id=([A-Za-z0-9_-]+)/.exec(input)?.[1] ?? input.trim();

/** What module code says when the owner's words or Google's state make a call impossible: the agent reads it. */
export { Refused } from "@aidenhq/core-sdk";
