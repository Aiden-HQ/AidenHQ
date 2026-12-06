// `login: oidc`: one identity provider signs the owner in (authorization code with PKCE S256, state and nonce kept in a
// short-lived `__Host-` cookie; openid-client does every protocol check). Only the ID token of the configured issuer whose
// `sub` is the configured owner subject opens a session; anything else is refused before any cookie is made.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as client from "openid-client";
import { z } from "zod";
import { refuse, type Refusal } from "../kinds/index.ts";

const COOKIE = "__Host-aidenhq-oidc";
const TTL_S = 600;

export type OidcSettings = { issuer: string; clientId: string; ownerSubject: string; redirectUri: string; requireMfa: boolean };
export type OidcRefusal = Refusal & { status: 400 | 403 | 502 | 503 };
type OidcDeps = {
  // This instance's own origin: what a returning `state` must name.
  origin(): string;
  // Read on every start and callback: the settings live, the vault's `oidc_client_secret` and `relay_key`.
  settings(): OidcSettings | undefined;
  secret(name: "oidc_client_secret" | "relay_key"): string;
  // `mfa`: whether the ID token records a second factor; `clientId`: the audience it was checked against. Both are
  // rechecked against the policy at issue.
  signIn(who: { issuer: string; subject: string; clientId: string; mfa: boolean }): Promise<{ cookie: string } | Refusal>;
  now?(): number;
  // openid-client request options (tests only: the in-test issuer speaks http).
  execute?: client.DiscoveryRequestOptions["execute"];
};

