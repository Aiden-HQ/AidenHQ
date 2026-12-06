import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { NetPolicy } from "./netpolicy.ts";

// OAuth 2.1 for a connection, ported from kernel/sdk/src/vendor/oauth.ts: PKCE, dynamic client registration (RFC 7591),
// pre-registered clients, device flow (RFC 8628) and refresh. Every request goes through the kernel's net policy (no
// private address, the check made as the socket opens) and never follows a redirect, so a code, refresh token or client
// secret can't be led to another host. Discovery takes only https endpoints, metadata whose issuer names itself, and a
// resource on the MCP server's own origin.

export class SignInError extends Error {}

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 1024 * 1024;

// The token file (`connections/<connection>/<account>.json`): the pair, and what it is bound to. A refresh answer
// updates the pair and never the binding or where the next refresh goes.
export const StoredToken = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_at: z.number().optional(),
  scope: z.string().optional(),
  client_id: z.string().optional(),
  client_secret: z.string().optional(),
  token_endpoint: z.string().optional(),
  issuer: z.string().optional(),
  // The MCP address and RFC 8707 resource it was issued for, and a hash of the tenant headers it was issued under.
  endpoint: z.string().optional(),
  resource: z.string().optional(),
  tenant: z.string().optional(),
  // The auth kind it was saved for: a token saved as one kind is never sent as another.
  auth: z.string().optional(),
});
export type StoredToken = z.infer<typeof StoredToken>;
export type Pair = Pick<StoredToken, "access_token" | "refresh_token" | "expires_at" | "scope">;

export type Endpoints = { authorize: string; token: string; registration?: string; device?: string; issuer: string; supported: string[]; offline: boolean };

const Obj = z.record(z.string(), z.unknown());
const strings = (v: unknown): string[] | undefined => {
  const r = z.array(z.unknown()).safeParse(v);
  return r.success ? r.data.filter((s): s is string => typeof s === "string") : undefined;
};
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const sameIssuer = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

type OAuthNet = { net: NetPolicy };

// An endpoint a credential may go to: https, or plain http where the net policy allows it (a test's fake vendor).
const secureUrl = (net: NetPolicy, u: string): boolean => {
  if (!URL.canParse(u)) return false;
  const p = new URL(u).protocol;
  return p === "https:" || (net.allowHttp && p === "http:");
};

async function call(net: NetPolicy, url: string, o: { method?: string; form?: URLSearchParams; json?: unknown; headers?: Record<string, string> } = {}) {
  if (!secureUrl(net, url)) throw new SignInError(`refused ${url.slice(0, 100)}: only https addresses`);
  const body = o.form ? Buffer.from(o.form.toString()) : o.json === undefined ? undefined : Buffer.from(JSON.stringify(o.json));
  const headers: Record<string, string> = { accept: "application/json", ...o.headers };
  if (o.form) headers["content-type"] = "application/x-www-form-urlencoded";
  if (o.json !== undefined) headers["content-type"] = "application/json";
  const r = await net.request(new URL(url), { method: o.method ?? (body ? "POST" : "GET"), headers, ...(body ? { body } : {}), timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES });
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.body.toString("utf8"));
  } catch {
    parsed = {};
  }
  const json = Obj.safeParse(parsed);
  return { status: r.status, ok: r.status >= 200 && r.status < 300, headers: r.headers, body: json.success ? json.data : {} };
}

