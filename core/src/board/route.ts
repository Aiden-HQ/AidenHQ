import { z } from "zod";
import { refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import type { ToolResult } from "../writes/index.ts";

// Who may call a route, each checked its own way (Decision 12): the owner's session cookie (plus the CSRF check on
// mutations), the owner MCP's OAuth bearer, a paired device key, or nothing (the route checks its own single-use state).
type RouteAuth = "session" | "bearer" | "device" | "none";
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Via = "board" | "mcp";

// What the gate proved of the caller: every credentialed route has its user, a device route its device too.
type Who = {
  none: { user?: undefined; device?: undefined };
  session: { user: UserId; device?: undefined };
  bearer: { user: UserId; device?: undefined };
  device: { user: UserId; device: string };
};

type Base = {
  ws: WorkspaceId;
  via: Via;
  // `:name` segments of the route's path.
  params: Record<string, string>;
  req: Request;
};
// A handler's context: its route's auth decides whether `user` (and `device`) are there.
export type Ctx<I = unknown, A extends RouteAuth = RouteAuth> = Base & { input: I } & Who[A];
// What a caller hands any route; the route checks it carries what its auth proves.
type CallerCtx = Base & { user?: UserId | undefined; device?: string | undefined };
type AnyCtx = CallerCtx & { input: unknown };
type RawCtx<A extends RouteAuth> = Base & Who[A];

const proves = <A extends RouteAuth, C extends CallerCtx>(auth: A, ctx: C): ctx is C & Who[A] =>
  auth === "none" || (ctx.user !== undefined && (auth !== "device" || ctx.device !== undefined));
const unproven = (r: { method: Method; path: string }) => new Error(`board: ${r.method} ${r.path} was called without its credential`);

type Common = {
  method: Method;
  path: string;
  auth: RouteAuth;
  // Never through the owner MCP: the owner does this on the Board's own page.
  boardOnly?: true;
  // A credential-free mutation guarded as a cookie one is: `strict` like a session's; `scripts` also lets a
  // request with no Origin through (a sign-in that sets the session cookies may come from a script with no browser headers).
  csrf?: "strict" | "scripts";
  // A way in that `login: oidc` closes (`password`: a password, an authenticator or a setup link), or one only it opens (`oidc`),
  // read from the committed policy on every request.
  door?: "password" | "oidc";
  // The listener's bounds for this route: its body in bytes (1 MiB unless set) and the seconds its answer may take.
  maxBody?: number;
  seconds?: number;
};

// A task attachment: 25 MiB decoded, sent base64 inside JSON (4/3 of it, plus the fields), by the Board or the owner MCP's attach_file.
export const UPLOAD_MAX = 34 * 1024 * 1024;

// A JSON route: the gate parses `input` (query string for GET, JSON body otherwise), calls `handle`, parses the answer
// with `output`, and turns a returned Refusal into its status with `{ code, why, ...extra }`.
export type Route = Common & {
  output: z.ZodType;
  // The status of a refusal code this route answers other than `statusOf` does; `*` is every code not named here or there.
  statuses?: Record<string, number>;
  handle(ctx: AnyCtx): Promise<unknown>;
};

// A route that answers with its own Response: SSE, frames, redirects, static files, Better Auth's OAuth endpoints.
export type RawRoute = Common & {
  raw(req: Request, ctx: CallerCtx): Promise<Response>;
};

export type AnyRoute = Route | RawRoute;
export const isRaw = (r: AnyRoute): r is RawRoute => "raw" in r;

// Extra query keys (a cache buster) are dropped.
export const NoInput = z.object({});

type Def<S extends z.ZodType, A extends RouteAuth> = {
  method: Method;
  path: string;
  auth: A;
  boardOnly?: true;
  csrf?: "strict" | "scripts";
  door?: "password" | "oidc";
  maxBody?: number;
  seconds?: number;
  statuses?: Record<string, number>;
  // `NoInput` for a route that takes none.
  input: S;
  output: z.ZodType;
  handle(ctx: Ctx<z.infer<S>, A>): Promise<unknown>;
};

/** The request's input didn't match the route's schema (a handler's own parse failure stays an error). */
export class InputError extends Error {
  readonly errors: { field: string; message: string }[];
  constructor(errors: { field: string; message: string }[]) {
    super("invalid_input");
    this.errors = errors;
  }
}

/** One typed route: its handler sees the parsed input and the caller its auth proves; the gate sees one shape for every route. */
export function route<S extends z.ZodType, A extends RouteAuth>(d: Def<S, A>): Route {
  const { input, handle, ...rest } = d;
  return {
    ...rest,
    handle: (ctx) => {
      if (!proves(d.auth, ctx)) throw unproven(d);
      const parsed = input.safeParse(ctx.input);
      if (!parsed.success) throw new InputError(parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })));
      return handle({ ...ctx, input: parsed.data });
    },
  };
}

