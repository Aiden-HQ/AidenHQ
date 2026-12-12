import { mock } from "bun:test";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// Better Auth hashes every password with scrypt (N=16384, r=16: 60-90 ms a check, and a sign-up/enrol/sign-in flow makes five or six),
// which a test that only needs "the right password passes, a wrong one fails" does not need. Tests run the same code path with a cheap
// salted digest; production never loads this file. A test of the cap on checks in flight holds the checks with
// `burstHeld` (test/password-gate.ts) instead of leaning on a hash being slow; a test of the stored credential's own format
// (the legacy rehash) sets `realPasswords()` and gets Better Auth's scrypt hash and verify.
type Globals = { __passwordGate?: Promise<void> | undefined; __realPasswords?: boolean };
const g = globalThis as Globals;
const digest = (password: string, salt: string) => createHash("sha256").update(salt).update(password.normalize("NFKC")).digest("hex");
const scryptKey = (password: string, salt: string) =>
  new Promise<string>((ok, fail) => scrypt(password.normalize("NFKC"), salt, 64, { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 }, (e, k) => (e ? fail(e) : ok(k.toString("hex")))));
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
mock.module("@better-auth/utils/password", () => ({
  hashPassword: async (password: string) => {
    await g.__passwordGate;
    const salt = randomBytes(16).toString("hex");
    return `${salt}:${g.__realPasswords ? await scryptKey(password, salt) : digest(password, salt)}`;
  },
  verifyPassword: async (hash: string, password: string) => {
    await g.__passwordGate;
    const [salt, key] = hash.split(":");
    if (!salt || !key) throw new Error("Invalid password hash");
    return same(key, g.__realPasswords ? await scryptKey(password, salt) : digest(password, salt));
  },
}));
