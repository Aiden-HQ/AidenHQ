import type { Handler } from "../http/index.ts";
import type { Identity } from "../identity/index.ts";
import type { Refusal, UserId, WorkspaceId } from "../kinds/index.ts";
import { setCookies } from "./cookies.ts";
import { bodyOf, InputError, isRaw, isRefusal, refusalBody, statusOf, WithCookies, type AnyRoute, type Ctx } from "./route.ts";
import { log } from "../kinds/index.ts";

// The board's headers; `frame-src 'self'` keeps module page frames on this origin.
export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};
// The paired device's key, on `auth: "device"` routes only.
export const DEVICE_HEADER = "x-aidenhq-device";

export type Gate = {
  identity: Pick<Identity, "session" | "bearer" | "device">;
  // The install's workspace, for `none` routes.
  ws: WorkspaceId;
  // The board's own origin: the one Origin a cookie mutation may come from, and the base of a bearer's resource.
  origin(): string;
  // The committed login policy (`login: oidc` closes the password doors and opens the OIDC ones).
  login(): Promise<"password" | "oidc">;
};

type Who = { ws: WorkspaceId; user?: UserId; device?: string };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...SECURITY_HEADERS, "cache-control": "no-store", ...headers } });
// A 429 says when to try again.
export const refused = (status: number, r: Refusal & Record<string, unknown>) => json(status, refusalBody(r), status === 429 ? { "retry-after": "1" } : {});
const bearerOf = (req: Request) => /^Bearer (\S{1,2000})$/.exec(req.headers.get("authorization") ?? "")?.[1];

// A cookie can ride a request another site makes, so a cookie mutation must prove it came from this origin's own page:
// a JSON body (a cross-site form can't send one without a preflight) and exactly this Origin. SameSite doesn't stop a sibling
// host of the same site (an app), and a browser always sends Origin on a non-GET fetch, so a missing one is refused, except
// in `scripts` mode: a route that only sets the session cookies (sign-in) also takes a script's request with no Origin.
function fromPage(req: Request, origin: string, mode: "strict" | "scripts"): boolean {
  const type = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  const from = req.headers.get("origin");
  return type === "application/json" && (from === origin || (mode === "scripts" && from === null));
}
const CROSS_SITE = { code: "cross_site", why: "this request didn't come from the board's own page" };

// `Secure` on every cookie a raw route sets, when the board is served over https.
function finish(res: Response, https: boolean): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
  if (https) {
    const cookies = out.headers.getSetCookie();
    out.headers.delete("set-cookie");
    for (const c of cookies) out.headers.append("set-cookie", /;\s*secure\b/i.test(c) ? c : `${c}; Secure`);
  }
  return out;
}

async function inputOf(req: Request): Promise<{ ok: true; value: unknown } | { ok: false }> {
  if (req.method === "GET" || req.method === "DELETE") return { ok: true, value: Object.fromEntries(new URL(req.url).searchParams) };
  const text = await req.text();
  if (!text) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const OIDC_ONLY = { code: "oidc_only", why: "this install signs in with its OIDC provider only" };

/** The one gate, for each route the listener matched: its own credential check, the CSRF check on cookie mutations, its door, Zod in and out, refusals as statuses. */
export function boardGate(gate: Gate): (route: AnyRoute) => Handler {
  // Each credential is read only on the routes that take it: a cookie never opens a bearer route, nor a bearer a cookie one.
  const who = async (req: Request, route: AnyRoute, origin: string, fresh: string[]): Promise<Who | Response> => {
    switch (route.auth) {
      case "none":
        if (route.csrf && !fromPage(req, origin, route.csrf)) return json(403, CROSS_SITE);
        return { ws: gate.ws };
      case "session": {
        const s = await gate.identity.session(req.headers.get("cookie") ?? "", true);
        // A credential of another workspace in the same store is no credential here (this listener serves `gate.ws` only).
        if (!s || s.workspace !== gate.ws) return json(401, { code: "signed_out", why: "sign in" });
        if (s.role !== "owner") return json(403, { code: "not_owner", why: "only the owner uses the board" });
        if (req.method !== "GET" && !fromPage(req, origin, "strict")) return json(403, CROSS_SITE);
        // A read that extended the session carries the cookie to re-send, so the browser's expires with the row.
        if (s.fresh) fresh.push(...setCookies(s.fresh));
        return { ws: s.workspace, user: s.user };
      }
      case "bearer": {
        const token = bearerOf(req);
        const g = token ? await gate.identity.bearer(token, `${origin}${route.path}`) : undefined;
        if (!g || g.ws !== gate.ws) return json(401, { code: "signed_out", why: "a valid bearer for this resource" }, { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` });
        return { ws: g.ws, user: g.user };
      }
      case "device": {
        const key = req.headers.get(DEVICE_HEADER);
        const d = key ? await gate.identity.device(key) : undefined;
        if (!d || d.workspace !== gate.ws) return json(401, { code: "unpaired", why: "this device isn't paired" });
        return { ws: d.workspace, user: d.user, device: d.device };
      }
      default: {
        const never: never = route.auth;
        return never;
      }
    }
  };

  const serve = async (r: AnyRoute, req: Request, params: Record<string, string>, fresh: string[]): Promise<Response> => {
    const origin = gate.origin();
    // A door the policy closes is shut before any credential is read, as if the route weren't there for `oidc`.
    if (r.door) {
      const login = await gate.login();
      if (r.door === "password" && login === "oidc") return json(403, OIDC_ONLY);
      if (r.door === "oidc" && login !== "oidc") return json(404, { code: "not_found", why: "no such route" });
    }
    const w = await who(req, r, origin, fresh);
    if (w instanceof Response) return w;
    const via = r.auth === "bearer" ? "mcp" : "board";
    const ctx: Omit<Ctx<undefined>, "input"> = { ...w, via, params, req };
    if (isRaw(r)) return finish(await r.raw(req, ctx), origin.startsWith("https:"));
    const input = await inputOf(req);
    if (!input.ok) return json(400, { code: "invalid_input", why: "the body isn't JSON" });
    let out: unknown;
    try {
      out = await r.handle({ ...ctx, input: input.value });
    } catch (err) {
      if (!(err instanceof InputError)) throw err;
      return json(400, { code: "invalid_input", why: "the input doesn't match", errors: err.errors });
    }
    if (isRefusal(out)) return refused(statusOf(out.code, r.statuses), out);
    const parsed = r.output.safeParse(bodyOf(out));
    if (!parsed.success) {
      log("error", "board", "a route's answer didn't match its contract", [r.method, r.path, parsed.error.message]);
      return json(500, { code: "internal", why: "the kernel's answer didn't match its contract" });
    }
    const res = json(200, parsed.data);
    if (!(out instanceof WithCookies)) return res;
    for (const c of out.cookies) res.headers.append("set-cookie", c);
    return finish(res, origin.startsWith("https:"));
  };

  return (route) => async (req, params) => {
    const fresh: string[] = [];
    const res = await serve(route, req, params, fresh);
    if (!fresh.length) return res;
    const out = new Response(res.body, res);
    // A route that replaces the session itself (a password change) already set that cookie: its answer stands.
    const set = new Set(out.headers.getSetCookie().map((c) => c.split("=")[0]));
    for (const c of fresh) if (!set.has(c.split("=")[0])) out.headers.append("set-cookie", c);
    return out;
  };
}
