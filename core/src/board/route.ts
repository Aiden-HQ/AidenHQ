import { z } from "zod";
import type { Refusal, UserId, WorkspaceId } from "../kinds/index.ts";

// Who may call a route, each checked its own way (Decision 12): the owner's session cookie (plus the CSRF check on
// mutations), the owner MCP's OAuth bearer, a paired device key, or nothing (the route checks its own single-use state).
type RouteAuth = "session" | "bearer" | "device" | "none";
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Via = "board" | "mcp";

export type Ctx<I = unknown> = {
  ws: WorkspaceId;
  user?: UserId;
  device?: string;
  via: Via;
  input: I;
  // `:name` segments of the route's path.
  params: Record<string, string>;
  req: Request;
};

// A JSON route: the gate parses `input` (query string for GET, JSON body otherwise), calls `handle`, parses the answer
// with `output`, and turns a returned Refusal into its status with `{ code, why, ...extra }`.
export type Route = {
  method: Method;
  path: string;
  auth: RouteAuth;
  output: z.ZodType;
  // The owner MCP's tool name when this route is also an owner tool (Task 11).
  tool?: string;
  handle(ctx: Ctx): Promise<unknown>;
};

// A route that answers with its own Response: SSE, frames, redirects, static files, Better Auth's OAuth endpoints.
export type RawRoute = {
  method: Method;
  path: string;
  auth: RouteAuth;
  raw(req: Request, ctx: Omit<Ctx<undefined>, "input">): Promise<Response>;
};

export type AnyRoute = Route | RawRoute;
export const isRaw = (r: AnyRoute): r is RawRoute => "raw" in r;

// Extra query keys (a cache buster) are dropped.
export const NoInput = z.object({});

type Def<S extends z.ZodType> = {
  method: Method;
  path: string;
  auth: RouteAuth;
  // `NoInput` for a route that takes none.
  input: S;
  output: z.ZodType;
  tool?: string;
  handle(ctx: Ctx<z.infer<S>>): Promise<unknown>;
};

/** The request's input didn't match the route's schema (a handler's own parse failure stays an error). */
export class InputError extends Error {
  readonly errors: { field: string; message: string }[];
  constructor(errors: { field: string; message: string }[]) {
    super("invalid_input");
    this.errors = errors;
  }
}

/** One typed route: its handler sees the parsed input; the gate sees one shape for every route. */
export function route<S extends z.ZodType>(d: Def<S>): Route {
  const input = d.input;
  return {
    method: d.method,
    path: d.path,
    auth: d.auth,
    output: d.output,
    ...(d.tool ? { tool: d.tool } : {}),
    handle: (ctx) => {
      const parsed = input.safeParse(ctx.input);
      if (!parsed.success) throw new InputError(parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })));
      return d.handle({ ...ctx, input: parsed.data });
    },
  };
}

export const isRefusal = (v: unknown): v is Refusal & Record<string, unknown> =>
  typeof v === "object" && v !== null && "kind" in v && v.kind === "refused" && "code" in v && typeof v.code === "string";

// A conflict the caller can resolve by reloading answers 409; a missing thing 404; a forbidden one 403; the rest 422.
const CONFLICT = new Set(["wrong_release", "stale_base", "changed_since", "rating_changed", "duplicate", "already_decided", "stale", "chat_busy", "chat_taken", "moved"]);
const MISSING = new Set(["not_found", "unknown_task", "unknown_agent", "unknown_module", "unknown_connection"]);
const FORBIDDEN = new Set(["not_owner", "forbidden", "oidc_only", "needs_owner_authority"]);
export function statusOf(code: string): number {
  if (code === "rate_limited") return 429;
  if (CONFLICT.has(code)) return 409;
  if (MISSING.has(code)) return 404;
  if (FORBIDDEN.has(code)) return 403;
  return 422;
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
