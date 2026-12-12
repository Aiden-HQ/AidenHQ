import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { z } from "zod";

// An agent's identity at an app (ported from apps-mcp identity.ts agentSigner): X-AidenHQ-Identity, a five-minute Ed25519
// JWT signed with the apps platform's own key (the vault's identity/apps.pem, iss aidenhq-apps, which apps accept only for
// `agent:<key>` subjects). The key and its kid are the ones the gate's identity keys publish to every app (modhost gate.ts).

export const IDENTITY_HEADER = "x-aidenhq-identity";
const APPS_KEY = "identity/apps.pem";
const TTL_S = 300;
/** What a token lets its bearer do at the app: a role, the methods it may use and, for one API call, the path it names. */
type Scope = { role: "admin" | "member"; methods: string[]; path?: string };
/** app_view and an app session: a member that only reads. */
export const READ_ONLY_MEMBER: Scope = { role: "member", methods: ["GET", "HEAD"] };

type Vault = { get(name: string): string | undefined; put(name: string, value: string): void };
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** A public key's id as the gate's identity keys and the app tokens publish it: the first 16 characters of its sha256, from `x` (the JWK's base64url key). */
export const keyId = (x: string): string => createHash("sha256").update(Buffer.from(x, "base64url")).digest("base64url").slice(0, 16);

/** The one signer of agent identity tokens, over the vault's key, made on first use as the gate's identity keys make it. */
export function agentSigner(vault: Vault, now: () => number = Date.now) {
  return (app: string, agent: string, scope: Scope): string => {
    if (!vault.get(APPS_KEY)) void vault.put(APPS_KEY, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
    const key = createPrivateKey(vault.get(APPS_KEY) ?? "");
    const x = z.object({ x: z.string() }).parse(createPublicKey(key).export({ format: "jwk" })).x;
    const kid = keyId(x);
    const iat = Math.floor(now() / 1000);
    const claims = { iss: "aidenhq-apps", aud: app, sub: `agent:${agent}`, kind: "agent", email: "", name: agent, role: scope.role, methods: scope.methods, ...(scope.path ? { path: scope.path } : {}), idp: "aidenhq-apps", iat, exp: iat + TTL_S };
    const body = `${b64({ alg: "EdDSA", kid, typ: "JWT" })}.${b64(claims)}`;
    return `${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`;
  };
}
