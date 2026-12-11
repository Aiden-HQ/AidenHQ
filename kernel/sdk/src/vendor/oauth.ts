// OAuth 2.1 + PKCE sign-in for a vendor MCP connection (proxy.ts) as the owner, started from the board (callback at its https address or loopback). The client is registered dynamically (RFC 7591) or is one the owner made in the vendor (HubSpot, Slack).
// Only this service sees tokens: /state/token.json (0600), refreshed here, rotated pairs written back atomically.
// A token is bound to its MCP address (query included), RFC 8707 `resource`, tenant headers (hash) and issuer: a change reads as signed out so a token never reaches an endpoint it wasn't issued for; a pre-binding token works while its resource matches and no tenant header applies. A refresh answer never rewrites those fields or the next refresh's target.
// Discovery takes only https endpoints (http on loopback for tests), metadata whose issuer names itself and a resource on the MCP server's origin; no request follows a redirect or reaches a private address.
// Modules import it from npm (@aidenhq/sdk/vendor/oauth) at an exact pin: a change here needs a package.json version bump, which publishes it.
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns";
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { canSaveState, saveState } from "../state-secrets.ts";

/** Sign-in state for the board's banner and the healthcheck; `none`: the connection signs in to nothing. */
export interface AuthStatus {
  state: "missing" | "ok" | "expired" | "unknown" | "none";
  since: string;
  detail?: string;
  scope?: string;
  /** Signs in by a pasted value (a service token), never a browser sign-in: the board's Connect asks for it while not ok. */
  paste?: boolean;
}

export class AuthError extends Error {}
export class SignInError extends Error {}

export interface SignInFlow {
  /** `target`: the account or new client a sign-in is for, whose own scopes are pre-selected (a connection with several). */
  scopes(target?: SignInTarget): Promise<{ supported: string[]; recommended: string[] }>;
  start(redirectUri: string, scopes?: string[], target?: SignInTarget): Promise<{ url: string }>;
  finish(state: string, code: string): Promise<void>;
}

/** Which account a sign-in is for, on a connection with several (Slack's workspaces): one to reconnect, or the client a new one uses. */
export interface SignInTarget {
  account?: string;
  client_id?: string;
}

export interface DeviceStart {
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}
export interface DeviceState {
  state: "idle" | "pending" | "ok" | "expired" | "denied" | "cancelled" | "failed";
  detail?: string;
}
/** Sign-in without a browser (GitHub, like `gh`): start asks for a code, this service polls until the token lands, the code expires or the board cancels; a new start cancels the previous. */
export interface DeviceFlow {
  start(onSignedIn?: () => void): Promise<DeviceStart>;
  state(): DeviceState;
  cancel(): void;
}

export interface Auth {
  headers(): Promise<Record<string, string>>;
  refresh(): Promise<void>;
  status(): AuthStatus;
  /** Verifies the sign-in with the vendor before its status is read (a token's cheap authenticated read, kept briefly). */
  check?(): Promise<void>;
  /** Whether the vendor refuses the current token right now (its own cheap authenticated read): a 401 or a refused refresh proves nothing alone. Absent: the connection can't tell. */
  refused?(): Promise<boolean>;
  /** Completed sign-ins: a refresh keeps it, a new sign-in bumps it, so callers can tell a refreshed token from a replaced one. Absent: can't tell. */
  signInCount?(): number;
  mark(state: "ok" | "expired", detail?: string): void;
  signedIn(): boolean;
  signIn?: SignInFlow;
  device?: DeviceFlow;
  disconnect?(account?: string): Promise<void>;
}

export function staticAuth(headers: Record<string, string> = {}): Auth {
  const since = new Date().toISOString();
  return { headers: async () => headers, refresh: async () => {}, status: () => ({ state: "none", since }), mark: () => {}, signedIn: () => true, signInCount: () => 0 };
}

