// `login: oidc`: one identity provider signs the owner in (authorization code with PKCE S256, state and nonce kept in a
// short-lived `__Host-` cookie, openid-client does every protocol check). Only the ID token of `issuer` whose `sub` is
// `ownerSubject` opens a session; anything else, and an offboarded instance, is refused before any cookie is made.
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
  redirectUri: string;
  /** The vault secret oidc_client_secret, read when the provider is first asked. */
  secret: () => string;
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
  const config = () => (found ??= client.discovery(new URL(o.issuer), o.clientId, o.secret(), undefined, o.execute ? { execute: o.execute } : undefined).catch((e: unknown) => { found = undefined; throw e; }));
  const pack = (v: Record<string, string>) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const unpack = (c: string): Record<string, string> | undefined => { try { const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8")); return v && typeof v === "object" ? v : undefined; } catch { return undefined; } };
  const holds = (name: string, cookie: string | undefined) => { const hit = String(cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${name}=`)); return hit?.slice(name.length + 1); };
  return {
    redirectUri: o.redirectUri,
    /** The provider's authorize address, and the cookie that holds this attempt's state, nonce and verifier. `next` returns after sign-in. */
    async start(next: string): Promise<{ url: string; cookie: string }> {
      if (o.offboarded?.()) throw new OidcRefusal(403, "this instance was offboarded");
      const verifier = client.randomPKCECodeVerifier(), state = client.randomState(), nonce = client.randomNonce();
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
      let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
      try {
        tokens = await client.authorizationCodeGrant(await config(), callback, { pkceCodeVerifier: attempt.verifier, expectedState: attempt.state, expectedNonce: attempt.nonce, idTokenExpected: true });
      } catch {
        throw new OidcRefusal(400, "the sign-in didn't complete; start again");
      }
      const claims = tokens.claims();
      // openid-client checked the issuer against the provider's metadata; the pair is checked against the settings, exactly.
      if (claims?.iss !== o.issuer || claims.sub !== o.ownerSubject) throw new OidcRefusal(403, "this account can't sign in here");
      const { cookies } = await o.signIn({ issuer: o.issuer, subject: claims.sub }, req).catch(() => { throw new OidcRefusal(403, "this account can't sign in here"); });
      return { cookies, next: attempt.next ?? "" };
    },

    /** Expires the attempt's cookie. */
    clear: () => `${OIDC_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
  };
}
