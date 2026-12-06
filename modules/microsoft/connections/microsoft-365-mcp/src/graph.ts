// Microsoft Graph v1.0 as the signed-in owner, and the sign-in itself (the SDK's OAuth 2.1 + PKCE flow with Entra's fixed endpoints).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { oauth, SignInError, type Auth } from "@aidenhq/sdk/vendor/oauth";

export const GRAPH = "https://graph.microsoft.com/v1.0";
const AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";
/** What Connect offers: the owner picks (read-only mail and calendar included); the recommended set is pre-selected. Mail and Calendars scopes need an admin's consent in tenants on Microsoft's default consent policy. */
export const SCOPES = ["Mail.Read", "Mail.ReadWrite", "Mail.Send", "Calendars.Read", "Calendars.ReadWrite", "Files.Read"];
export const RECOMMENDED = ["Mail.ReadWrite", "Mail.Send", "Calendars.ReadWrite", "Files.Read"];
/** Always asked besides the owner's pick: User.Read names the account (the feeds' resource, the connection check), offline_access gives a refresh token. */
const ALWAYS = ["User.Read", "offline_access"];

export class GraphError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

export type GraphCall = <T = any>(path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<T>;

/**
 * Graph calls with the owner's token. Every call asks for immutable ids, so a message keeps its id when a rule or the owner moves
 * it (the feed's dedupe and the tools' ids depend on it), and for text bodies. `path` is a Graph path or a Graph link Graph handed
 * back (a delta or next link); any other address is refused, so a token never leaves Graph.
 */
export function graph(auth: Auth, fetchImpl: typeof fetch = fetch): GraphCall {
  return async (path, init = {}) => {
    const url = path.startsWith("https://") ? path : `${GRAPH}${path}`;
    // Checked as fetch will send it (dot segments resolved): a path that leaves /v1.0/ is refused, an encoded dot too.
    if (!url.startsWith(`${GRAPH}/`) || !new URL(url).href.startsWith(`${GRAPH}/`) || /%2e/i.test(url.split("?")[0]!)) throw new Error("refused: not a Microsoft Graph address");
    for (let refreshed = false, waited = false; ; ) {
      const res = await fetchImpl(url, {
        method: init.method ?? "GET",
        redirect: "error",
        headers: {
          ...(await auth.headers()),
          accept: "application/json",
          prefer: 'IdType="ImmutableId", outlook.body-content-type="text", outlook.timezone="UTC", odata.maxpagesize=200',
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      // A token Graph refuses before its expiry (revoked session, changed password): refresh once, then let the refusal stand.
      if (res.status === 401 && !refreshed) { refreshed = true; await auth.refresh(); continue; }
      // Throttled: wait what Graph asks (at most 10 s) once; a longer wait is the next poll's or the caller's.
      const after = Number(res.headers.get("retry-after"));
      if ((res.status === 429 || res.status === 503) && !waited && after >= 0 && after <= 10) { waited = true; await new Promise((r) => setTimeout(r, after * 1000)); continue; }
      const text = await res.text();
      let body: any;
      try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
      if (!res.ok) throw new GraphError(res.status, `Microsoft Graph ${res.status}: ${String(body?.error?.message ?? text).slice(0, 300)}`, body?.error?.code);
      return body;
    }
  };
}

/**
 * The sign-in. The client is the owner's own Entra app, a public client (PKCE, no secret) whose redirect is the board's own
 * https callback (or its loopback address on a board with no https one). Entra issues a refresh token only for `offline_access`, which the SDK adds only
 * for discovered endpoints, so it is appended to the authorize URL here, with User.Read.
 */
export function microsoftAuth(o: { stateDir: string; clientId: () => string | undefined; fetchImpl?: typeof fetch }): Auth {
  const fetchImpl = o.fetchImpl;
  const auth = oauth({
    name: "Microsoft 365",
    mcpUrl: GRAPH,
    stateDir: o.stateDir,
    client: () => { const id = o.clientId(); return id ? { id } : undefined; },
    endpoints: { authorize: `${AUTHORITY}/authorize`, token: `${AUTHORITY}/token` },
    scopes: { supported: SCOPES, recommended: RECOMMENDED },
    resource: false,
    ...(fetchImpl ? { fetchImpl } : {}),
    accepts: async (token) => {
      const r = await (fetchImpl ?? fetch)(`${GRAPH}/me?$select=id`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
      if (r.status === 401) return false;
      if (!r.ok) throw new Error(`Microsoft Graph answered ${r.status}`);
      return true;
    },
  });
  const flow = auth.signIn!;
  const start = flow.start.bind(flow);
  flow.start = async (redirectUri, scopes, target) => {
    if (!o.clientId()) throw new SignInError(NO_CLIENT);
    const { url } = await start(redirectUri, scopes, target);
    const u = new URL(url);
    u.searchParams.set("scope", [...new Set([...(u.searchParams.get("scope") ?? "").split(" ").filter(Boolean), ...ALWAYS])].join(" "));
    u.searchParams.set("prompt", "select_account");
    return { url: u.toString() };
  };
  return auth;
}

export const NO_CLIENT = "Microsoft 365 needs your own Entra app: follow the steps at #/setup/microsoft and paste its client ID, then Connect";

/**
 * The status the board reads. `client_id` is the Entra app the board keys the redirect a sign-in last landed with on: the one the
 * grant was made with, else the configured one. A grant made with another app than the configured one is not a sign-in: the
 * owner replaced the app, so the board says Connect and starts from the https callback the new app was registered with.
 */
export function signInStatus(auth: Auth, configured: string | undefined, stateDir: string) {
  const s = auth.status();
  const granted = auth.signedIn() ? (() => { try { return (JSON.parse(readFileSync(join(stateDir, "token.json"), "utf8")) as { client_id?: string }).client_id; } catch { return undefined; } })() : undefined;
  if (granted && configured && granted !== configured) return { state: "missing", since: s.since, detail: "Your Microsoft app changed since it was connected: Connect again", client_id: configured };
  const client_id = granted ?? configured;
  return { ...s, ...(client_id ? { client_id } : {}) };
}

/** Whether the sign-in's granted scopes include one of `scopes` (Entra answers short names for Graph); an unknown grant passes. */
export function granted(auth: Auth, scopes: string[]): boolean {
  const s = auth.status().scope;
  if (!s) return true;
  const have = new Set(s.toLowerCase().split(/\s+/).map((x) => x.replace(/^https:\/\/graph\.microsoft\.com\//, "")));
  return scopes.some((x) => have.has(x.toLowerCase()));
}
