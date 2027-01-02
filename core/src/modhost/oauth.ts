import { randomBytes } from "node:crypto";
import {
  buildDiscoveryUrls,
  extractWWWAuthenticateParams,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationServerMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { NetPolicy } from "./netpolicy.ts";
import { errText, isMap } from "../kinds/index.ts";
import { within } from "../proc/index.ts";

// OAuth 2.1 for a connection on the MCP SDK's client helpers: discovery (RFC 9728, RFC 8414), dynamic client
// registration (RFC 7591), PKCE, the code exchange and refresh; the device flow (RFC 8628) is ours. Every request goes
// through the kernel's net policy (no private address, the check made as the socket opens) and never follows a
// redirect, so a code, refresh token or client secret can't be led to another host. On top of the SDK, discovery takes
// only https endpoints, metadata whose issuer names itself, and a resource on the MCP server's own origin.

export class SignInError extends Error {}
/** The vendor's token endpoint is down (a 502, 503, 504 or no answer): the grant is fine, so the sign-in is never expired.
 *  `rotated`: a refresh token the vendor's otherwise unreadable answer carried, which must be kept. */
export class SignInUnavailable extends SignInError {
  readonly rotated?: string;
  constructor(message: string, o: { rotated?: string } = {}) {
    super(message);
    if (o.rotated) this.rotated = o.rotated;
  }
}
// The codes that say the sign-in app is refused, so a plain reconnect with the same app would not help, then those that say the
// grant itself is dead: RFC 6749 5.2's, and the names Slack (`invalid_client_id`, `bad_client_secret`, `invalid_refresh_token`) and
// GitHub (`incorrect_client_credentials`, `bad_refresh_token`) document instead. Any other refusal of a refresh may pass.
export const APP_CODES = new Set(["invalid_client", "unauthorized_client", "invalid_client_id", "bad_client_secret", "incorrect_client_credentials"]);
const REFUSED_CODES = new Set([...APP_CODES, "invalid_grant", "invalid_refresh_token", "bad_refresh_token"]);

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 1024 * 1024;
// A refresh the vendor can't answer (its token endpoint is having an outage) is tried again after these waits, 3 tries in all.
// One budget for the whole sequence, so a hanging endpoint costs one timeout, not one per try.
const REFRESH_RETRY_MS = [300, 900];
// The whole retry sequence, kept under the callers' 20 s ceiling while leaving the first try room for a slow answer.
const REFRESH_BUDGET_MS = 18_000;
// Each attempt keeps a floor for the ones after it, so a hung first request still leaves a retry time to answer.
const REFRESH_ATTEMPT_MIN_MS = 1_500;
const UNAVAILABLE = new Set([502, 503, 504]);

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
  // A hash of the borrowing connections that may send it (names, addresses, tenant headers, declared hosts), apart from the lender's own destination.
  borrowers: z.string().optional(),
  // The auth kind it was saved for: a token saved as one kind is never sent as another.
  auth: z.string().optional(),
});
export type StoredToken = z.infer<typeof StoredToken>;
/** Whether a refresh can be asked for at all: the token holds what `refresh` sends. */
const canRefresh = (t: StoredToken): t is StoredToken & { refresh_token: string; token_endpoint: string; client_id: string } => Boolean(t.refresh_token && t.token_endpoint && t.client_id);
export type Pair = Pick<StoredToken, "access_token" | "refresh_token" | "expires_at" | "scope">;

type Endpoints = { authorize: string; token: string; registration?: string; device?: string; revoke?: string; issuer: string; supported: string[]; offline: boolean; metadata: AuthorizationServerMetadata };
export type Client = { id: string; secret?: string };

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined);
export const sameIssuer = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
const Obj = z.record(z.string(), z.unknown());