// The vendor's endpoints and scopes: the MCP server's 401 names its resource metadata, else the well-known paths.
export async function discover(d: OAuthNet, o: { mcpUrl?: string; headers?: Record<string, string>; resource: boolean; endpoints?: { authorize: string; token: string; device?: string | undefined } }): Promise<Endpoints> {
  if (o.endpoints) return { authorize: o.endpoints.authorize, token: o.endpoints.token, ...(o.endpoints.device ? { device: o.endpoints.device } : {}), issuer: new URL(o.endpoints.authorize).origin, supported: [], offline: false };
  if (!o.mcpUrl) throw new SignInError("this connection has neither an MCP address nor fixed sign-in endpoints");
  const mcp = new URL(o.mcpUrl);
  const path = mcp.pathname.replace(/\/$/, "");
  const probe = await call(d.net, o.mcpUrl, { json: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { accept: "application/json, text/event-stream", ...o.headers } }).catch(() => undefined);
  const named = /resource_metadata="([^"]+)"/.exec(probe?.headers["www-authenticate"] ?? "")?.[1];
  if (named && !secureUrl(d.net, named)) throw new SignInError(`the resource metadata isn't on https (${named.slice(0, 100)})`);
  let issuer = mcp.origin;
  let resourceScopes: string[] | undefined;
  for (const u of [...(named ? [named] : []), `${mcp.origin}/.well-known/oauth-protected-resource${path}`, `${mcp.origin}/.well-known/oauth-protected-resource`]) {
    const r = await call(d.net, u).catch(() => undefined);
    const server = r?.ok ? strings(r.body.authorization_servers)?.[0] : undefined;
    if (!r || !server) continue;
    const said = r.body.resource;
    if (o.resource && typeof said === "string" && (!URL.canParse(said) || new URL(said).origin !== mcp.origin)) throw new SignInError(`the resource metadata names another resource (${said.slice(0, 100)})`);
    if (!secureUrl(d.net, server)) throw new SignInError(`the sign-in server isn't on https (${server.slice(0, 100)})`);
    issuer = server.replace(/\/$/, "");
    resourceScopes = strings(r.body.scopes_supported);
    break;
  }
  const is = new URL(issuer);
  const isPath = is.pathname.replace(/\/$/, "");
  for (const u of [`${is.origin}/.well-known/oauth-authorization-server${isPath}`, `${is.origin}${isPath}/.well-known/openid-configuration`, `${is.origin}/.well-known/oauth-authorization-server`]) {
    const r = await call(d.net, u).catch(() => undefined);
    const authorize = str(r?.body.authorization_endpoint);
    const token = str(r?.body.token_endpoint);
    if (!r?.ok || !authorize || !token) continue;
    // RFC 8414 §3.3: the metadata names the issuer it was asked for, and every endpoint is https.
    const said = str(r.body.issuer);
    if (!said || !sameIssuer(said, issuer)) throw new SignInError(`the sign-in server doesn't name its issuer ${issuer.slice(0, 100)}`);
    const registration = str(r.body.registration_endpoint);
    const device = str(r.body.device_authorization_endpoint);
    for (const e of [authorize, token, ...(registration ? [registration] : []), ...(device ? [device] : [])]) if (!secureUrl(d.net, e)) throw new SignInError(`sign-in endpoints must be https (got ${e.slice(0, 100)})`);
    const offered = strings(r.body.scopes_supported) ?? [];
    return {
      authorize,
      token,
      ...(registration ? { registration } : {}),
      ...(device ? { device } : {}),
      issuer,
      supported: (resourceScopes?.length ? resourceScopes : offered).filter((s) => s !== "offline_access"),
      // Without offline_access there may be no refresh token, and the sign-in would end with the first access token.
      offline: offered.includes("offline_access") || Boolean(resourceScopes?.includes("offline_access")),
    };
  }
  throw new SignInError(`couldn't find the sign-in server for ${o.mcpUrl}`);
}

export type Client = { id: string; secret?: string };

export async function register(d: OAuthNet, ep: Endpoints, redirectUri: string): Promise<Client> {
  if (!ep.registration) throw new SignInError("the vendor doesn't offer client registration (ask an admin to enable its OAuth authorization server)");
  const r = await call(d.net, ep.registration, {
    json: { client_name: "AidenHQ", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
  });
  const id = str(r.body.client_id);
  if (!r.ok || !id) throw new SignInError(`the vendor refused to register AidenHQ (${String(r.body.error_description ?? r.body.error ?? r.status).slice(0, 200)})`);
  const secret = str(r.body.client_secret);
  return { id, ...(secret ? { secret } : {}) };
}

export const pkce = () => {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, state: randomBytes(24).toString("base64url"), challenge: createHash("sha256").update(verifier).digest("base64url") };
};

export function authorizeUrl(ep: Endpoints, o: { client: string; redirectUri: string; challenge: string; state: string; resource?: string; scopes: string[]; separator?: string; params?: Record<string, string> }): string {
  const url = new URL(ep.authorize);
  const scopes = o.scopes.filter((s) => s !== "offline_access");
  // A declared offline_access is kept; discovery only adds it where the vendor offers it.
  const asked = o.scopes.includes("offline_access") ? o.scopes : scopes.length && ep.offline ? [...scopes, "offline_access"] : scopes;
  // Added to the endpoint's own query (Grafana's names the stack), never replacing it.
  const params: Record<string, string> = {
    response_type: "code",
    client_id: o.client,
    redirect_uri: o.redirectUri,
    code_challenge: o.challenge,
    code_challenge_method: "S256",
    state: o.state,
    ...(o.resource ? { resource: o.resource } : {}),
    ...(asked.length ? { scope: asked.join(o.separator ?? " ") } : {}),
  };
  // A vendor's extra parameters never replace one the flow itself sets.
  for (const [k, v] of Object.entries({ ...o.params, ...params })) url.searchParams.set(k, v);
  return url.toString();
}