export interface OAuthOptions {
  name: string;
  mcpUrl: string;
  stateDir: string;
  /** Sent on every upstream request and on discovery's probe (Grafana Cloud: x-grafana-url). */
  headers?: Record<string, string>;
  /** A client the owner made in the vendor (HubSpot, Slack); without one the client is registered dynamically. */
  client?: () => { id: string; secret?: string } | undefined;
  /** The board's https address (default: BOARD_URL, from the host's BOARD_LAN_URL): the one redirect besides loopback. */
  boardUrl?: string;
  /** Fixed endpoints (Slack); without them they are discovered (RFC 9728, then RFC 8414). */
  endpoints?: { authorize: string; token: string };
  /** `supported`: scopes the owner may pick when the vendor doesn't list them (empty: never ask); `recommended`: pre-selected (default all); `separator`: join (default a space). */
  scopes?: { supported?: string[]; recommended?: string[]; separator?: string };
  /** false: never send RFC 8707 `resource` (default: the MCP URL without its query). */
  resource?: false;
  /** A vendor's token answer in the standard shape (Slack nests the user token under authed_user). */
  tokenAnswer?: (json: Record<string, unknown>) => Record<string, unknown>;
  /** Sign in by device code (RFC 8628): `endpoint` is the device authorization endpoint, the token endpoint is `endpoints.token` (else discovered).
   * `endpoint` and `client_id` may be resolvers, given the issuer discovery found, so a vendor's metadata and a client
   * registration happen on the first sign-in (Primer discovers its device endpoint and registers its connector once). */
  device?: { endpoint: string | ((issuer: string) => string | Promise<string>); client_id: string | ((issuer: string) => string | Promise<string>); scopes?: string[] };
  fetchImpl?: typeof fetch;
  /** Whether the vendor still answers this access token (false only when it refuses it). With it, a refused refresh or a stray 401 never marks a working token expired, and an expired mark heals itself once the token answers. */
  accepts?: (accessToken: string) => Promise<boolean>;
  /** How often an expired mark re-asks `accepts` (default 30 s). */
  healMs?: number;
  /** How a device sign-in waits between polls and a refresh between tries (tests: no wait). */
  wait?: (ms: number) => Promise<void>;
  /** Where the token lives (default: token.json in `stateDir`): a connection with several accounts keeps one per account. */
  store?: TokenStore;
}

/** Where a sign-in's token is kept. `read` returns the same object until `write` replaces it, so a refresh can tell a new sign-in saved meanwhile; a throwing `write` saves nothing. */
export interface TokenStore {
  read(): StoredToken | undefined;
  /** Resolves once the token is persisted: nothing is kept in memory or used before that. */
  write(t: StoredToken): void | Promise<void>;
}

/** Writes `text` as the state file at `path`: through the kernel (awaited, into the module's own secret store) when this service can reach it, else beside the reads (a dev or test run). */
async function persist(path: string, text: string): Promise<void> {
  if (canSaveState()) return void (await saveState(basename(path), text));
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** token.json (0600), written atomically; a file removed from outside reads as signed out. A token this process saved stays read until the file shows (a hosted mount projects a save a moment after the kernel answers) and is dropped only once the file has been there and is gone. */
export function fileStore(path: string): TokenStore {
  let token: StoredToken | undefined;
  let seen = false;
  return {
    read() {
      if (!existsSync(path)) {
        if (seen) (token = undefined), (seen = false);
        return token;
      }
      seen = true;
      return (token ??= JSON.parse(readFileSync(path, "utf8")) as StoredToken);
    },
    async write(t) {
      await persist(path, JSON.stringify(t, null, 2));
      token = t;
    },
  };
}

/** token.json: the pair plus the client it belongs to. Extra fields a vendor answered (Slack's user_id) are kept. */
export interface StoredToken {
  access_token: string;
  refresh_token?: string;
  expires_at?: number; // epoch ms
  scope?: string;
  client_id?: string;
  client_secret?: string;
  token_endpoint?: string;
  resource?: string;
  endpoint?: string;
  issuer?: string;
  /** sha256 of the extra headers it was issued under (Grafana Cloud's stack); absent without any. */
  tenant?: string;
  [extra: string]: unknown;
}

interface Endpoints {
  authorize: string;
  token: string;
  registration?: string;
  issuer: string;
  supported: string[];
  offline: boolean;
}

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/[\w/-]*$/;
const VENDOR_DOWN = new Set([502, 503, 504]);
const RETRY_WAITS = [300, 900];
// The whole sequence, under the legacy Board's 20 s check ceiling; the first try keeps room for a slow answer.
const RETRY_BUDGET_MS = 18_000;
const RETRY_ATTEMPT_MIN_MS = 1_500;
export function redirectAllowed(redirectUri: string, boardUrl = process.env.BOARD_URL ?? ""): boolean {
  if (LOOPBACK.test(redirectUri)) return true;
  const board = URL.canParse(boardUrl) ? new URL(boardUrl) : undefined;
  if (board?.protocol !== "https:" || !redirectUri.startsWith(`${board.origin}/`)) return false;
  return /^\/[\w/-]*$/.test(redirectUri.slice(board.origin.length));
}
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined);
/** An endpoint discovery may hand a credential to: https, or http on loopback (a local test server). */
const secure = (u: unknown): boolean => typeof u === "string" && URL.canParse(u) && (new URL(u).protocol === "https:" || (new URL(u).protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(u).hostname)));
const sameIssuer = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
/** A private, loopback, link-local or shared address: never a vendor's sign-in server. */
export function privateAddress(ip: string): boolean {
  // An IPv4-mapped IPv6 address in either form (::ffff:10.0.0.5, or ::ffff:a00:5 as URL writes it) is its IPv4 address.
  const m = /^(?:0{0,4}:){0,4}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  const v4 = m ? [parseInt(m[1]!, 16) >> 8, parseInt(m[1]!, 16) & 255, parseInt(m[2]!, 16) >> 8, parseInt(m[2]!, 16) & 255].join(".") : ip.replace(/^::ffff:/i, "");
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const x = ip.toLowerCase();
  return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith("ff");
}
/** The address a connection is opened to: refused when private, at connect time (a second DNS answer can't slip past it). */
const publicLookup: LookupFunction = (host, opts, done) =>
  lookup(host, { ...opts, all: true }, (err, addrs) => {
    if (err) return done(err, "", 0);
    const list = addrs as unknown as { address: string; family: number }[];
    const bad = list.find((a) => privateAddress(a.address));
    if (bad || !list.length) return done(new SignInError(`refused ${host}: it resolves to a private network address`), "", 0);
    return (opts as { all?: boolean }).all ? (done as unknown as (e: null, a: typeof list) => void)(null, list) : done(null, list[0]!.address, list[0]!.family);
  });