// `vendor`: the name an outage's message uses (the connection's title, the module's title, else its name).
// `wait`: how a retry waits (tests pass a no-wait).
// `retry` (default true): false makes one attempt. A proactive refresh of a token that has not run out keeps serving on an
// outage instead of waiting out the retry budget a caller's deadline may not have.
type OAuthNet = { net: NetPolicy; vendor?: string; wait?: (ms: number) => Promise<void>; retry?: boolean };

// An endpoint a credential may go to: https, or plain http where the net policy allows it (a test's fake vendor).
const secureUrl = (net: NetPolicy, u: string): boolean => {
  if (!URL.canParse(u)) return false;
  const p = new URL(u).protocol;
  return p === "https:" || (net.allowHttp && p === "http:");
};

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

// The SDK's fetch: https only, through the net policy, 1 MiB and 15 s at most. A redirect comes back without its
// location, so neither the SDK nor anything else follows it. `seen` hears each answer's status.
function policyFetch(net: NetPolicy, seen?: (status: number) => void, timeoutMs = TIMEOUT_MS): FetchLike {
  return async (input, init) => {
    const req = new Request(input, init);
    if (!secureUrl(net, req.url)) throw new SignInError(`refused ${req.url.slice(0, 100)}: only https addresses`);
    const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
    const r = await net.request(new URL(req.url), { method: req.method, headers: Object.fromEntries(req.headers), ...(body ? { body } : {}), timeoutMs, maxBytes: MAX_BYTES });
    seen?.(r.status);
    const headers = new Headers(r.headers);
    if (r.status >= 300 && r.status < 400) headers.delete("location");
    if (r.status < 200 || r.status > 599) throw new SignInError(`${req.url.slice(0, 100)} answered ${r.status}`);
    return new Response(NULL_BODY.has(r.status) ? null : new Uint8Array(r.body), { status: r.status, headers });
  };
}

// The vendor's words for a failed call: a standard OAuth error code and its description, else only the status. The
// SDK's `server_error` also carries an unparsed body in its message, and that never reaches the owner.
function vendorWords(err: unknown, status: number): string {
  if (err instanceof ServerError) return `it answered ${status}`;
  if (err instanceof OAuthError) return `${err.errorCode}${err.message ? `: ${err.message}` : ""}`.slice(0, 200);
  if (err instanceof SyntaxError || (err instanceof Error && err.name === "ZodError")) return "its answer was not a valid OAuth answer";
  return errText(err).slice(0, 200);
}

// A policy fetch for one SDK call, with the status of its last answer.
function tracked(net: NetPolicy): { fetchFn: FetchLike; status(): number } {
  let last = 0;
  return { fetchFn: policyFetch(net, (s) => (last = s)), status: () => last };
}