const no = (status: OidcRefusal["status"], code: string, why: string): OidcRefusal => ({ ...refuse(code, why), status });
const Attempt = z.object({ state: z.string().min(1), nonce: z.string().min(1), verifier: z.string().min(1), next: z.string() });
const StateBody = z.object({ origin: z.string(), nonce: z.string(), ts: z.number() });
const Claims = z.object({ iss: z.string(), sub: z.string(), amr: z.unknown().optional(), acr: z.unknown().optional() });
const equal = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const json = (s: string): unknown => {
  try {
    return JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
};
export const cookieValue = (header: string, name: string): string | undefined =>
  header.split(";").map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

export function createOidc(o: OidcDeps) {
  let found: { key: string; config: Promise<client.Configuration> } | undefined;
  // openid-client defaults to client_secret_post; most issuers (Okta's web app) default to Basic, so Basic is used unless the
  // discovery document names POST alone. Any changed setting or secret discovers again; a failed discovery is forgotten.
  const config = (s: OidcSettings, secret: string) => {
    const key = JSON.stringify([s.issuer, s.clientId, secret]);
    if (found?.key === key) return found.config;
    const opts = o.execute ? { execute: o.execute } : undefined;
    const discovered = client
      .discovery(new URL(s.issuer), s.clientId, secret, undefined, opts)
      .then((c) => {
        if (!basic(c.serverMetadata().token_endpoint_auth_methods_supported)) return c;
        // The same discovery document, with Basic client auth: no second round trip.
        const cfg = new client.Configuration(c.serverMetadata(), s.clientId, secret, client.ClientSecretBasic(secret));
        for (const fn of o.execute ?? []) fn(cfg);
        return cfg;
      })
      .catch((e: unknown) => {
        if (found?.key === key) found = undefined;
        throw e;
      });
    found = { key, config: discovered };
    return discovered;
  };
  const now = o.now ?? Date.now;
  const sign = (key: string, body: string) => createHmac("sha256", key).update(body).digest("base64url");
  // state = base64url(JSON {origin, nonce, ts}) "." HMAC(relay_key): a shared relay reads the origin to forward to; nobody forges one.
  const makeState = (key: string) => {
    const body = Buffer.from(JSON.stringify({ origin: o.origin(), nonce: randomBytes(16).toString("base64url"), ts: now() })).toString("base64url");
    return `${body}.${sign(key, body)}`;
  };
  const stateOk = (key: string, state: string): boolean => {
    const [body = "", sig = "", extra] = state.split(".");
    if (extra !== undefined || !equal(sig, sign(key, body))) return false;
    const s = StateBody.safeParse(json(body));
    return s.success && s.data.origin === o.origin() && now() - s.data.ts >= -60_000 && now() - s.data.ts <= TTL_S * 1000;
  };
  const ready = (): { s: OidcSettings; secret: string; relay: string } | OidcRefusal => {
    const s = o.settings();
    if (!s) return no(503, "oidc_unset", "OIDC sign-in isn't configured: set oidc_issuer, oidc_client_id, oidc_owner_subject and oidc_redirect_uri");
    const relay = o.secret("relay_key");
    if (!relay) return no(503, "oidc_unset", "the relay_key secret isn't set: OIDC sign-in is off until it is");
    return { s, secret: o.secret("oidc_client_secret"), relay };
  };

  return {
    // The provider's authorize address and the cookie holding this attempt's state, nonce and verifier.
    async start(next: string): Promise<{ url: string; cookie: string } | OidcRefusal> {
      const r = ready();
      if ("kind" in r) return r;
      const verifier = client.randomPKCECodeVerifier();
      const state = makeState(r.relay);
      const nonce = client.randomNonce();
      let cfg: client.Configuration;
      try {
        cfg = await config(r.s, r.secret);
      } catch {
        return no(502, "oidc_unreachable", "the identity provider didn't answer");
      }
      const url = client.buildAuthorizationUrl(cfg, {
        redirect_uri: r.s.redirectUri,
        scope: "openid email profile",
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
      });
      const value = Buffer.from(JSON.stringify({ state, nonce, verifier, next })).toString("base64url");
      return { url: url.toString(), cookie: `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${TTL_S}` };
    },

    // The provider's return (its query) and the request's cookies. The caller clears the state cookie either way.
    async finish(search: string, cookies: string): Promise<{ cookie: string; next: string } | OidcRefusal> {
      const attempt = Attempt.safeParse(json(cookieValue(cookies, COOKIE) ?? ""));
      if (!attempt.success) return no(400, "oidc_state", "this sign-in link expired or was already used; start again");
      const r = ready();
      if ("kind" in r) return r;
      const back = new URL(`${r.s.redirectUri.split("?")[0]}${search}`);
      if (!stateOk(r.relay, back.searchParams.get("state") ?? "")) return no(400, "oidc_state", "this sign-in link expired or wasn't made here; start again");
      let raw: unknown;
      try {
        const tokens = await client.authorizationCodeGrant(await config(r.s, r.secret), back, {
          pkceCodeVerifier: attempt.data.verifier,
          expectedState: attempt.data.state,
          expectedNonce: attempt.data.nonce,
          idTokenExpected: true,
        });
        raw = tokens.claims();
      } catch {
        return no(400, "oidc_failed", "the sign-in didn't complete; start again");
      }
      const claims = Claims.safeParse(raw);
      // openid-client checked the issuer against the provider's metadata; the pair is checked against the settings, exactly.
      if (!claims.success || claims.data.iss !== r.s.issuer || claims.data.sub !== r.s.ownerSubject) return no(403, "forbidden", "this account can't sign in here");
      const mfa = secondFactor(claims.data.amr, claims.data.acr);
      if (r.s.requireMfa && !mfa) return no(403, "forbidden", "sign-in needs a second factor: this provider didn't record one for this session");
      const made = await o.signIn({ issuer: r.s.issuer, subject: claims.data.sub, clientId: r.s.clientId, mfa });
      if ("kind" in made) return no(403, "forbidden", "this account can't sign in here");
      return { cookie: made.cookie, next: attempt.data.next };
    },

    clear: () => `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
  };
}
export type Oidc = ReturnType<typeof createOidc>;

// `amr` values meaning "a password was one of the methods" (RFC 8176 `pwd`).
const PASSWORD_AMR = new Set(["pwd", "password"]);
// RFC 8176 methods that are a factor independent of a password (possession or inherence). `rba`, `kba`, `pin`, `geo`,
// `user`, `wia` and `mca` prove no second factor.
const FACTOR_AMR = new Set(["otp", "totp", "sms", "tel", "hwk", "swk", "sc", "pop", "fpt", "face", "iris", "retina", "vbm"]);
// `acr` values whose definition requires more than one factor, exactly: Okta's `urn:okta:loa:2fa:any` (not its
// `…:ifpossible`, which falls back to one factor), the OpenID PAPE multi-factor policy and the REFEDS MFA profile.
// Assurance profiles (InCommon Bronze/Silver, NIST levels) and issuer-defined numbers prove no second factor for this login.
const MFA_ACR = new Set(["urn:okta:loa:2fa:any", "http://schemas.openid.net/pape/policies/2007/06/multi-factor", "https://refeds.org/profile/mfa"]);
// Only a positive claim counts: `mfa`, a password plus an independent factor, or a multi-factor `acr`.
function secondFactor(amr: unknown, acr: unknown): boolean {
  const methods = (Array.isArray(amr) ? amr : typeof amr === "string" ? [amr] : []).filter((m): m is string => typeof m === "string").map((m) => m.toLowerCase());
  if (methods.includes("mfa")) return true;
  if (methods.some((m) => PASSWORD_AMR.has(m)) && methods.some((m) => FACTOR_AMR.has(m))) return true;
  const levels: unknown[] = Array.isArray(acr) ? acr : acr === undefined || acr === null ? [] : [acr];
  return levels.some((a) => typeof a === "string" && MFA_ACR.has(a));
}

// Basic unless the discovery document names POST and not Basic; an absent list is Basic, every major issuer's default.
function basic(methods: readonly string[] | undefined): boolean {
  const m = methods ?? [];
  return m.length === 0 || m.includes("client_secret_basic");
}