// A token answer in the standard shape; a refusal or an answer without a token throws.
function parsePair(raw: Record<string, unknown>, tokenIn?: "authed_user", now = Date.now()): Pair {
  if (typeof raw.error === "string") throw new SignInError(`the vendor refused: ${String(raw.error_description ?? raw.error).slice(0, 200)}`);
  // Slack answers a user sign-in with the user's token nested under `authed_user`; the expiry or scope may be on either level.
  const nested = tokenIn ? raw[tokenIn] : undefined;
  const from: Record<string, unknown> = tokenIn ? (typeof nested === "object" && nested !== null && !Array.isArray(nested) ? Object.fromEntries(Object.entries(nested)) : {}) : raw;
  const access = str(from.access_token);
  if (!access) throw new SignInError("the vendor's answer had no access token");
  const expiresIn = Number(from.expires_in ?? raw.expires_in);
  const refresh = str(from.refresh_token);
  const scope = str(from.scope) ?? str(raw.scope);
  return { access_token: access, ...(refresh ? { refresh_token: refresh } : {}), ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expires_at: now + expiresIn * 1000 } : {}), ...(scope ? { scope } : {}) };
}

export async function exchange(d: OAuthNet, tokenEndpoint: string, o: { code: string; verifier: string; redirectUri: string; client: Client; resource?: string; tokenIn?: "authed_user" }): Promise<Pair> {
  const form = new URLSearchParams({ grant_type: "authorization_code", code: o.code, client_id: o.client.id, code_verifier: o.verifier, redirect_uri: o.redirectUri, ...(o.resource ? { resource: o.resource } : {}) });
  if (o.client.secret) form.set("client_secret", o.client.secret);
  const r = await call(d.net, tokenEndpoint, { form });
  if (!r.ok && typeof r.body.error !== "string") throw new SignInError(`the vendor refused the sign-in (${r.status})`);
  return parsePair(r.body, o.tokenIn);
}

// A refresh: the new pair, `refused` when the vendor said no (the owner must connect again), or a throw for a failure
// that may pass (a 5xx, a timeout).
export async function refresh(d: OAuthNet, t: StoredToken, tokenIn?: "authed_user"): Promise<Pair | { refused: string }> {
  if (!t.refresh_token || !t.token_endpoint || !t.client_id) return { refused: "the sign-in has no refresh token" };
  // A refresh token goes only to an https token endpoint (one saved before this check included).
  if (!secureUrl(d.net, t.token_endpoint)) return { refused: "the saved token endpoint isn't https" };
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id });
  if (t.client_secret) form.set("client_secret", t.client_secret);
  if (t.resource) form.set("resource", t.resource);
  const r = await call(d.net, t.token_endpoint, { form });
  // A 5xx or a rate limit may pass: neither says the grant was revoked.
  if (r.status >= 500 || r.status === 429) throw new SignInError(`the token endpoint answered ${r.status}`);
  try {
    if (!r.ok && typeof r.body.error !== "string") return { refused: `the token endpoint answered ${r.status}` };
    const p = parsePair(r.body, tokenIn);
    return { ...p, refresh_token: p.refresh_token ?? t.refresh_token, scope: p.scope ?? t.scope };
  } catch (err) {
    return { refused: err instanceof Error ? err.message : String(err) };
  }
}

type DeviceStart = { deviceCode: string; userCode: string; verifyUrl: string; interval: number; expiresIn: number };

export async function deviceStart(d: OAuthNet, endpoint: string, clientId: string, scopes: string[]): Promise<DeviceStart> {
  const r = await call(d.net, endpoint, { form: new URLSearchParams({ client_id: clientId, ...(scopes.length ? { scope: scopes.join(" ") } : {}) }) });
  const b = r.body;
  const deviceCode = str(b.device_code);
  const userCode = str(b.user_code);
  const verifyUrl = str(b.verification_uri_complete) ?? str(b.verification_uri) ?? str(b.verification_url);
  if (!r.ok || !deviceCode || !userCode || !verifyUrl) throw new SignInError(`the vendor refused to start the sign-in (${String(b.error_description ?? b.error ?? r.status).slice(0, 200)})`);
  return { deviceCode, userCode, verifyUrl, interval: Number(b.interval) > 0 ? Number(b.interval) : 5, expiresIn: Number(b.expires_in) > 0 ? Number(b.expires_in) : 900 };
}

export type DevicePoll = { kind: "pending" } | { kind: "slow_down" } | { kind: "done"; pair: Pair } | { kind: "ended"; why: string };

export async function devicePoll(d: OAuthNet, tokenEndpoint: string, deviceCode: string, client: Client): Promise<DevicePoll> {
  const form = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, client_id: client.id });
  // A confidential client authenticates here too (Google's limited-input clients).
  if (client.secret) form.set("client_secret", client.secret);
  const r = await call(d.net, tokenEndpoint, { form }).catch(() => undefined);
  if (!r || r.status >= 500) return { kind: "pending" };
  const err = str(r.body.error) ?? "";
  if (err === "authorization_pending") return { kind: "pending" };
  if (err === "slow_down") return { kind: "slow_down" };
  if (err === "expired_token") return { kind: "ended", why: "the code expired before it was entered" };
  if (err === "access_denied") return { kind: "ended", why: "access was denied on the vendor's page" };
  try {
    return { kind: "done", pair: parsePair(r.body) };
  } catch (e) {
    return { kind: "ended", why: e instanceof Error ? e.message : String(e) };
  }
}