// The vendor's endpoints and scopes: the MCP server's 401 names its resource metadata, else the well-known paths.
export async function discover(d: OAuthNet, o: { mcpUrl?: string; headers?: Record<string, string>; resource: boolean; endpoints?: { authorize: string; token: string; device?: string | undefined; revoke?: string | undefined } }): Promise<Endpoints> {
  if (o.endpoints) {
    const issuer = new URL(o.endpoints.authorize).origin;
    const metadata: AuthorizationServerMetadata = { issuer, authorization_endpoint: o.endpoints.authorize, token_endpoint: o.endpoints.token, response_types_supported: ["code"] };
    return { authorize: o.endpoints.authorize, token: o.endpoints.token, ...(o.endpoints.device ? { device: o.endpoints.device } : {}), ...(o.endpoints.revoke ? { revoke: o.endpoints.revoke } : {}), issuer, supported: [], offline: false, metadata };
  }
  if (!o.mcpUrl) throw new SignInError("this connection has neither an MCP address nor fixed sign-in endpoints");
  const policy = policyFetch(d.net);
  // A probe that cannot connect is a miss, but its host is told in the one refusal that follows when nothing was found.
  const unreached = new Set<string>();
  const fetchFn: typeof policy = (u, init) =>
    policy(u, init).catch((e: unknown) => {
      unreached.add(new URL(u).host);
      throw e;
    });
  const mcp = new URL(o.mcpUrl);
  // The tenant headers go on this probe only, never to the metadata hosts.
  const probe = await fetchFn(o.mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...o.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  }).catch(() => undefined);
  const named = probe ? extractWWWAuthenticateParams(probe).resourceMetadataUrl : undefined;
  if (named && !secureUrl(d.net, named.href)) throw new SignInError(`the resource metadata isn't on https (${named.href.slice(0, 100)})`);
  // A protected-resource document, read only for the fields used. Read leniently rather than with the SDK's strict schema:
  // a document without `resource` or with a scope list it doesn't use must still name its authorization server.
  const prm = async (u: URL) => {
    const r = await fetchFn(u, { headers: { accept: "application/json", "mcp-protocol-version": LATEST_PROTOCOL_VERSION } }).catch(() => undefined);
    const raw = r?.ok ? Obj.safeParse(await r.json().catch(() => undefined)) : undefined;
    if (!raw?.success) return undefined;
    const server = strings(raw.data.authorization_servers)?.[0];
    return server ? { raw: raw.data, server } : undefined;
  };
  // The named document, then the SDK's path-aware lookup, then the origin's own: a catch-all page at the path is a miss.
  const base = new URL("/.well-known/oauth-protected-resource", mcp.origin);
  const found = (named ? await prm(named) : undefined) ?? (await prm(new URL(base.pathname + mcp.pathname.replace(/\/$/, ""), base.origin))) ?? (await prm(base));
  let issuer = mcp.origin;
  let resourceScopes: string[] | undefined;
  if (found) {
    const said = str(found.raw.resource);
    if (o.resource && said !== undefined && (!URL.canParse(said) || new URL(said).origin !== mcp.origin)) throw new SignInError(`the resource metadata names another resource (${said.slice(0, 100)})`);
    if (!secureUrl(d.net, found.server)) throw new SignInError(`the sign-in server isn't on https (${found.server.slice(0, 100)})`);
    issuer = found.server.replace(/\/$/, "");
    resourceScopes = strings(found.raw.scopes_supported);
  }
  // The SDK's RFC 8414 and OpenID candidates, then the origin's RFC 8414 document for a path issuer. A candidate that
  // fails or isn't valid metadata of its kind (a catch-all page) is a miss. The device endpoint is read from the same
  // document, since the SDK's OpenID schema drops it.
  const is = new URL(issuer);
  const root = new URL("/.well-known/oauth-authorization-server", is.origin);
  const candidates = [...buildDiscoveryUrls(issuer), ...(is.pathname.replace(/\/$/, "") ? [{ url: root, type: "oauth" as const }] : [])];
  // RFC 8414 and OpenID documents carry more than this reads (response_types_supported, jwks_uri, subject_types_supported,
  // ...). Only the fields a sign-in needs are read, so a vendor document missing a field it never uses still connects.
  type Server = { authorize: string; token: string; registration?: string; device?: string; revoke?: string };
  let server: Server | undefined;
  let scopes: string[] | undefined;
  for (const c of candidates) {
    const r = await fetchFn(c.url, { headers: { accept: "application/json", "mcp-protocol-version": LATEST_PROTOCOL_VERSION } }).catch(() => undefined);
    const raw: unknown = r?.ok ? await r.json().catch(() => undefined) : undefined;
    if (!isMap(raw)) continue;
    const said = str(raw.issuer);
    const authorize = str(raw.authorization_endpoint);
    const token = str(raw.token_endpoint);
    if (!said || !authorize || !token) continue;
    // RFC 8414 §3.3: the metadata names the issuer it was asked for.
    if (!sameIssuer(said, issuer)) throw new SignInError(`the sign-in server doesn't name its issuer ${issuer.slice(0, 100)}`);
    const registration = str(raw.registration_endpoint);
    const deviceEndpoint = str(raw.device_authorization_endpoint);
    const revoke = str(raw.revocation_endpoint);
    server = { authorize, token, ...(registration ? { registration } : {}), ...(deviceEndpoint ? { device: deviceEndpoint } : {}), ...(revoke ? { revoke } : {}) };
    scopes = strings(raw.scopes_supported);
    break;
  }
  if (!server) throw new SignInError(`couldn't find the sign-in server for ${o.mcpUrl}${unreached.size ? ` (could not reach ${[...unreached].join(", ")})` : ""}`);
  for (const e of [server.authorize, server.token, ...(server.registration ? [server.registration] : []), ...(server.device ? [server.device] : [])]) if (!secureUrl(d.net, e)) throw new SignInError(`sign-in endpoints must be https (got ${e.slice(0, 100)})`);
  // The metadata the SDK's authorization request and registration read: the three they require, built from what the
  // vendor said (registration and scopes carried only when present).
  const metadata: AuthorizationServerMetadata = {
    issuer,
    authorization_endpoint: server.authorize,
    token_endpoint: server.token,
    response_types_supported: ["code"],
    ...(server.registration ? { registration_endpoint: server.registration } : {}),
    ...(scopes ? { scopes_supported: scopes } : {}),
  };
  const offered = scopes ?? [];
  return {
    authorize: server.authorize,
    token: server.token,
    ...(server.registration ? { registration: server.registration } : {}),
    ...(server.device ? { device: server.device } : {}),
    ...(server.revoke && secureUrl(d.net, server.revoke) ? { revoke: server.revoke } : {}),
    issuer,
    supported: (resourceScopes?.length ? resourceScopes : offered).filter((s) => s !== "offline_access"),
    // Without offline_access there may be no refresh token, and the sign-in would end with the first access token.
    offline: offered.includes("offline_access") || Boolean(resourceScopes?.includes("offline_access")),
    metadata,
  };
}

