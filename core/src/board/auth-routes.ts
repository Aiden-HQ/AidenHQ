import { z } from "zod";
import { createOidc, type Identity, type OidcSettings } from "../identity/index.ts";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { LoginPolicy } from "../settings/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { Writes } from "../writes/index.ts";
import {
  BackupCodes,
  BackupCodesInput,
  ConsentInput,
  Decided,
  DeviceDecision,
  McpClients,
  Sessions,
  SessionView,
  SignInInput,
  SignInOptions,
  SigninStarted,
  SigninStartInput,
  SigninStatus,
  Ok,
} from "./contract.ts";
import { refused } from "./http.ts";
import { NoInput, route, type AnyRoute, type RawRoute } from "./route.ts";
import type { SigninPort } from "./signin-port.ts";

export type AuthDeps = {
  store: Store;
  identity: Identity;
  writes: Pick<Writes, "decide">;
  ws: WorkspaceId;
  origin(): string;
  // Live settings (the coordinator binds `SettingsView.get`): `login` and `oidc_*` are read on every request.
  settingOf(ws: WorkspaceId, key: string): unknown;
  // The same policy from its rows (`settings.login`), read again where a session is issued.
  login(tx: Tx, ws: WorkspaceId): Promise<LoginPolicy>;
  secret(name: string): string;
  signin: SigninPort;
  // openid-client request options (tests only: the fake issuer speaks http).
  oidcExecute?: Parameters<typeof createOidc>[0]["execute"];
};

const SESSION_S = 30 * 86_400;
const OIDC_ONLY = { ...refuse("oidc_only", "this install signs in with its OIDC provider only"), status: 403 };
// The routes `login: oidc` closes: every way in that needs a password, an authenticator or the first-run token
// (first run, TOTP enrolment included, is phase 7's `/v1/firstrun/*`).
const PASSWORD_DOORS = new Set(["POST /api/sign-in", "POST /api/backup-codes"]);
// The provider returns here, or to a shared relay that forwards `code` and `state` here (docs/design/access.md).
const OIDC_CALLBACK = "/auth/oidc/callback";
const Str = z.string().min(1);

// Cookie-header pairs from Better Auth as the browser keeps them; `Secure` is added by the gate over https.
const setCookies = (pairs: string, maxAge = SESSION_S) =>
  pairs.split("; ").filter((p) => p.includes("=")).map((p) => `${p}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`);
