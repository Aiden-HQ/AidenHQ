// A person's stable, opaque id, the same under every sign-in method, from the email that method verified: the `sub` every
// app's identity token carries and the user row the self-hosted Primer keeps for them. No imports beyond node:crypto, so the
// apps gate and the Primer image (their own build contexts) run byte-identical copies (scripts/sync-shared.ts).
import { createHash } from "node:crypto";

const id = (salt: string, email: string) => `u_${createHash("sha256").update(`${salt}:${email.trim().toLowerCase()}`).digest("base64url").slice(0, 22)}`;
/** A person's id. Changing it orphans every app's and Primer's record of them. */
export const subOf = (email: string) => id("aidenhq-user", email);
/** The test user's own id: never a person's `subOf`, whatever email the owner gives it. */
export const testSubOf = (email: string) => id("aidenhq-test-user", email);