export async function register(d: OAuthNet, ep: Endpoints, redirectUri: string): Promise<Client> {
  if (!ep.registration) throw new SignInError("the vendor doesn't offer client registration (ask an admin to enable its OAuth authorization server)");
  const t = tracked(d.net);
  let refusalCode: string | undefined;
  const fetchFn: FetchLike = async (url, init) => {
    const r = await t.fetchFn(url, init);
    if (!r.ok) {
      const body: unknown = await r.clone().json().catch(() => undefined);
      if (isMap(body) && typeof body.error === "string") refusalCode = body.error;
    }
    return r;
  };
  try {
    const c = await registerClient(ep.issuer, {
      metadata: ep.metadata,
      // `application_type` (OIDC DCR, required by MCP 2026-07-28): an https redirect is a web app, a loopback http one a native app.
      clientMetadata: { client_name: "AidenHQ", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", ...{ application_type: redirectUri.startsWith("https:") ? "web" : "native" } },
      fetchFn,
    });
    return { id: c.client_id, ...(c.client_secret ? { secret: c.client_secret } : {}) };
  } catch (err) {
    const tunnel = URL.canParse(redirectUri) && new URL(redirectUri).hostname.endsWith(".ts.net");
    // An outage's description can name the redirect too (a 503 whose validation service is down); only a refusal earns the
    // advice: the body's `invalid_redirect_uri`, or a non-outage answer whose description names the redirect.
    const status = t.status();
    const outage = status >= 500 || status === 429 || refusalCode === "server_error" || refusalCode === "temporarily_unavailable";
    const refusedRedirect = refusalCode === "invalid_redirect_uri" || (!outage && err instanceof OAuthError && /redirect/i.test(err.message));
    const allow = refusedRedirect ? `: a vendor administrator must allow it${tunnel ? " (a *.ts.net board address may be blocked by policy)" : ""}` : "";
    throw new SignInError(`the vendor refused to register AidenHQ with redirect ${redirectUri}${allow}. It said: ${vendorWords(err, t.status())}`);
  }
}

/** The browser's sign-in address, with a fresh PKCE verifier and state for the caller to keep. */
export async function authorize(ep: Endpoints, o: { client: string; redirectUri: string; resource?: string; scopes: string[]; separator?: string; scopeParam?: string; params?: Record<string, string> }): Promise<{ url: string; verifier: string; state: string }> {
  const scopes = o.scopes.filter((s) => s !== "offline_access");
  // A declared offline_access is kept; discovery only adds it where the vendor offers it.
  const asked = o.scopes.includes("offline_access") ? o.scopes : scopes.length && ep.offline ? [...scopes, "offline_access"] : scopes;
  const state = randomBytes(24).toString("base64url");
  try {
    // The SDK sets its parameters on the endpoint's own query (Grafana's names the stack), never replacing it.
    const a = await startAuthorization(ep.issuer, {
      metadata: ep.metadata,
      clientInformation: { client_id: o.client },
      redirectUrl: o.redirectUri,
      state,
      ...(asked.length ? { scope: asked.join(o.separator ?? " ") } : {}),
      ...(o.resource ? { resource: o.resource } : {}),
    });
    // The SDK appends `prompt=consent` for offline_access; one space-separated prompt keeps an endpoint's own value too.
    const url = a.authorizationUrl;
    // A vendor that takes the scopes under another name (Slack's `user_scope`) leaves `scope` to its own parameters.
    const asScope = url.searchParams.get("scope");
    if (o.scopeParam && asScope !== null) (url.searchParams.delete("scope"), url.searchParams.set(o.scopeParam, asScope));
    const prompts = url.searchParams.getAll("prompt");
    if (prompts.length > 1) url.searchParams.set("prompt", [...new Set(prompts.flatMap((p) => p.split(" ")).filter(Boolean))].join(" "));
    // A vendor's own parameters go on the endpoint, never replacing one the flow itself sets.
    for (const [k, v] of Object.entries(o.params ?? {})) if (!url.searchParams.has(k)) url.searchParams.set(k, v);
    return { url: url.toString(), verifier: a.codeVerifier, state };
  } catch (err) {
    throw new SignInError(vendorWords(err, 0));
  }
}

// A token answer read leniently, as the pre-SDK code did: only `access_token` is required (a number or a numeric string
// `expires_in`), and `token_type` is never asked for. `tokenIn` names a vendor that nests its user token (Slack's
// `authed_user`). A non-JSON body is "not a valid OAuth answer" with its text kept out of the message.
function parsePair(raw: unknown, tokenIn?: "authed_user", now = Date.now()): Pair {
  if (!isMap(raw)) throw new SignInError("its answer was not a valid OAuth answer");
  if (typeof raw.error === "string") throw new SignInError(`the vendor refused: ${String(raw.error_description ?? raw.error).slice(0, 200)}`);
  // A vendor that nests its user token may also answer it flat (Slack's oauth.v2.user.access does): the nested token wins.
  const nested = tokenIn ? raw[tokenIn] : undefined;
  const from: Record<string, unknown> = isMap(nested) && str(nested.access_token) ? nested : raw;
  const access = str(from.access_token);
  if (!access) throw new SignInError("its answer was not a valid OAuth answer: no access token");
  const expiresIn = Number(from.expires_in ?? raw.expires_in);
  const refresh = str(from.refresh_token);
  const scope = str(from.scope) ?? str(raw.scope);
  return { access_token: access, ...(refresh ? { refresh_token: refresh } : {}), ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expires_at: now + expiresIn * 1000 } : {}), ...(scope ? { scope } : {}) };
}