const cleared = (cookie: string) =>
  cookie.split(";").map((c) => c.trim().split("=")[0] ?? "").filter((n) => n.startsWith("better-auth.")).map((n) => `${n}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
// Only a path on this origin; anything else returns home.
const safeNext = (n: string | null | undefined) => (n && /^\/(?![/\\])[\w\-./?=&%#:~+]*$/.test(n) ? n : "/");
const redirect = (to: string, cookies: string[] = []) => {
  const h = new Headers({ location: to, "cache-control": "no-store" });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status: 302, headers: h });
};
const answer = (status: number, body: unknown, cookies: string[] = []) => {
  const h = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(JSON.stringify(body), { status, headers: h });
};
const bodyOf = async <S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S> | undefined> => {
  try {
    const r = schema.safeParse(await req.json());
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
};
const bad = () => answer(400, { code: "invalid_input", why: "the input doesn't match" });

/** Sign-in, sessions, devices, the owner MCP's OAuth server, OIDC and 3a's sign-in paths, all on the one origin. */
export function authRoutes(d: AuthDeps): { routes: AnyRoute[]; late(ws: WorkspaceId): AnyRoute[]; closed(method: string, path: string, ws: WorkspaceId): (Refusal & { status: number }) | undefined } {
  const oidcMode = (ws: WorkspaceId) => d.settingOf(ws, "login") === "oidc";
  const oidcSettings = (): OidcSettings | undefined => {
    const s = (k: string) => Str.safeParse(d.settingOf(d.ws, k)).data;
    const issuer = s("oidc_issuer");
    const clientId = s("oidc_client_id");
    const ownerSubject = s("oidc_owner_subject");
    const redirectUri = s("oidc_redirect_uri");
    if (!issuer || !clientId || !ownerSubject || !redirectUri) return undefined;
    return { issuer, clientId, ownerSubject, redirectUri, requireMfa: d.settingOf(d.ws, "oidc_require_mfa") !== false };
  };
  const oidc = createOidc({
    origin: () => d.origin(),
    settings: oidcSettings,
    secret: (n) => d.secret(n),
    signIn: (who) =>
      d.identity.oidcSession(d.ws, who, async (tx) => {
        const p = await d.login(tx, d.ws);
        return p.oidc && p.issuer === who.issuer && p.ownerSubject === who.subject && (who.mfa || !p.requireMfa);
      }),
    ...(d.oidcExecute ? { execute: d.oidcExecute } : {}),
  });
  const oauth = (req: Request, path: string) => {
    const url = new URL(req.url);
    return d.identity.oauth(d.origin()).handler(new Request(`${d.origin()}${path}${url.search}`, req));
  };
  const passthrough = (method: "GET" | "POST", path: string): RawRoute => ({ method, path, auth: "none", raw: (req) => oauth(req, path) });
  const resourceMeta = (): RawRoute["raw"] => async () =>
    Response.json({ resource: `${d.origin()}/mcp`, authorization_servers: [d.origin()], bearer_methods_supported: ["header"] });

  const routes: AnyRoute[] = [
    route({
      method: "GET",
      path: "/api/sign-in",
      auth: "none",
      input: NoInput,
      output: SignInOptions,
      handle: async ({ ws }) => ({ login: oidcMode(ws) ? "oidc" : "password", issuer: oidcMode(ws) ? (oidcSettings()?.issuer ?? null) : null }),
    }),
    {
      method: "POST",
      path: "/api/sign-in",
      auth: "none",
      raw: async (req, { ws }) => {
        const b = await bodyOf(req, SignInInput);
        if (!b) return bad();
        // An account of another workspace answers like a wrong password: this listener signs in its own workspace only.
        const r = await d.identity.signIn(b, async (own) => (own !== ws ? refuse("invalid_credentials", "the email, password or code is wrong") : (await d.store.tx((tx) => d.login(tx, ws))).oidc ? OIDC_ONLY : undefined));
        if ("kind" in r) return answer(r.code === OIDC_ONLY.code ? OIDC_ONLY.status : 401, { code: r.code, why: r.why });
        return answer(200, { ok: true }, setCookies(r.cookie));
      },
    },
    {
      method: "POST",
      path: "/api/sign-out",
      auth: "session",
      raw: async (req) => {
        const cookie = req.headers.get("cookie") ?? "";
        await d.identity.signOut(cookie);
        return answer(200, { ok: true }, cleared(cookie));
      },
    },
    route({
      method: "GET",
      path: "/api/session",
      auth: "session",
      input: NoInput,
      output: SessionView,
      handle: async ({ ws, user }) => {
        const { rows } = await d.store.pool.query("select name, role from core.users where id = $1", [user]);
        // Every session the core holds is ready: TOTP confirmed at sign-in, or the OIDC provider's second factor.
        return { user, name: rows[0]?.name, role: rows[0]?.role, ready: true, login: oidcMode(ws) ? "oidc" : "password" };
      },
    }),
    route({
      method: "GET",
      path: "/api/sessions",
      auth: "session",
      input: NoInput,
      output: Sessions,
      handle: async ({ user }) => (user ? { sessions: await d.identity.sessions(user) } : refuse("not_owner", "sign in")),
    }),
    route({
      method: "DELETE",
      path: "/api/sessions/:id",
      auth: "session",
      input: NoInput,
      output: Ok,
      handle: async ({ user, params }) => (user && (await d.identity.revokeSession(user, params.id ?? "")) ? { ok: true } : refuse("not_found", "no such session")),
    }),
    route({
      method: "GET",
      path: "/api/mcp-clients",
      auth: "session",
      input: NoInput,
      output: McpClients,
      handle: async ({ user }) => (user ? { clients: await d.identity.mcpClients(user) } : refuse("not_owner", "sign in")),
    }),
    route({
      method: "DELETE",
      path: "/api/mcp-clients/:id",
      auth: "session",
      input: NoInput,
      output: Ok,
      handle: async ({ user, params }) => (user && (await d.identity.revokeMcpClient(user, params.id ?? "")) ? { ok: true } : refuse("not_found", "no such MCP client")),
    }),
    route({
      method: "POST",
      path: "/api/backup-codes",
      auth: "session",
      input: BackupCodesInput,
      output: BackupCodes,
      handle: async ({ req, input }) => d.identity.backupCodes(req.headers.get("cookie") ?? "", input.password),
    }),
    route({
      method: "POST",
      path: "/api/decisions/:id",
      auth: "device",
      input: DeviceDecision,
      output: Decided,
      handle: async ({ ws, device, params, input }) =>
        !z.uuid().safeParse(params.id).success
          ? refuse("not_found", "no such decision")
          : device
          ? d.store.tx((tx) => d.writes.decide(tx, ws, params.id ?? "", { digest: input.digest, decision: input.decision, by: { device }, via: "device", ...(input.reason ? { reason: input.reason } : {}) }))
          : refuse("not_owner", "a paired device decides here"),
    }),

    // The owner MCP's OAuth server. Client endpoints carry the client's own credentials and Better Auth's checks.
    passthrough("GET", "/.well-known/oauth-authorization-server"),
    passthrough("POST", "/oauth2/register"),
    passthrough("POST", "/oauth2/token"),
    passthrough("POST", "/oauth2/revoke"),
    { method: "GET", path: "/.well-known/oauth-protected-resource", auth: "none", raw: resourceMeta() },
    { method: "GET", path: "/.well-known/oauth-protected-resource/mcp", auth: "none", raw: resourceMeta() },
    {
      // A browser navigation from the MCP client: a missing session goes to sign-in and back, never a bare 401.
      method: "GET",
      path: "/oauth2/authorize",
      auth: "none",
      raw: async (req) => {
        const url = new URL(req.url);
        const here = url.pathname + url.search;
        const s = await d.identity.session(req.headers.get("cookie") ?? "");
        if (!s) {
          // Opened from another site, so the SameSite=Strict cookie wasn't sent: one same-site hop brings it.
          if (req.headers.get("sec-fetch-site") === "cross-site") {
            return new Response(`<!doctype html><meta http-equiv="refresh" content="0;url=${here.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}">`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
          }
          return redirect(`/#/sign-in?next=${encodeURIComponent(here)}`);
        }
        if (s.role !== "owner") return answer(403, { code: "not_owner", why: "only the owner connects an MCP client" });
        return oauth(req, "/oauth2/authorize");
      },
    },
    {
      // The web's consent page (`#/consent`) posts the signed authorize query back with the owner's answer.
      method: "POST",
      path: "/oauth2/consent",
      auth: "session",
      raw: async (req) => {
        const b = await bodyOf(req, ConsentInput);
        if (!b) return bad();
        const h = new Headers(req.headers);
        h.set("content-type", "application/json");
        h.delete("content-length");
        return d.identity.oauth(d.origin()).handler(new Request(`${d.origin()}/oauth2/consent`, { method: "POST", headers: h, body: JSON.stringify(b) }));
      },
    },

    {
      method: "GET",
      path: "/api/sign-in/oidc",
      auth: "none",
      raw: async (req) => {
        const r = await oidc.start(safeNext(new URL(req.url).searchParams.get("next")));
        if ("kind" in r) return refused(r.status, r);
        return redirect(r.url, [r.cookie]);
      },
    },
    {
      // No session and no Origin: bound to the state cookie, the signed state and the provider's single-use code.
      method: "GET",
      path: OIDC_CALLBACK,
      auth: "none",
      raw: async (req) => {
        const r = await oidc.finish(new URL(req.url).search, req.headers.get("cookie") ?? "");
        if ("kind" in r) {
          const res = refused(r.status, r);
          res.headers.append("set-cookie", oidc.clear());
          return res;
        }
        return redirect(safeNext(r.next), [...setCookies(r.cookie), oidc.clear()]);
      },
    },

    // 3a's sign-in routes behind the owner session, for every route kind (callback, loopback, none).
    route({
      method: "POST",
      path: "/c/:connection/auth/start",
      auth: "session",
      input: SigninStartInput,
      output: SigninStarted,
      handle: async ({ ws, params, input }) => d.signin.start(ws, params.connection ?? "", { ...(input.account ? { account: input.account } : {}), returnTo: safeNext(input.returnTo) }),
    }),
    route({ method: "POST", path: "/c/:connection/auth/check", auth: "session", input: NoInput, output: SigninStatus, handle: async ({ ws, params }) => d.signin.check(ws, params.connection ?? "") }),
    route({ method: "GET", path: "/c/:connection/auth/status", auth: "session", input: NoInput, output: SigninStatus, handle: async ({ ws, params }) => d.signin.status(ws, params.connection ?? "") }),
    route({ method: "POST", path: "/c/:connection/auth/disconnect", auth: "session", input: NoInput, output: Ok, handle: async ({ ws, params }) => d.signin.disconnect(ws, params.connection ?? "") }),
  ];

  // Vendor callbacks at each declared `callbackPath`: no session and no Origin, each bound to its own single-use state.
  const late = (ws: WorkspaceId): AnyRoute[] => {
    return d.signin.routes(ws).map(({ id, callbackPath }) => ({
      method: "GET",
      path: callbackPath,
      auth: "none",
      raw: async (req) => {
        const r = await d.signin.callback(ws, id, new URL(req.url));
        if ("kind" in r) return answer(r.code === "not_found" ? 404 : 400, { code: r.code, why: r.why });
        return redirect(safeNext(r.returnTo));
      },
    }));
  };

  const closed = (method: string, path: string, ws: WorkspaceId) => {
    if (oidcMode(ws)) return PASSWORD_DOORS.has(`${method} ${path}`) || path.startsWith("/v1/firstrun/") ? OIDC_ONLY : undefined;
    return method === "GET" && (path === "/api/sign-in/oidc" || path === OIDC_CALLBACK) ? { ...refuse("not_found", "no such route"), status: 404 } : undefined;
  };

  return { routes, late, closed };
}