/** fetch for OAuth calls: https only, each connection's address checked as the socket opens (TLS still verifies the name), no redirects. */
export const publicFetch: typeof fetch = (input, init) => new Promise((resolve, reject) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.protocol !== "https:" || (isIP(url.hostname.replace(/^\[|\]$/g, "")) && privateAddress(url.hostname.replace(/^\[|\]$/g, "")))) return reject(new SignInError(`refused ${url.host}: only public https addresses`));
  const body = init?.body == null ? undefined : String(init.body);
  const headers = { ...(init?.headers as Record<string, string> | undefined), ...(init?.body instanceof URLSearchParams ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}) };
  const req = request(url, { method: init?.method ?? "GET", headers, lookup: publicLookup, signal: init?.signal ?? undefined }, (res) => {
    if ((res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400) { res.resume(); return reject(new TypeError(`${url.host} answered a redirect`)); }
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 502, headers: Object.entries(res.headers).flatMap(([k, v]) => (v == null ? [] : [[k, String(v)]] as [string, string][])) })));
    res.on("error", reject);
  });
  req.on("error", reject);
  req.end(body);
});

export function oauth(o: OAuthOptions): Auth {
  const fetchImpl = o.fetchImpl ?? publicFetch;
  const store = o.store ?? fileStore(join(o.stateDir, "token.json"));
  const clientPath = join(o.stateDir, "client.json");
  // The resource a token is for (RFC 8707): the MCP endpoint without its query (Atlassian's ?tools=all).
  // No address (cleared setting): no resource; reads as not set up.
  const resourceOf = () => { if (o.resource === false || !URL.canParse(o.mcpUrl)) return undefined; const u = new URL(o.mcpUrl); return u.origin + u.pathname; };
  // The tenant a token is for: the extra headers sent with it (Grafana Cloud's x-grafana-url), hashed; none without any.
  const tenantOf = () => (o.headers && Object.keys(o.headers).length ? createHash("sha256").update(JSON.stringify(Object.entries(o.headers).map(([k, v]) => [k.toLowerCase(), v]).sort())).digest("hex") : undefined);
  // The saved token while bound to this resource and tenant. A pre-binding token works only where its identity is on record (resource matches, no tenant sent); one lacking a tenant the connection now sends can't be verified: Connect again.
  let unbound = false;
  const current = (): StoredToken | undefined => {
    const t = store.read();
    if (!t || !URL.canParse(o.mcpUrl)) return (unbound = false), undefined;
    const resource = resourceOf();
    unbound = Boolean((t.endpoint !== undefined && t.endpoint !== o.mcpUrl) || (resource && t.resource !== resource) || t.tenant !== tenantOf());
    return unbound ? undefined : t;
  };
  const binding = () => { const resource = resourceOf(), tenant = tenantOf(); return { endpoint: o.mcpUrl, ...(resource ? { resource } : {}), ...(tenant ? { tenant } : {}) }; };
  const BOUND = ["endpoint", "resource", "tenant", "issuer", "token_endpoint", "client_id", "client_secret"];
  const strip = <T extends object>(x: T): T => Object.fromEntries(Object.entries(x).filter(([k]) => !BOUND.includes(k))) as T;
  const changed = () => `${o.name}'s address changed since it was connected: Connect again`;
  const pending = new Map<string, { verifier: string; redirectUri: string; ep: Endpoints; client: { id: string; secret?: string }; expires: number }>();
  let refreshing: Promise<StoredToken> | undefined;
  // A stored token that nothing has refused is signed in: "unknown" after every restart read as "Needs setup" on the board.
  const usable = () => {
    try {
      const t = current();
      return Boolean(t?.access_token) && (Boolean(t!.refresh_token) || !t!.expires_at || t!.expires_at > Date.now());
    } catch {
      return false;
    }
  };
  let status: AuthStatus = { state: usable() ? "ok" : "unknown", since: new Date().toISOString() };
  // A completed sign-in, not a refresh: a caller holding a token from before can tell the two apart (proxy.ts, client.ts).
  let signedInCount = 0;

  // JSON asked for explicitly: GitHub's OAuth endpoints answer form-encoded otherwise.
  // Never a redirect: a credential (a code, a refresh token, a client secret) must not follow one to another host.
  const json = async (url: string, init?: RequestInit) => {
    const res = await fetchImpl(url, { ...init, redirect: "error", headers: { accept: "application/json", ...(init?.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(15_000) });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  function parse(raw: Record<string, unknown>, now = Date.now()): Pick<StoredToken, "access_token" | "refresh_token" | "expires_at" | "scope"> {
    const a = o.tokenAnswer ? o.tokenAnswer(raw) : raw;
    if (typeof a.error === "string" || a.ok === false) throw new AuthError(`${o.name} OAuth error: ${String(a.error ?? "refused")}`);
    if (typeof a.access_token !== "string" || !a.access_token) throw new AuthError(`${o.name} OAuth answer had no access token`);
    const expiresIn = Number(a.expires_in);
    const { expires_in: _e, ok: _o, ...rest } = a;
    return {
      ...rest,
      access_token: a.access_token,
      refresh_token: typeof a.refresh_token === "string" ? a.refresh_token : undefined,
      expires_at: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : undefined,
      scope: typeof a.scope === "string" ? a.scope : undefined,
    };
  }

  /** The vendor refuses the current token: true when `accepts` says so, or can't be asked (the old rule); a vendor that errors isn't a refusal. */
  async function refused(): Promise<boolean> {
    if (!o.accepts) return true;
    try {
      return !(await o.accepts(load().access_token));
    } catch {
      return false;
    }
  }

  // An expired mark is a claim about the token: re-ask the vendor while it stands; a token that answers is signed in. A reconnect marks ok itself.
  let healer: ReturnType<typeof setInterval> | undefined;
  function mark(state: "ok" | "expired", detail?: string) {
    if (state === "ok" && healer) { clearInterval(healer); healer = undefined; }
    if (status.state === state && status.detail === detail) return;
    status = { state, since: new Date().toISOString(), ...(detail ? { detail } : {}) };
    if (state === "expired" && o.accepts && !healer) {
      // Only a confirmed answer heals: a timeout or a vendor 5xx (accepts throws) leaves the mark.
      healer = setInterval(() => void Promise.resolve().then(() => o.accepts!(load().access_token)).then((ok) => { if (ok && status.state === "expired") mark("ok"); }, () => undefined), o.healMs ?? 30_000);
      healer.unref?.();
    }
  }

  function load(): StoredToken {
    const t = current();
    if (!t) throw new AuthError(unbound ? changed() : `${o.name} isn't connected yet (Connect on the board)`);
    return t;
  }

  // Commits one at a time: a refresh's save checks, inside its turn, that the token it refreshed is still the current one, so a
  // reconnect that committed while it waited is never overwritten by the older grant.
  let commits: Promise<unknown> = Promise.resolve();
  const save = (t: StoredToken, still?: () => boolean): Promise<boolean> => {
    const p = commits.then(async () => { if (still && !still()) return false; await store.write(t); return true; });
    commits = p.catch(() => undefined);
    return p;
  };
  const token = () => current();

  // `retry`: whether an outage is retried. A token that has not run out is refreshed proactively with one attempt, so a
  // still-serving token is not held past the caller's deadline; only a token that has run out waits out the retries.
  async function doRefresh(retry = true): Promise<StoredToken> {
    const t = load();
    const endpoint = t.token_endpoint ?? o.endpoints?.token;
    const clientId = t.client_id ?? o.client?.()?.id;
    if (!t.refresh_token || !endpoint || !clientId) {
      const gone = await refused();
      if (token() !== t) return token()!;
      if (gone) mark("expired", "the sign-in has no refresh token");
      throw new AuthError(`${o.name} token expired and can't be refreshed (Reconnect on the board)`);
    }
    // A refresh token goes only to an https token endpoint (one saved before this check included).
    if (!secure(endpoint)) throw new AuthError(`${o.name}'s saved token endpoint isn't https (Reconnect on the board)`);
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: clientId });
    const secret = t.client_secret ?? o.client?.()?.secret;
    if (secret) body.set("client_secret", secret);
    if (t.resource) body.set("resource", t.resource);
    // A token endpoint that is down (502, 503, 504 or no answer) is retried a few times, then named as unavailable. One
    // budget bounds the whole sequence, so a hung endpoint costs one timeout and the caller still gets our sentence.
    // `tried`: an answer after an ambiguous attempt (a 502, 504 or timeout may have been acted on) is not proof a
    // refusal of the grant is final.
    const waits = retry ? RETRY_WAITS : [];
    const { res, answer, tried } = await (async (): Promise<{ res: Response; answer: Record<string, unknown>; tried: number }> => {
      const deadline = Date.now() + (waits.length ? RETRY_BUDGET_MS : 15_000);
      const unanswered = (n: number) => new AuthError(`${o.name} is unavailable: its token endpoint did not answer after ${n} tries`);
      for (let tries = 1; ; tries++) {
        // One budget for the whole sequence: each attempt may use what is left after the waits still owed, so a slow
        // but live answer is kept while a hung endpoint ends in ~15 s rather than 15 s per try.
        const future = waits.length - tries;
        const waitsLeft = waits.slice(tries - 1).reduce((sum, ms) => sum + ms, 0);
        const left = Math.floor(deadline - Date.now() - waitsLeft - RETRY_ATTEMPT_MIN_MS * future);
        if (left <= 0) throw unanswered(tries - 1);
        const signal = AbortSignal.timeout(Math.max(1, left));
        const r = await fetchImpl(endpoint, { method: "POST", body, redirect: "error", headers: { accept: "application/json" }, signal }).catch(() => undefined);
        // The body read is part of the attempt: a 200 whose body stalls is an endpoint that did not answer (the timeout
        // aborts the read too), not a refusal. A body that ends and fails to parse is still an answer.
        let answer: Record<string, unknown> | undefined;
        let hung = false;
        if (r && !VENDOR_DOWN.has(r.status)) {
          try {
            const raw = (await r.json()) as unknown;
            answer = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
          } catch (err) {
            // A body that ended but is not JSON is an answer (it fails to parse); any other read failure, the abort
            // included, is the endpoint not answering.
            hung = !(err instanceof SyntaxError);
            if (!hung) answer = {};
          }
        }
        if (r && !hung && answer) return { res: r, answer, tried: tries };
        const delay = waits[tries - 1];
        if (delay === undefined) throw new AuthError(`${o.name} is unavailable: its token endpoint ${r && !hung ? `answered ${r.status}` : "did not answer"} after ${tries} tries`);
        await wait(Math.min(delay, Math.max(0, deadline - Date.now())));
      }
    })();
    // A reconnect saved a newer grant while this refresh was in flight: its answer, good or bad, is stale.
    if (token() !== t) return token()!;
    let next;
    try {
      if (!res.ok && typeof answer.error !== "string") throw new AuthError(`${o.name} token endpoint answered ${res.status}`);
      next = parse(answer);
    } catch (err) {
      // A refusal (invalid_grant) needs the owner; a 5xx is the vendor's and may pass. A refused refresh on a token the vendor still answers (rotated refresh token reused after a restart) is not an expiry, and one after an ambiguous retry proves nothing about the grant.
      // A refusal after an ambiguous retry (a 502, 504 or timeout may have rotated the token) is not proof of expiry,
      // whichever status carried it; the SDK marks no expiry for it.
      // A 429 is a rate limit that may pass, never a refusal: it never marks the grant expired.
      if (res.status < 500 && res.status !== 429 && tried === 1) {
        const gone = await refused();
        // A reconnect saved a newer grant while the probe was in flight: its verdict is on the old token.
        if (token() !== t) return token()!;
        if (gone) mark("expired", String((err as Error).message));
      }
      throw err;
    }
    // The answer updates the token, never what it is bound to or where the next refresh goes.
    const fresh = Object.fromEntries(Object.entries(next).filter(([k]) => !BOUND.includes(k)));
    if (!(await save({ ...t, ...fresh, refresh_token: next.refresh_token ?? t.refresh_token, scope: next.scope ?? t.scope }, () => token() === t))) return token()!;
    return token()!;
  }

  const refresh = (retry = true): Promise<StoredToken> => (refreshing ??= doRefresh(retry).finally(() => (refreshing = undefined)));

  /** The vendor's endpoints and scopes: the 401 names its resource metadata (the MCP way), else the well-known paths. */
  async function discover(): Promise<Endpoints> {
    const listed = o.scopes?.supported;
    if (o.endpoints) return { ...o.endpoints, issuer: new URL(o.endpoints.authorize).origin, supported: listed ?? [], offline: false };
    const mcp = new URL(o.mcpUrl);
    const path = mcp.pathname.replace(/\/$/, "");
    const probe = await fetchImpl(o.mcpUrl, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...o.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    const named = /resource_metadata="([^"]+)"/.exec(probe?.headers.get("www-authenticate") ?? "")?.[1];
    if (named && !secure(named)) throw new SignInError(`${o.name}'s resource metadata isn't on https (${named.slice(0, 100)})`);
    let issuer = mcp.origin;
    let resourceScopes: string[] | undefined;
    for (const u of [...(named ? [named] : []), `${mcp.origin}/.well-known/oauth-protected-resource${path}`, `${mcp.origin}/.well-known/oauth-protected-resource`]) {
      const r = await json(u).catch(() => undefined);
      const servers = r?.ok ? strings(r.body.authorization_servers) : undefined;
      if (servers?.[0]) {
        // The metadata is for this server: a resource on another origin would point its sign-in somewhere else.
        const said = r!.body.resource;
        if (o.resource !== false && typeof said === "string" && (!URL.canParse(said) || new URL(said).origin !== mcp.origin)) throw new SignInError(`${o.name}'s resource metadata names another resource (${said.slice(0, 100)})`);
        if (!secure(servers[0])) throw new SignInError(`${o.name}'s sign-in server isn't on https (${servers[0].slice(0, 100)})`);
        issuer = servers[0].replace(/\/$/, "");
        resourceScopes = strings(r!.body.scopes_supported);
        break;
      }
    }
    const is = new URL(issuer);
    const isPath = is.pathname.replace(/\/$/, "");
    for (const u of [`${is.origin}/.well-known/oauth-authorization-server${isPath}`, `${is.origin}${isPath}/.well-known/openid-configuration`, `${is.origin}/.well-known/oauth-authorization-server`]) {
      const r = await json(u).catch(() => undefined);
      if (r?.ok && typeof r.body.authorization_endpoint === "string" && typeof r.body.token_endpoint === "string") {
        // RFC 8414 §3.3: the metadata names the issuer it was asked for, and every endpoint takes the code or a token over https.
        if (typeof r.body.issuer !== "string" || !sameIssuer(r.body.issuer, issuer)) throw new SignInError(`${o.name}'s sign-in server doesn't name its issuer ${issuer.slice(0, 100)} (it said ${String(r.body.issuer ?? "nothing").slice(0, 100)})`);
        for (const e of [r.body.authorization_endpoint, r.body.token_endpoint, ...(r.body.registration_endpoint === undefined ? [] : [r.body.registration_endpoint])]) if (!secure(e)) throw new SignInError(`${o.name}'s sign-in endpoints must be https (got ${String(e).slice(0, 100)})`);
        const offered = strings(r.body.scopes_supported) ?? [];
        return {
          authorize: r.body.authorization_endpoint,
          token: r.body.token_endpoint,
          ...(typeof r.body.registration_endpoint === "string" ? { registration: r.body.registration_endpoint } : {}),
          issuer,
          supported: (listed ?? (resourceScopes?.length ? resourceScopes : offered)).filter((s) => s !== "offline_access"),
          // Without offline_access there may be no refresh token, and the sign-in would end with the first access token.
          offline: offered.includes("offline_access") || Boolean(resourceScopes?.includes("offline_access")),
        };
      }
    }
    throw new SignInError(`couldn't find ${o.name}'s sign-in server for ${o.mcpUrl}`);
  }

  async function client(ep: Endpoints, redirectUri: string): Promise<{ id: string; secret?: string }> {
    if (o.client) {
      const c = o.client();
      if (!c) throw new SignInError(`${o.name}'s client isn't set up: add its client id (and secret) on the setup page`);
      return c;
    }
    const saved = existsSync(clientPath) ? (JSON.parse(readFileSync(clientPath, "utf8")) as { client_id?: string; client_secret?: string; redirect_uri?: string; issuer?: string }) : undefined;
    if (saved?.client_id && saved.redirect_uri === redirectUri && saved.issuer === ep.issuer) return { id: saved.client_id, ...(saved.client_secret ? { secret: saved.client_secret } : {}) };
    if (!ep.registration) throw new SignInError(`${o.name} doesn't offer client registration (ask an admin to enable its OAuth authorization server)`);
    const r = await json(ep.registration, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "AidenHQ", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    });
    if (!r.ok || typeof r.body.client_id !== "string") throw new SignInError(`${o.name} refused to register AidenHQ (${String(r.body.error_description ?? r.body.error ?? r.status).slice(0, 200)})`);
    const secret = typeof r.body.client_secret === "string" ? r.body.client_secret : undefined;
    await persist(clientPath, JSON.stringify({ client_id: r.body.client_id, ...(secret ? { client_secret: secret } : {}), redirect_uri: redirectUri, issuer: ep.issuer }, null, 2));
    return { id: r.body.client_id, ...(secret ? { secret } : {}) };
  }

  const recommended = (supported: string[]) => {
    const want = o.scopes?.recommended;
    return want ? want.filter((s) => !supported.length || supported.includes(s)) : supported;
  };

  const signIn: SignInFlow = {
    async scopes() {
      const { supported } = await discover();
      return { supported, recommended: recommended(supported) };
    },

    async start(redirectUri, scopes) {
      if (!redirectAllowed(redirectUri, o.boardUrl)) throw new SignInError("redirect must be a loopback address or the board's own https address");
      const ep = await discover();
      const extra = (scopes ?? []).filter((s) => s !== "offline_access" && !ep.supported.includes(s));
      if (extra.length) throw new SignInError(`${o.name} doesn't offer ${extra.join(", ")}`);
      const picked = (scopes ?? recommended(ep.supported)).filter((s) => s !== "offline_access");
      const asked = picked.length && ep.offline ? [...picked, "offline_access"] : picked;
      const c = await client(ep, redirectUri);
      const now = Date.now();
      for (const [k, p] of pending) if (p.expires < now) pending.delete(k);
      const verifier = randomBytes(48).toString("base64url");
      const state = randomBytes(24).toString("base64url");
      pending.set(state, { verifier, redirectUri, ep, client: c, expires: now + 10 * 60_000 });
      const resource = resourceOf();
      const url = new URL(ep.authorize);
      // Added to the endpoint's own query (Grafana's names the stack), never replacing it.
      const params: Record<string, string> = {
        response_type: "code",
        client_id: c.id,
        redirect_uri: redirectUri,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        state,
        ...(resource ? { resource } : {}),
        ...(asked.length ? { scope: asked.join(o.scopes?.separator ?? " ") } : {}),
      };
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      return { url: url.toString() };
    },

    async finish(state, code) {
      const p = pending.get(state);
      pending.delete(state);
      if (!p || p.expires < Date.now()) throw new SignInError("this sign-in link expired or was already used; start again from the board");
      const resource = resourceOf();
      const body = new URLSearchParams({ grant_type: "authorization_code", code, client_id: p.client.id, code_verifier: p.verifier, redirect_uri: p.redirectUri, ...(resource ? { resource } : {}) });
      if (p.client.secret) body.set("client_secret", p.client.secret);
      const r = await json(p.ep.token, { method: "POST", body });
      let parsed;
      try {
        if (!r.ok && typeof r.body.error !== "string") throw new AuthError(String(r.body.error_description ?? r.body.message ?? r.status));
        parsed = parse(r.body);
      } catch (err) {
        throw new SignInError(`${o.name} refused the sign-in: ${String((err as Error).message).slice(0, 200)}`);
      }
      await save({ ...strip(parsed), client_id: p.client.id, ...(p.client.secret ? { client_secret: p.client.secret } : {}), token_endpoint: p.ep.token, issuer: p.ep.issuer, ...binding() });
      signedInCount += 1;
      mark("ok");
    },
  };

  // The device sign-in: one run at a time; its device_code never leaves this service.
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let run: { id: number; state: DeviceState } | undefined;
  let runs = 0;
  const vendorWords = (b: Record<string, unknown>) => String(b.error_description ?? b.error ?? "").slice(0, 200);
  const device: DeviceFlow | undefined = o.device && {
    async start(onSignedIn) {
      const d = o.device!;
      const ep = o.endpoints ? undefined : await discover();
      const tokenUrl = o.endpoints?.token ?? ep!.token;
      const issuer = ep?.issuer ?? new URL(o.endpoints!.authorize).origin;
      const clientId = typeof d.client_id === "string" ? d.client_id : await d.client_id(issuer);
      if (!clientId) throw new SignInError(`${o.name}'s sign-in isn't configured yet: it has no client ID`);
      const endpoint = typeof d.endpoint === "string" ? d.endpoint : await d.endpoint(issuer);
      const body = new URLSearchParams({ client_id: clientId, ...(d.scopes?.length ? { scope: d.scopes.join(o.scopes?.separator ?? " ") } : {}) });
      const r = await json(endpoint, { method: "POST", body });
      const b = r.body;
      const uri = b.verification_uri ?? b.verification_url;
      if (!r.ok || typeof b.device_code !== "string" || typeof b.user_code !== "string" || typeof uri !== "string") throw new SignInError(`${o.name} refused to start the sign-in: ${vendorWords(b) || `it answered ${r.status}`}`);
      const expiresIn = Number(b.expires_in) > 0 ? Number(b.expires_in) : 900;
      const deviceCode = b.device_code;
      const me = { id: ++runs, state: { state: "pending" } as DeviceState };
      run = me;
      const expires = Date.now() + expiresIn * 1000;
      let interval = Number(b.interval) > 0 ? Number(b.interval) : 5;
      const end = (state: DeviceState) => { if (run === me) run.state = state; };
      void (async () => {
        while (run === me && me.state.state === "pending") {
          await wait(interval * 1000);
          if (run !== me || me.state.state !== "pending") return;
          if (Date.now() >= expires) return end({ state: "expired", detail: "the code expired before it was entered" });
          const p = await json(tokenUrl, { method: "POST", body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, client_id: clientId }) }).catch(() => undefined);
          if (!p || p.status >= 500) continue;
          const err = typeof p.body.error === "string" ? p.body.error : "";
          if (err === "authorization_pending") continue;
          if (err === "slow_down") { interval += 5; continue; }
          if (err === "expired_token") return end({ state: "expired", detail: "the code expired before it was entered" });
          if (err === "access_denied") return end({ state: "denied", detail: `access was denied on ${o.name}'s page` });
          try {
            if (err || !p.ok) throw new AuthError(vendorWords(p.body) || `${o.name} answered ${p.status}`);
            const parsed = parse(p.body);
            if (run !== me || me.state.state !== "pending") return; // cancelled while the answer was on its way: nothing saved
            // A cancel that lands while the save waits its turn wins: the token never takes effect.
            if (!(await save({ ...strip(parsed), client_id: clientId, token_endpoint: tokenUrl, issuer, ...binding() }, () => run === me && me.state.state === "pending"))) return;
            signedInCount += 1;
            mark("ok");
            end({ state: "ok" });
            onSignedIn?.();
          } catch (e) {
            return end({ state: "failed", detail: `${o.name} refused the sign-in: ${String((e as Error).message).slice(0, 200)}` });
          }
        }
      })();
      return { user_code: b.user_code, verification_uri: uri, ...(typeof b.verification_uri_complete === "string" ? { verification_uri_complete: b.verification_uri_complete } : {}), expires_in: expiresIn, interval };
    },
    state: () => run?.state ?? { state: "idle" },
    cancel() {
      if (run?.state.state === "pending") run.state = { state: "cancelled" };
    },
  };

  return {
    async headers() {
      const t = load();
      let access = t.access_token;
      if (t.expires_at && t.expires_at - 120_000 <= Date.now()) {
        try {
          // A token that has not run out yet is refreshed proactively: one attempt, so an outage keeps it serving.
          access = (await refresh(t.expires_at <= Date.now())).access_token;
        } catch (err) {
          // A refused refresh is no reason to drop a token that has not run out and still answers.
          if (status.state === "expired" || t.expires_at <= Date.now()) throw err;
        }
      }
      return { ...o.headers, authorization: `Bearer ${access}` };
    },
    async refresh() {
      await refresh();
    },
    status() {
      if (!current()) return { state: "missing", since: status.since, ...(unbound ? { detail: changed() } : o.device && !o.device.client_id ? { detail: `${o.name}'s sign-in isn't configured yet: it has no client ID` } : {}) };
      const scope = (() => { try { return load().scope; } catch { return undefined; } })();
      return { ...status, ...(scope ? { scope } : {}) };
    },
    mark,
    ...(o.accepts ? { refused } : {}),
    signedIn: () => Boolean(current()),
    signIn,
    signInCount: () => signedInCount,
    ...(device ? { device } : {}),
  };
}