// A refused grant: a 4xx answer carrying an OAuth error code, with its description but never the raw body. A 2xx answer
// that fails to parse is not a refusal (it may pass and is thrown); a 5xx, a rate limit or a timeout also may pass.
const refusal = (status: number, raw: Record<string, unknown>): string | undefined =>
  status >= 400 && status < 500 && typeof raw.error === "string" ? `${raw.error}${typeof raw.error_description === "string" ? `: ${raw.error_description}` : ""}`.slice(0, 200) : undefined;

// A token request posted through the net policy with the client in the form body, as every connected vendor takes it.
async function tokenRequest(d: OAuthNet, endpoint: string, form: URLSearchParams, timeoutMs = TIMEOUT_MS): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
  const r = await policyFetch(d.net, undefined, timeoutMs)(endpoint, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: form });
  const body = (await r.json().catch(() => undefined)) as unknown;
  return { status: r.status, body: isMap(body) ? body : undefined };
}

/** `answer`: the vendor's whole token answer, for fields a sign-in saves beside the pair (Slack's bot token). */
export async function exchange(d: OAuthNet, tokenEndpoint: string, o: { code: string; verifier: string; redirectUri: string; client: Client; resource?: string; tokenIn?: "authed_user"; answer?: (raw: Record<string, unknown>) => void }): Promise<Pair> {
  const form = new URLSearchParams({ grant_type: "authorization_code", code: o.code, client_id: o.client.id, code_verifier: o.verifier, redirect_uri: o.redirectUri, ...(o.resource ? { resource: o.resource } : {}) });
  if (o.client.secret) form.set("client_secret", o.client.secret);
  const r = await tokenRequest(d, tokenEndpoint, form);
  const said = r.body ? refusal(r.status, r.body) : undefined;
  if (said) throw new SignInError(`the vendor refused the sign-in: ${said}`);
  // A 4xx carrying no error field is still a refusal; any other non-2xx (a 5xx) may pass and is thrown with its status.
  if (r.status >= 400 && r.status < 500) throw new SignInError(`the vendor refused the sign-in (${r.status})`);
  const pair = parsePair(r.body, o.tokenIn);
  if (r.body) o.answer?.(r.body);
  return pair;
}

