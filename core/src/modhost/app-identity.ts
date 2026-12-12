import { createHash } from "node:crypto";

// An identity at an app is X-AidenHQ-Identity, a five-minute Ed25519 JWT the apps gate alone signs: people with its own key
// (iss aidenhq-gate), agents with the apps platform's (the vault's identity/apps.pem, iss aidenhq-apps). The kernel signs none:
// it names who a pass or a request is for, and publishes both public keys to every app (gate.ts identityKeys).

/** A public key's id as the gate's identity keys and the app tokens publish it: the first 16 characters of its sha256, from `x` (the JWK's base64url key). */
export const keyId = (x: string): string => createHash("sha256").update(Buffer.from(x, "base64url")).digest("base64url").slice(0, 16);