/** A route that answers with its own Response, its context typed by its auth as `route`'s is. */
export function rawRoute<A extends RouteAuth>(d: Common & { auth: A; raw(req: Request, ctx: RawCtx<A>): Promise<Response> }): RawRoute {
  const { raw, ...rest } = d;
  return {
    ...rest,
    raw: (req, ctx) => {
      if (!proves(d.auth, ctx)) throw unproven(d);
      return raw(req, ctx);
    },
  };
}

/** A route's answer that also sets cookies (a session issued or ended); the gate sends `body` as any answer and adds them. */
export class WithCookies {
  readonly body: unknown;
  readonly cookies: string[];
  constructor(body: unknown, cookies: string[]) {
    this.body = body;
    this.cookies = cookies;
  }
}
/** The answer's body, whatever cookies it set: what a caller in process (the owner MCP) reads. */
export const bodyOf = (out: unknown): unknown => (out instanceof WithCookies ? out.body : out);

/** A write or read that did not answer ok, as the refusal its caller reads: its own refusal, `tool_failed` with the error, or `delivery_unknown` saying what may or may not have happened. */
export const refusalOf = (r: Exclude<ToolResult, { kind: "ok" }>, unknown: string): Refusal =>
  r.kind === "refused" ? refuse(r.code, r.why) : r.kind === "failed" ? refuse("tool_failed", r.error.slice(0, 300)) : refuse("delivery_unknown", unknown);

export const isRefusal = (v: unknown): v is Refusal & Record<string, unknown> =>
  typeof v === "object" && v !== null && "kind" in v && v.kind === "refused" && "code" in v && typeof v.code === "string";

// A conflict the caller can resolve by reloading answers 409; a missing thing 404; a forbidden one 403; the rest 422.
const CONFLICT = new Set(["wrong_release", "stale_base", "changed_since", "rating_changed", "duplicate", "already_decided", "stale", "chat_busy", "chat_taken", "moved"]);
const MISSING = new Set(["not_found", "unknown_task", "unknown_agent", "unknown_module", "unknown_connection"]);
const FORBIDDEN = new Set(["not_owner", "forbidden", "oidc_only", "needs_owner_authority"]);
// A route's own `statuses` come first; its `*` stands for every other code.
export function statusOf(code: string, statuses: Record<string, number> = {}): number {
  const own = statuses[code];
  if (own !== undefined) return own;
  if (code === "rate_limited") return 429;
  if (CONFLICT.has(code)) return 409;
  if (MISSING.has(code)) return 404;
  if (FORBIDDEN.has(code)) return 403;
  return statuses["*"] ?? 422;
}

// The refusal as the web and the owner MCP see it: code, why, and a SaveRefusal's subject, value and rev.
export const RefusalBody = z.object({
  code: z.string(),
  why: z.string(),
  subject: z.string().optional(),
  value: z.unknown().optional(),
  rev: z.number().optional(),
  errors: z.array(z.object({ field: z.string(), message: z.string() })).optional(),
});
export type RefusalBody = z.infer<typeof RefusalBody>;
export function refusalBody(r: Refusal & Record<string, unknown>): RefusalBody {
  const { kind: _kind, ...rest } = r;
  return RefusalBody.parse(rest);
}