// A refresh: the new pair, `refused` when the vendor said the grant is dead (the owner must connect again), or a throw
// for a failure that may pass (a 5xx, a rate limit, an answer that fails to parse). A token endpoint that is down (502,
// 503, 504 or no answer) is retried a few times, then reported as `SignInUnavailable`.
export async function refresh(d: OAuthNet, t: StoredToken, tokenIn?: "authed_user"): Promise<Pair | { refused: string; code?: string }> {
  if (!canRefresh(t)) return { refused: "the sign-in has no refresh token" };
  // A refresh token goes only to an https token endpoint (one saved before this check included).
  if (!secureUrl(d.net, t.token_endpoint)) return { refused: "the saved token endpoint isn't https" };
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client_id });
  if (t.client_secret) form.set("client_secret", t.client_secret);
  if (t.resource) form.set("resource", t.resource);
  const wait = d.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const vendor = d.vendor ?? "the vendor";
  // `tried`: how many attempts may have reached the vendor. A refusal after an ambiguous one (a 502, 504 or timeout
  // may have been acted on, and a single-use refresh token may have rotated) is not proof the grant is dead.
  const answered = async (): Promise<{ status: number; body: Record<string, unknown> | undefined; tried: number }> => {
    // A token that has not run out is refreshed proactively: one attempt, so a still-serving token is not held past the
    // caller's deadline by an outage. Only a token that has run out waits out the retry sequence.
    const waits = d.retry === false ? [] : REFRESH_RETRY_MS;
    const deadline = Date.now() + (waits.length ? REFRESH_BUDGET_MS : TIMEOUT_MS);
    const unanswered = (tried: number) => new SignInUnavailable(`${vendor} is unavailable: its token endpoint did not answer after ${tried} tries`);
    for (let tries = 1; ; tries++) {
      // One budget for the whole sequence: each attempt may use what is left after the waits still owed, so a slow but
      // live answer is kept while a hanging endpoint ends in ~15 s rather than 15 s per try.
      const future = waits.length - tries;
      const waitsLeft = waits.slice(tries - 1).reduce((sum, ms) => sum + ms, 0);
      const left = Math.floor(deadline - Date.now() - waitsLeft - REFRESH_ATTEMPT_MIN_MS * future);
      if (left <= 0) throw unanswered(tries - 1);
      const r = await tokenRequest(d, t.token_endpoint, form, Math.max(1, Math.min(TIMEOUT_MS, left))).catch(() => undefined);
      if (r && r.status !== 0 && !UNAVAILABLE.has(r.status)) return { ...r, tried: tries };
      const delay = waits[tries - 1];
      if (delay === undefined) throw new SignInUnavailable(`${vendor} is unavailable: its token endpoint ${r && r.status !== 0 ? `answered ${r.status}` : "did not answer"} after ${tries} tries`);
      await wait(Math.min(delay, Math.max(0, deadline - Date.now())));
    }
  };
  const r = await answered();
  // A 4xx after an ambiguous attempt is only reported as a refusal when the current token still works: a rotated token's
  // refusal says nothing about the grant, so the caller keeps the token it has and the sign-in is not lapsed.
  if (r.status >= 400 && r.status < 500 && r.tried > 1) throw new SignInUnavailable(`${vendor} is unavailable: its token endpoint refused after a retry (${r.body ? refusal(r.status, r.body) ?? `it answered ${r.status}` : `it answered ${r.status}`})`);
  // A 5xx or a rate limit may pass: neither says the grant was revoked.
  if (r.status >= 500 || r.status === 429) throw new SignInError(`the token endpoint answered ${r.status}`);
  // A non-2xx, or a 2xx that still names an error (some vendors answer 200 with `{error: "invalid_grant"}`), is a refusal
  // only when its code says the grant or the app is dead; any other (a bare 401, `invalid_request`, `temporarily_unavailable`,
  // a 3xx redirect never followed) may pass, and the owner is not asked to reconnect for it.
  const code = r.body && typeof r.body.error === "string" ? r.body.error : undefined;
  if (r.status < 200 || r.status >= 300 || code !== undefined) {
    const said = r.body && code !== undefined ? `${code}${typeof r.body.error_description === "string" ? `: ${r.body.error_description}` : ""}`.slice(0, 200) : undefined;
    // After an ambiguous retry a refusal is not proof the grant is dead (the 4xx case above).
    if (r.tried > 1 && said !== undefined) throw new SignInUnavailable(`${vendor} is unavailable: its token endpoint refused after a retry (${said})`);
    if (code !== undefined && REFUSED_CODES.has(code)) return { refused: said ?? code, code };
    throw new SignInUnavailable(`${vendor} is unavailable: its token endpoint answered ${r.status}${code !== undefined ? ` (${code})` : ""}`);
  }
  // Otherwise a 2xx answer is read as the pre-SDK code read it: a bad body throws so the sign-in is kept and retried, keeping
  // any new refresh token it carries (a vendor that rotates it has already spent the one sent).
  // A vendor that nests the user's token in the sign-in answers its refresh at the top level (Slack's
  // oauth.v2.user.access), so the nest is read only when it holds a token; the code exchange still requires it.
  const nest = tokenIn && r.body && isMap(r.body[tokenIn]) && str(r.body[tokenIn].access_token) ? tokenIn : undefined;
  let p: Pair;
  try {
    p = parsePair(r.body, nest);
  } catch (err) {
    const inner = tokenIn && r.body && isMap(r.body[tokenIn]) ? str(r.body[tokenIn].refresh_token) : undefined;
    const rotated = r.body ? (str(r.body.refresh_token) ?? inner) : undefined;
    throw new SignInUnavailable(`${vendor} is unavailable: ${errText(err)}`, rotated && rotated !== t.refresh_token ? { rotated } : {});
  }
  return { ...p, refresh_token: p.refresh_token ?? t.refresh_token, scope: p.scope ?? t.scope };
}

