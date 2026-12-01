// `login: oidc`: one identity provider signs the owner in (authorization code with PKCE S256, state and nonce kept in a
// short-lived `__Host-` cookie, openid-client does every protocol check). Only the ID token of `issuer` whose `sub` is
// `ownerSubject` opens a session; anything else, and an offboarded instance, is refused before any cookie is made.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import * as client from "openid-client";

export const OIDC_COOKIE = "__Host-aidenhq-oidc";
const COOKIE_TTL_S = 600;

type Request = Pick<IncomingMessage, "headers">;

export class OidcRefusal extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export interface OidcOptions {
  issuer: string;
  clientId: string;
  ownerSubject: string;
  /** Where the provider returns: this instance's own callback, or a shared relay host that forwards `code` and `state` to the origin in `state`. */
  redirectUri: string;
  /** This instance's own origin: what a returning `state` must name. */
  origin: string;
  /** The vault secret relay_key: signs `state`, so a relay (or anyone) can't forge one for this instance. */
  relayKey: () => string;
  now?: () => number;
  /** The vault secret oidc_client_secret, read when the provider is first asked. */
  secret: () => string;
  /** True when the provider's app policy requires a multi-factor step for this client (settings.oidc_require_mfa): then only an ID token that records a second factor (amr non-password, or acr > 0) signs anyone in. The provider enforces the step; without its claim nothing is assumed. */
  requireMfa?: () => boolean;
  /** Opens the owner's session once the provider vouched for the pair. */
  signIn: (who: { issuer: string; subject: string }, req: Request) => Promise<{ cookies: string[] }>;
  /** True after the platform offboarded the instance: nobody signs in. */
  offboarded?: () => boolean;
  /** openid-client request options (tests only: the in-test issuer speaks http). */
  execute?: client.DiscoveryRequestOptions["execute"];
}

export type Oidc = ReturnType<typeof createOidc>;

