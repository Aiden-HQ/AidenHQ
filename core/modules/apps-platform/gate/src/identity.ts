// Who a visitor is, and what the app is told (docs/design/app-identity.md, unchanged for apps): the front door's token is
// verified here (Cloudflare Access RS256, or a front door's ES256 header JWT), and the app gets one short-lived EdDSA token per
// request in X-AidenHQ-Identity, byte-compatible with the legacy gate's, so every deployed app's verifier keeps working.
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { createLocalJWKSet, errors, jwtVerify, SignJWT, type JWTVerifyGetKey } from "jose";
import { z } from "zod";

export const IDENTITY_HEADER = "x-aidenhq-identity";
const TTL_S = 300;
const LEEWAY_S = 60;

/** A person's stable, opaque id: the same under every sign-in method, from the email that method verified. */
export const subOf = (email: string) => `u_${createHash("sha256").update(`aidenhq-user:${email.trim().toLowerCase()}`).digest("base64url").slice(0, 22)}`;
/** The test user's own id (legacy testSubOf): never a person's `subOf`, whatever email the owner gives it. */
export const testSubOf = (email: string) => `u_${createHash("sha256").update(`aidenhq-test-user:${email.trim().toLowerCase()}`).digest("base64url").slice(0, 22)}`;

export type Signer = { key: KeyObject; kid: string };
/** The gate's Ed25519 signing key (PKCS#8 PEM) and its kid: the first 16 characters of base64url(sha256(raw public key)). */
export function signer(pem: string): Signer {
  const key = createPrivateKey(pem);
  const x = z.object({ x: z.string() }).parse(createPublicKey(key).export({ format: "jwk" })).x;
  return { key, kid: createHash("sha256").update(Buffer.from(x, "base64url")).digest("base64url").slice(0, 16) };
}

export type Person = { email: string; name: string; role: string; idp: string; sub?: string };
/** The token the app sees for one request: iss aidenhq-gate, aud the app, five minutes. */
export function mint(s: Signer, app: string, p: Person, now = Date.now()): Promise<string> {
  const iat = Math.floor(now / 1000);
  return new SignJWT({ kind: "person", email: p.email, name: p.name, role: p.role, idp: p.idp })
    .setProtectedHeader({ alg: "EdDSA", kid: s.kid, typ: "JWT" })
    .setIssuer("aidenhq-gate")
    .setAudience(app)
    .setSubject(p.sub ?? subOf(p.email))
    .setIssuedAt(iat)
    .setExpirationTime(iat + TTL_S)
    .sign(s.key);
}

/** What an agent may do at the app: its role, the methods it may use and, for one API call, the one path. */
export type Agent = { agent: string; role: string; methods: string[]; path?: string | undefined };
/**
 * An agent's token for one app (iss aidenhq-apps, sub agent:<key>, five minutes), signed with the apps platform's own key:
 * the gate is its only signer. The claims are the ones every deployed app's copied verifier checks (`methods`, `path`).
 */
export function mintAgent(s: Signer, app: string, a: Agent, now = Date.now()): Promise<string> {
  const iat = Math.floor(now / 1000);
  return new SignJWT({ kind: "agent", email: "", name: a.agent, role: a.role, methods: a.methods, ...(a.path ? { path: a.path } : {}), idp: "aidenhq-apps" })
    .setProtectedHeader({ alg: "EdDSA", kid: s.kid, typ: "JWT" })
    .setIssuer("aidenhq-apps")
    .setAudience(app)
    .setSubject(`agent:${a.agent}`)
    .setIssuedAt(iat)
    .setExpirationTime(iat + TTL_S)
    .sign(s.key);
}

/** Thrown when no signing keys can be trusted right now (the JWKS is unreachable): the request gets a 503, never a pass. */
export class KeysUnavailable extends Error {}

const JwksBody = z.object({ keys: z.array(z.looseObject({ kty: z.string() })) });
const KEYS_MAX_AGE_MS = 3_600_000;
// As legacy: a key set that can't be refreshed stays trusted for one more hour (twice the age), then no key is.
const KEYS_HARD_MAX_MS = 2 * KEYS_MAX_AGE_MS;
// A refetch (for age or an unknown kid) at most this often.
const KEYS_REFETCH_MS = 30_000;

/**
 * A front door's signing keys, cached: refetched hourly or on an unknown kid (at most every 30 s). While refetches fail the
 * last good set stays valid for up to two hours from its load (the key server being down never locks everyone out); past that
 * no key is trusted and the request gets a 503 (KeysUnavailable), since a rotated-out key may have been revoked.
 */
export function keySet(url: string, o: { fetch?: typeof fetch; now?: () => number } = {}): JWTVerifyGetKey {
  const f = o.fetch ?? fetch;
  // A monotonic clock: a wall clock stepped back must not stretch the two hours.
  const now = o.now ?? (() => performance.now());
  let local: JWTVerifyGetKey | undefined, at = 0, tried = -Infinity, inflight: Promise<void> | undefined;
  const load = async () => {
    tried = now();
    // A redirect is a failed refresh: the keys come from the https URL named, never from wherever it points.
    const r = await f(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!r.ok) throw new Error(`jwks ${r.status}`);
    local = createLocalJWKSet(JwksBody.parse(await r.json()));
    at = now();
  };
  const refresh = async () => {
    inflight ??= load().catch((e: unknown) => console.error(JSON.stringify({ msg: "jwks fetch failed", url, err: String(e) }))).finally(() => (inflight = undefined));
    await inflight;
  };
  const usable = () => (local && now() - at <= KEYS_HARD_MAX_MS ? local : undefined);
  return async (header, token) => {
    // A refresh already under way is joined (a cold gate's first requests all wait for the one load); a new one is rate limited.
    if (inflight || ((!local || now() - at > KEYS_MAX_AGE_MS) && now() - tried > KEYS_REFETCH_MS)) await refresh();
    const keys = usable();
    if (!keys) throw new KeysUnavailable(`no fresh signing keys from ${url}`);
    try {
      return await keys(header, token);
    } catch (e) {
      if (!(e instanceof errors.JWKSNoMatchingKey)) throw e;
      // An unknown kid may be a key rotated in since this set loaded: join a refresh under way, or start one (rate limited),
      // and try the newer set once; the set then decides.
      if (inflight) await inflight;
      else if (now() - tried > KEYS_REFETCH_MS) await refresh();
      const newer = usable();
      if (!newer) throw new KeysUnavailable(`no fresh signing keys from ${url}`);
      if (newer === keys) throw e;
      return newer(header, token);
    }
  };
}

const keySets = new Map<string, JWTVerifyGetKey>();
const keysOf = (url: string) => {
  let k = keySets.get(url);
  if (!k) keySets.set(url, (k = keySet(url)));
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