// Revokes the sign-in's grant at the vendor (RFC 7009: the refresh token, which ends the grant, and the access token),
// at the revocation endpoint its metadata or manifest names. Best effort: true when the vendor took the grant's token,
// false on any refusal, failure or timeout, never a throw. A vendor with its own dialect (Slack's `auth.revoke`
// answers 200 with `{ok: false}` on a refusal) is read the same way, since both take the token as a form field.
export async function revoke(d: OAuthNet, t: StoredToken, endpoint: string, timeoutMs = 8000): Promise<boolean> {
  if (!secureUrl(d.net, endpoint)) return false;
  const one = async (token: string, hint: string) => {
    const form = new URLSearchParams({ token, token_type_hint: hint });
    if (t.client_id) form.set("client_id", t.client_id);
    if (t.client_secret) form.set("client_secret", t.client_secret);
    const r = await tokenRequest(d, endpoint, form);
    return r.status >= 200 && r.status < 300 && r.body?.ok !== false && typeof r.body?.error !== "string";
  };
  // The grant is revoked when its refresh token is (the RFC's way to end it); a grant with none, when its access token is.
  const attempt = (token: string, hint: string) => one(token, hint).catch(() => false);
  const access = attempt(t.access_token, "access_token");
  const grant = t.refresh_token ? attempt(t.refresh_token, "refresh_token") : access;
  const [ended] = await Promise.all([within(grant, timeoutMs, () => false), within(access, timeoutMs, () => false)]);
  return ended;
}