export function createOidc(o: OidcOptions) {
  let found: Promise<client.Configuration> | undefined;
  // openid-client defaults to client_secret_post and never picks from the issuer's token_endpoint_auth_methods_supported. Okta's web
  // app defaults to client_secret_basic (HTTP Basic), so when the discovery document advertises it (or advertises nothing) the
  // secret goes that way; only an issuer that names client_secret_post alone (or client_secret_jwt/private_key_jwt without basic) gets POST.
  const config = () => (found ??= client.discovery(new URL(o.issuer), o.clientId, o.secret(), undefined, o.execute ? { execute: o.execute } : undefined)
    .then((c) => (clientAuth(c.serverMetadata().token_endpoint_auth_methods_supported) === "client_secret_basic" ? client.discovery(new URL(o.issuer), o.clientId, o.secret(), client.ClientSecretBasic(o.secret()), o.execute ? { execute: o.execute } : undefined) : c))
    .catch((e: unknown) => { found = undefined; throw e; }));
  const now = o.now ?? Date.now;
  const sign = (body: string) => createHmac("sha256", o.relayKey() || (() => { throw new OidcRefusal(503, "the relay_key secret isn't set: oidc sign-in is off until it is"); })()).update(body).digest("base64url");
  // state = base64url(JSON {origin, nonce, ts}) "." HMAC-SHA256(relay_key, that part): the relay reads the origin to know where to forward.
  const makeState = () => { const body = Buffer.from(JSON.stringify({ origin: o.origin, nonce: randomBytes(16).toString("base64url"), ts: now() })).toString("base64url"); return `${body}.${sign(body)}`; };
  const stateOk = (state: string): boolean => {
    const [body = "", sig = ""] = state.split(".");
    const want = Buffer.from(sign(body)), got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
    try { const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); return s.origin === o.origin && Number.isFinite(s.ts) && now() - s.ts >= -60_000 && now() - s.ts <= COOKIE_TTL_S * 1000; } catch { return false; }
  };
  const pack = (v: Record<string, string>) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const unpack = (c: string): Record<string, string> | undefined => { try { const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8")); return v && typeof v === "object" ? v : undefined; } catch { return undefined; } };
  const holds = (name: string, cookie: string | undefined) => { const hit = String(cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${name}=`)); return hit?.slice(name.length + 1); };
  return {
    redirectUri: o.redirectUri,
    /** The provider's authorize address, and the cookie that holds this attempt's state, nonce and verifier. `next` returns after sign-in. */
    async start(next: string): Promise<{ url: string; cookie: string }> {
      if (o.offboarded?.()) throw new OidcRefusal(403, "this instance was offboarded");
      const verifier = client.randomPKCECodeVerifier(), state = makeState(), nonce = client.randomNonce();
      const url = client.buildAuthorizationUrl(await config(), {
        redirect_uri: o.redirectUri, scope: "openid email profile", code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256", state, nonce,
      });
      return { url: url.toString(), cookie: `${OIDC_COOKIE}=${pack({ state, nonce, verifier, next })}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_TTL_S}` };
    },

    /** The provider's return: the whole callback address and the request's cookies. The state cookie is spent either way. */
    async finish(callback: URL, req: Request): Promise<{ cookies: string[]; next: string }> {
      const attempt = unpack(holds(OIDC_COOKIE, req.headers.cookie) ?? "");
      if (!attempt?.state || !attempt.nonce || !attempt.verifier) throw new OidcRefusal(400, "this sign-in link expired or was already used; start again");
      if (o.offboarded?.()) throw new OidcRefusal(403, "this instance was offboarded");
      if (!stateOk(callback.searchParams.get("state") ?? "")) throw new OidcRefusal(400, "this sign-in link expired or wasn't made here; start again");
      let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
      try {
        tokens = await client.authorizationCodeGrant(await config(), callback, { pkceCodeVerifier: attempt.verifier, expectedState: attempt.state, expectedNonce: attempt.nonce, idTokenExpected: true });
      } catch {
        throw new OidcRefusal(400, "the sign-in didn't complete; start again");
      }
      const claims = tokens.claims() as (ReturnType<NonNullable<typeof tokens.claims>> & { amr?: unknown; acr?: unknown }) | undefined;
      // openid-client checked the issuer against the provider's metadata; the pair is checked against the settings, exactly.
      if (claims?.iss !== o.issuer || claims.sub !== o.ownerSubject) throw new OidcRefusal(403, "this account can't sign in here");
      // The owner's account is flagged enrolled (`ready` every check), so an ID token that records only a password elsewhere is refused when the app requires a second factor (oauth-rs `acr`/`amr`, RFC 8176).
      if (o.requireMfa?.() && !secondFactor(claims.amr, claims.acr)) throw new OidcRefusal(403, "sign-in needs a second factor: this provider didn't record one for this session");
      const { cookies } = await o.signIn({ issuer: o.issuer, subject: claims.sub }, req).catch(() => { throw new OidcRefusal(403, "this account can't sign in here"); });
      return { cookies, next: attempt.next ?? "" };
    },

    /** Expires the attempt's cookie. */
    clear: () => `${OIDC_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
  };
}

/** A second factor from the ID token's `amr` (methods used: any but password-only) or `acr` (a level above 0): RFC 8176 / OIDC `acr`. */
export function secondFactor(amr: unknown, acr: unknown): boolean {
  const methods = Array.isArray(amr) ? amr.filter((m): m is string => typeof m === "string") : typeof amr === "string" ? [amr] : [];
  if (methods.some((m) => m !== "pwd" && m !== "password" && m !== "user")) return true;
  return typeof acr === "string" ? !/^(?:0+|urn:.*:0)$/.test(acr) && !/^(?:none|loa0|ial1)$/i.test(acr) : typeof acr === "number" ? acr > 0 : false;
}

/** How a discovery document says the client's secret is sent: Basic unless it names POST and not Basic, or names no secret method at all (an absent list is Basic, every major issuer's default). */
export function clientAuth(methods: readonly string[] | undefined): "client_secret_basic" | "client_secret_post" {
  const m = (methods ?? []).map(String);
  if (m.includes("client_secret_basic")) return "client_secret_basic";
  if (!m.length) return "client_secret_basic";
  return "client_secret_post";
}
