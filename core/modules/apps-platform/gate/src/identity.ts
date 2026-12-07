// Who a visitor is, and what the app is told (docs/design/app-identity.md, unchanged for apps): the front door's token is
// verified here (Cloudflare Access RS256, or a front door's ES256 header JWT), and the app gets one short-lived EdDSA token per
// request in X-AidenHQ-Identity, byte-compatible with the legacy gate's, so every deployed app's verifier keeps working.
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { createRemoteJWKSet, errors, jwtVerify, SignJWT, type JWTVerifyGetKey } from "jose";
import { z } from "zod";

export const IDENTITY_HEADER = "x-aidenhq-identity";
const TTL_S = 300;
const LEEWAY_S = 60;

/** A person's stable, opaque id: the same under every sign-in method, from the email that method verified. */
export const subOf = (email: string) => `u_${createHash("sha256").update(`aidenhq-user:${email.trim().toLowerCase()}`).digest("base64url").slice(0, 22)}`;

export type Signer = { key: KeyObject; kid: string };
/** The gate's Ed25519 signing key (PKCS#8 PEM) and its kid: the first 16 characters of base64url(sha256(raw public key)). */
export function signer(pem: string): Signer {
  const key = createPrivateKey(pem);
  const x = z.object({ x: z.string() }).parse(createPublicKey(key).export({ format: "jwk" })).x;
  return { key, kid: createHash("sha256").update(Buffer.from(x, "base64url")).digest("base64url").slice(0, 16) };
}

export type Person = { email: string; name: string; role: string; idp: string };
/** The token the app sees for one request: iss aidenhq-gate, aud the app, five minutes. */
export function mint(s: Signer, app: string, p: Person, now = Date.now()): Promise<string> {
  const iat = Math.floor(now / 1000);
  return new SignJWT({ kind: "person", email: p.email, name: p.name, role: p.role, idp: p.idp })
    .setProtectedHeader({ alg: "EdDSA", kid: s.kid, typ: "JWT" })
    .setIssuer("aidenhq-gate")
    .setAudience(app)
    .setSubject(subOf(p.email))
    .setIssuedAt(iat)
    .setExpirationTime(iat + TTL_S)
    .sign(s.key);
}

/** Thrown when no signing keys can be trusted right now (the JWKS is unreachable): the request gets a 503, never a pass. */
export class KeysUnavailable extends Error {}

const keySets = new Map<string, JWTVerifyGetKey>();
const keysOf = (url: string) => {
  let k = keySets.get(url);
  if (!k) keySets.set(url, (k = createRemoteJWKSet(new URL(url), { cacheMaxAge: 3_600_000, cooldownDuration: 30_000, timeoutDuration: 5000 })));
  return k;
};

const TOKEN_ERRORS = new Set(["ERR_JWT_CLAIM_VALIDATION_FAILED", "ERR_JWT_EXPIRED", "ERR_JWT_INVALID", "ERR_JWS_INVALID", "ERR_JWS_SIGNATURE_VERIFICATION_FAILED", "ERR_JOSE_ALG_NOT_ALLOWED", "ERR_JWKS_NO_MATCHING_KEY", "ERR_JWKS_MULTIPLE_MATCHING_KEYS", "ERR_JOSE_NOT_SUPPORTED"]);

export type FrontDoor = { issuer: string; jwksUrl: string; alg: "RS256" | "ES256"; authMethod?: string };
/** The verified email in a front door's token for `aud`, or throws (KeysUnavailable when its keys can't be fetched). */
export async function verifyFront(token: string, aud: string, f: FrontDoor, keys: JWTVerifyGetKey = keysOf(f.jwksUrl)): Promise<string> {
  let payload;
  try {
    // A minute of leeway for the front door's clock, as legacy allowed: for nbf only; exp stays strict (checked below).
    ({ payload } = await jwtVerify(token, keys, { issuer: f.issuer, audience: aud, algorithms: [f.alg], requiredClaims: ["exp"], clockTolerance: LEEWAY_S }));
  } catch (e) {
    // A token that is wrong is refused; anything else (the keys unreachable, a JWKS answering an error) is no verdict at all.
    if (e instanceof errors.JOSEError && TOKEN_ERRORS.has(e.code)) throw e;
    throw new KeysUnavailable(String(e));
  }
  if (typeof payload.exp !== "number" || Date.now() / 1000 >= payload.exp) throw new Error("expired");
  if (f.authMethod && payload.auth_method !== f.authMethod) throw new Error(`auth_method ${String(payload.auth_method)} is not allowed`);
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email.includes("@")) throw new Error("no email in the token");
  return email;
}