// A form POST through the same policy, for the device flow: the status and the JSON object answered.
async function postForm(d: OAuthNet, url: string, form: URLSearchParams): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  const r = await policyFetch(d.net)(url, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: form });
  const body = Obj.safeParse(await r.json().catch(() => ({})));
  return { status: r.status, ok: r.ok, body: body.success ? body.data : {} };
}

type DeviceStart = { deviceCode: string; userCode: string; verifyUrl: string; interval: number; expiresIn: number };

export async function deviceStart(d: OAuthNet, endpoint: string, clientId: string, scopes: string[]): Promise<DeviceStart> {
  const r = await postForm(d, endpoint, new URLSearchParams({ client_id: clientId, ...(scopes.length ? { scope: scopes.join(" ") } : {}) }));
  const b = r.body;
  const deviceCode = str(b.device_code);
  const userCode = str(b.user_code);
  const verifyUrl = str(b.verification_uri_complete) ?? str(b.verification_uri) ?? str(b.verification_url);
  if (!r.ok || !deviceCode || !userCode || !verifyUrl) throw new SignInError(`the vendor refused to start the sign-in (${String(b.error_description ?? b.error ?? r.status).slice(0, 200)})`);
  return { deviceCode, userCode, verifyUrl, interval: Number(b.interval) > 0 ? Number(b.interval) : 5, expiresIn: Number(b.expires_in) > 0 ? Number(b.expires_in) : 900 };
}

type DevicePoll = { kind: "pending" } | { kind: "slow_down" } | { kind: "done"; pair: Pair } | { kind: "ended"; why: string };

export async function devicePoll(d: OAuthNet, tokenEndpoint: string, deviceCode: string, client: Client): Promise<DevicePoll> {
  const form = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, client_id: client.id });
  // A confidential client authenticates here too (Google's limited-input clients).
  if (client.secret) form.set("client_secret", client.secret);
  const r = await postForm(d, tokenEndpoint, form).catch(() => undefined);
  if (!r || r.status >= 500) return { kind: "pending" };
  const err = str(r.body.error) ?? "";
  if (err === "authorization_pending") return { kind: "pending" };
  if (err === "slow_down") return { kind: "slow_down" };
  if (err === "expired_token") return { kind: "ended", why: "the code expired before it was entered" };
  if (err === "access_denied") return { kind: "ended", why: "access was denied on the vendor's page" };
  if (err) return { kind: "ended", why: `the vendor refused: ${String(r.body.error_description ?? err).slice(0, 200)}` };
  try {
    return { kind: "done", pair: parsePair(r.body) };
  } catch (e) {
    return { kind: "ended", why: errText(e) };
  }
}
