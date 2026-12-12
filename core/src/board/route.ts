import type { z } from "zod";
import { RefusalBody, ROUTES, type RouteAuth, type RouteKey, type Routes, type RouteSpec } from "./contract.ts";
import { refuse, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import type { ToolResult } from "../writes/index.ts";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type Method = (typeof METHODS)[number];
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

// What every route carries besides its handler: its place, its credential and its bounds (contract.ts `RouteSpec`).
type Common = { method: Method; path: string; auth: RouteAuth; boardOnly?: true; csrf?: "strict" | "scripts"; door?: "password" | "oidc"; maxBody?: number; seconds?: number };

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

/** The request's input didn't match the route's schema (a handler's own parse failure stays an error). */
export class InputError extends Error {
  readonly errors: { field: string; message: string }[];
  constructor(errors: { field: string; message: string }[]) {
    super("invalid_input");
    this.errors = errors;
  }
}

// The context a key's handler sees: its input as its schema parses it, and the caller its auth proves.
type HandlerCtx = { [K in RouteKey]: Ctx<z.output<Routes[K]["input"]>, Routes[K]["auth"]> };

/** A route of the table bound to its handler; the gate sees one shape for every route. */
export function on<K extends RouteKey>(key: K, handle: (ctx: HandlerCtx[K]) => Promise<unknown>): Route {
  const spec: RouteSpec = ROUTES[key];
  const [m, path = ""] = key.split(" ");
  const method = METHODS.find((x) => x === m);
  if (!method) throw new Error(`board: the route key ${key} names no method`);
  const r = { method, path, auth: spec.auth };
  return {
    ...spec,
    ...r,
    handle: (ctx) => {
      if (!proves(spec.auth, ctx)) throw unproven(r);
      const parsed = spec.input.safeParse(ctx.input);
      if (!parsed.success) throw new InputError(parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })));
      // as: the key's own input schema parsed `input`, and `proves` checked the caller carries what the key's auth names
      return handle({ ...ctx, input: parsed.data } as HandlerCtx[K]);
    },
  };
}

// The routes the owner may call in process (the owner MCP's tools, module pages): what each takes and answers.
type OwnerRoutes = { [K in RouteKey as Routes[K]["auth"] extends "session" ? K : never]: { in: z.input<Routes[K]["input"]>; out: z.output<Routes[K]["output"]> } };
type OwnerKey = keyof OwnerRoutes;
/** One owner route in process: its contract-parsed answer, or its refusal. */
// An input with only optional fields may be left out.
type Optional<T> = T extends Record<string, never> ? true : Partial<T> extends T ? true : false;
type CallOpts<K extends OwnerKey> = { params?: Record<string, string> } & (Optional<OwnerRoutes[K]["in"]> extends true ? { input?: OwnerRoutes[K]["in"] } : { input: OwnerRoutes[K]["in"] });
export type OwnerCall = <K extends OwnerKey>(key: K, ...[c]: Optional<OwnerRoutes[K]["in"]> extends true ? [c?: CallOpts<K>] : [c: CallOpts<K>]) => Promise<OwnerRoutes[K]["out"] | Refusal>;

/** The owner's routes in process as `user`, as the web's request would reach them: never one that checks another credential. */
export function ownerCaller(routes: AnyRoute[]): (ws: WorkspaceId, user: UserId, origin: string) => OwnerCall {
  const table = new Map(routes.flatMap((r) => (isRaw(r) ? [] : [[`${r.method} ${r.path}`, r] as const])));
  return (ws, user, origin) => async (key, c?: { params?: Record<string, string>; input?: unknown }) => {
    const r = table.get(key);
    if (!r || r.auth !== "session") throw new Error(`board: no owner route ${key}`);
    if (r.boardOnly) return refuse("board_only", "the owner does this on the Board's own page");
    let out: unknown;
    try {
      out = await r.handle({ ws, user, via: "mcp", input: c?.input ?? {}, params: c?.params ?? {}, req: new Request(`${origin}${r.path}`) });
    } catch (err) {
      if (!(err instanceof InputError)) throw err;
      return refuse("invalid_input", err.errors.map((e) => `${e.field || "input"}: ${e.message}`).join("; "));
    }
    if (isRefusal(out)) return out;
    // What the web would receive: wire JSON, parsed by the route's own contract. A mismatch is the kernel's fault.
    const parsed = r.output.safeParse(JSON.parse(JSON.stringify(bodyOf(out))));
    if (!parsed.success) throw new Error(`board: ${key} answered outside its contract: ${parsed.error.message}`);
    // as: the key's own output schema parsed the answer
    return parsed.data as OwnerRoutes[typeof key]["out"];
  };
}

/** The owner routes of the table that `routes` leaves without a handler: a tool or page calling one would fail on the owner's call. */
export function unboundOwnerRoutes(routes: AnyRoute[]): string[] {
  const bound = new Set(routes.map((r) => `${r.method} ${r.path}`));
  return Object.entries(ROUTES).flatMap(([key, r]) => (r.auth === "session" && !bound.has(key) ? [key] : []));
}

/** A route that answers with its own Response, its context typed by its auth as `on`'s is. */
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

export function refusalBody(r: Refusal & Record<string, unknown>): RefusalBody {
  const { kind: _kind, ...rest } = r;
  return RefusalBody.parse(rest);
}
