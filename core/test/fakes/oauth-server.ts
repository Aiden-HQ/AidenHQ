import { createHash, randomBytes } from "node:crypto";

// A local OAuth 2.1 vendor for sign-in tests: an MCP endpoint that answers 401 naming its resource metadata (and serves a
// small MCP server, one `ping` tool, to the access tokens it issued), RFC 9728
// and RFC 8414 discovery, dynamic client registration, PKCE codes, refresh with rotation, revocation and the device
// flow. It records what it was asked so tests can count vendor calls.
// `openid`: the RFC 8414 address serves a catch-all HTML page and the metadata is only at the OpenID address.
// `nested`: the code exchange nests the user's token under `authed_user` and a refresh answers it at the top level, as
// Slack's user sign-in (oauth.v2.user.access) does.
// `flatSignIn`: with `nested`, the code exchange also answers the user's token at the top level.
// `sparse`: the authorization-server metadata omits response_types_supported (a field a sign-in never needs).
// `noTokenType`: token answers omit token_type (what some vendors leave out).
// `noRevoke`: the metadata advertises no revocation endpoint (a vendor that has none).
// `revoked200`: a revoked refresh answers HTTP 200 with `{error}` (rather than a 400), as some vendors do.
// `refuseRegistration`: dynamic registration answers 400 `invalid_redirect_uri` with this description.
// `outageRegistration`: dynamic registration answers 503 `server_error` with this description (its validation service is down).
export function oauthServer(o: { expiresIn?: number; openid?: boolean; nested?: boolean; flatSignIn?: boolean; sparse?: boolean; noTokenType?: boolean; revoked200?: boolean; noRevoke?: boolean; refuseRegistration?: string; outageRegistration?: string } = {}) {
  const clients = new Map<string, string[]>();
  const codes = new Map<string, { client: string; redirect: string; challenge: string; scope: string }>();
  const refreshes = new Map<string, string>();
  const devices = new Map<string, { user: string; approved: boolean; client: string }>();
  const stats = { register: 0, refresh: 0, tokens: 0, followed: 0, deviceClients: [] as string[], revoked: [] as string[], registered: [] as unknown[], grants: [] as string[], mcp: [] as { method: string; token: string | undefined }[] };
  const issued = new Set<string>();
  // `hold`: a refresh answers only once the test releases it.
  // `redirect`: the token endpoint answers a same-origin 307, which a client must not follow.
  // `clientSecret`: the code exchange must carry exactly this secret (in the body or as Basic auth), else invalid_client.
  // `tokenBody`: the token endpoint answers 200 with this raw text instead of a token.
  // `failRefresh`: the next N refresh calls answer `failStatus` (a token endpoint outage), then a refresh succeeds.
  // `rateLimit`: every refresh answers 429. `failThenRefuse`: the first refresh answers `failStatus`, the next invalid_grant.
  // `mcp`: how the MCP endpoint answers a request with an issued token (a status, or once `hold` resolves as usual); `toolResult`:
  // what a tools/call answers.
  // `refuseWith`: every refresh answers this status, naming `error` when given. `refreshBody`: a refresh answers 200 with this
  // JSON instead of a token, and a refresh token it carries is one the vendor takes from then on.
  const cfg: { expiresIn: number; revoked: boolean; redirect: boolean; revokeStatus: number; clientSecret?: string; tokenBody?: string; hold?: Promise<void>; failRefresh: number; failStatus: number; rateLimit: boolean; failThenRefuse: boolean; bot?: string; /** What the HTTP API at `/api` answers (a 404 by default). */ apiStatus?: number; refuseWith?: { status: number; error?: string }; refreshBody?: Record<string, unknown>; mcp?: (r: { method: string; token: string }) => { status: number } | { hold: Promise<void> } | undefined; toolResult?: unknown } = { expiresIn: o.expiresIn ?? 3600, revoked: false, redirect: false, revokeStatus: 200, failRefresh: 0, failStatus: 502, rateLimit: false, failThenRefuse: false };
  let n = 0;
  const pair = (client: string) => {
    n += 1;
    const refresh = `rt-${n}-${randomBytes(4).toString("hex")}`;
    refreshes.set(refresh, client);
    issued.add(`at-${n}`);
    return { access_token: `at-${n}`, refresh_token: refresh, ...(o.noTokenType ? {} : { token_type: "Bearer" }), expires_in: cfg.expiresIn, scope: "read" };
  };
  const issue = (client: string, grant?: string) => {
    const token = pair(client);
    // Slack's dialect: a sign-in nests the user's token under authed_user; a refresh answers it flat.
    if (!o.nested) return token;
    // `cfg.bot`: the sign-in also installed the app's bot, whose token Slack answers at the top level.
    if (grant !== "refresh_token" && cfg.bot) return { ok: true, access_token: cfg.bot, token_type: "bot", authed_user: token };
    return grant === "refresh_token" || o.flatSignIn ? { ok: true, ...token, token_type: "user" } : { ok: true, authed_user: token };
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const base = url.origin;
      const form = req.method === "POST" && (req.headers.get("content-type") ?? "").includes("form") ? new URLSearchParams(await req.text()) : undefined;
      switch (url.pathname) {
        case "/mcp": {
          const auth = req.headers.get("authorization") ?? "";
          const token = auth.startsWith("Bearer ") ? auth.slice(7) : undefined;
          const raw = req.method === "POST" ? await req.text() : "";
          let msg: { id?: number | string; method?: string; params?: { protocolVersion?: string } } = {};
          try {
            msg = raw ? JSON.parse(raw) : {};
          } catch {
            msg = {};
          }
          stats.mcp.push({ method: msg.method ?? req.method, token });
          if (!token || !issued.has(token)) return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` } });
          const forced = cfg.mcp?.({ method: msg.method ?? "", token });
          if (forced && "status" in forced) return new Response("forced", { status: forced.status });
          if (forced) await forced.hold;
          if (msg.id === undefined) return new Response(null, { status: 202 });
          const result =
            msg.method === "initialize" ? { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
            : msg.method === "tools/list" ? { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
            : msg.method === "tools/call" ? (cfg.toolResult ?? { content: [{ type: "text", text: "pong" }] })
            : {};
          return json({ jsonrpc: "2.0", id: msg.id, result });
        }
        case "/.well-known/oauth-protected-resource/mcp":
          return json({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["read", "write", "offline_access"] });
        case "/.well-known/oauth-authorization-server":
        case "/.well-known/openid-configuration":
          if (Boolean(o.openid) !== (url.pathname === "/.well-known/openid-configuration")) return new Response("<html>app</html>", { headers: { "content-type": "text/html" } });
          return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, ...(o.noRevoke ? {} : { revocation_endpoint: `${base}/revoke` }), registration_endpoint: `${base}/register`, device_authorization_endpoint: `${base}/device`, scopes_supported: ["read", "write", "offline_access"], ...(o.sparse ? {} : { response_types_supported: ["code"] }), ...(o.openid ? { jwks_uri: `${base}/jwks`, subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"] } : {}) });
        case "/register": {
          stats.register += 1;
          const b: unknown = await req.json();
          stats.registered.push(b);
          if (o.outageRegistration) return json({ error: "server_error", error_description: o.outageRegistration }, 503);
          if (o.refuseRegistration) return json({ error: "invalid_redirect_uri", error_description: o.refuseRegistration }, 400);
          const uris = typeof b === "object" && b !== null && "redirect_uris" in b && Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
          const id = `client-${stats.register}`;
          clients.set(id, uris);
          return json({ client_id: id, redirect_uris: uris }, 201);
        }
        case "/authorize": {
          const p = url.searchParams;
          const client = p.get("client_id") ?? "";
          const redirect = p.get("redirect_uri") ?? "";
          const allowed = clients.get(client);
          if (allowed && !allowed.includes(redirect)) return new Response("redirect_uri_mismatch", { status: 400 });
          const code = `code-${randomBytes(6).toString("hex")}`;
          codes.set(code, { client, redirect, challenge: p.get("code_challenge") ?? "", scope: p.get("scope") ?? "" });
          const back = new URL(redirect);
          back.searchParams.set("code", code);
          back.searchParams.set("state", p.get("state") ?? "");
          return new Response(null, { status: 302, headers: { location: back.toString() } });
        }
        case "/device": {
          const device = `dc-${randomBytes(6).toString("hex")}`;
          const user = randomBytes(3).toString("hex").toUpperCase();
          devices.set(device, { user, approved: false, client: form?.get("client_id") ?? "" });
          stats.deviceClients.push(form?.get("client_id") ?? "");
          return json({ device_code: device, user_code: user, verification_uri: `${base}/activate`, interval: 1, expires_in: 60 });
        }
        case "/revoke":
          // RFC 7009: the token is a form field; `revokeStatus` makes the vendor refuse or fail.
          stats.revoked.push(form?.get("token") ?? "");
          if (cfg.revokeStatus === 200) refreshes.delete(form?.get("token") ?? "");
          return json({}, cfg.revokeStatus);
        case "/token-moved":
          stats.followed += 1;
          return json({ error: "invalid_request" }, 400);
        case "/token": {
          stats.tokens += 1;
          if (cfg.redirect) return new Response(null, { status: 307, headers: { location: `${base}/token-moved` } });
          if (cfg.tokenBody !== undefined) return new Response(cfg.tokenBody, { headers: { "content-type": "application/json" } });
          const grant = form?.get("grant_type");
          const basic = req.headers.get("authorization");
          const given = form?.get("client_secret") ?? (basic?.startsWith("Basic ") ? atob(basic.slice(6)).split(":").slice(1).join(":") : undefined);
          if (cfg.clientSecret !== undefined && given !== cfg.clientSecret) return json({ error: "invalid_client" }, 401);
          if (grant === "authorization_code") {
            const c = codes.get(form?.get("code") ?? "");
            codes.delete(form?.get("code") ?? "");
            const verifier = form?.get("code_verifier") ?? "";
            if (!c || c.redirect !== form?.get("redirect_uri") || c.client !== form?.get("client_id") || createHash("sha256").update(verifier).digest("base64url") !== c.challenge) return json({ error: "invalid_grant" }, 400);
            return json(issue(c.client));
          }
          if (grant === "refresh_token") {
            stats.refresh += 1;
            stats.grants.push(form?.get("refresh_token") ?? "");
            if (cfg.rateLimit) return json({ error: "slow_down" }, 429);
            if (cfg.refuseWith) return json(cfg.refuseWith.error ? { error: cfg.refuseWith.error } : {}, cfg.refuseWith.status);
            if (cfg.refreshBody) {
              const rotated = cfg.refreshBody.refresh_token;
              if (typeof rotated === "string") refreshes.set(rotated, refreshes.get(form?.get("refresh_token") ?? "") ?? "client-test");
              return json(cfg.refreshBody);
            }
            if (cfg.failThenRefuse) {
              cfg.failThenRefuse = false;
              return new Response("bad gateway", { status: cfg.failStatus });
            }
            if (cfg.failRefresh > 0) {
              cfg.failRefresh -= 1;
              return new Response("bad gateway", { status: cfg.failStatus });
            }
            await cfg.hold;
            const rt = form?.get("refresh_token") ?? "";
            const client = refreshes.get(rt);
            if (cfg.revoked || !client) return json({ error: "invalid_grant", error_description: "Token has been expired or revoked" }, o.revoked200 ? 200 : 400);
            refreshes.delete(rt);
            return json(issue(client, "refresh_token"));
          }
          if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
            const d = devices.get(form?.get("device_code") ?? "");
            if (!d) return json({ error: "expired_token" }, 400);
            if (!d.approved) return json({ error: "authorization_pending" }, 400);
            devices.delete(form?.get("device_code") ?? "");
            return json(issue(d.client));
          }
          return json({ error: "unsupported_grant_type" }, 400);
        }
        default:
          return new Response("not found", { status: url.pathname === "/api" ? (cfg.apiStatus ?? 404) : 404 });
      }
    },
  });
  const port = server.port ?? 0;
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    stats,
    cfg,
    // A refresh token the vendor would accept, without a browser sign-in.
    seed: (client = "client-test") => pair(client),
    approve(user: string) {
      for (const d of devices.values()) if (d.user === user) d.approved = true;
    },
    stop: () => server.stop(true),
  };
}
