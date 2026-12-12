import { afterAll, mock } from "bun:test";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every temporary folder a test run makes lands in one folder of its own, removed after its last file's own hooks (Bun's test
// runner fires no `exit` event). Tests make thousands (a world's run dir and vault, module copies), and left in the system's
// temporary folder they made every Bun start below it slow: Bun lists each folder above its script and working directory, and a
// module worker's are there (600k leftovers cost each worker 1-3 s before its first line).
// A short name: a module worker's socket path sits below it, and a Unix socket path has about 104 bytes.
const scratch = mkdtempSync(join(tmpdir(), "t"));
process.env["TMPDIR"] = scratch;
// No test ever sends product telemetry: a telemetry test passes its own environment and fetch.
process.env["AIDENHQ_TELEMETRY"] = "off";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// Better Auth hashes every password with scrypt (N=16384, r=16: 60-90 ms a check, and a sign-up/enrol/sign-in flow makes five or six),
// which a test that only needs "the right password passes, a wrong one fails" does not need. Tests run the same code path with a cheap
// salted digest; production never loads this file. A test of the cap on checks in flight holds the checks with
// `burstHeld` (test/password-gate.ts) instead of leaning on a hash being slow; a test of the stored credential's own format
// (the legacy rehash) sets `realPasswords()` and gets Better Auth's scrypt hash and verify.
type Globals = { __passwordGate?: Promise<void> | undefined; __realPasswords?: boolean };
const g = globalThis as Globals;
const digest = (password: string, salt: string) => createHash("sha256").update(salt).update(password.normalize("NFKC")).digest("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
// The dependency's own functions, taken before the mock replaces them.
const real = await import("@better-auth/utils/password");
const [realHash, realVerify] = [real.hashPassword, real.verifyPassword];
mock.module("@better-auth/utils/password", () => ({
  hashPassword: async (password: string) => {
    await g.__passwordGate;
    if (g.__realPasswords) return realHash(password);
    const salt = randomBytes(16).toString("hex");
    return `${salt}:${digest(password, salt)}`;
  },
  verifyPassword: async (hash: string, password: string) => {
    await g.__passwordGate;
    if (g.__realPasswords) return realVerify(hash, password);
    const [salt, key] = hash.split(":");
    if (!salt || !key) throw new Error("Invalid password hash");
    return same(key, digest(password, salt));
  },
}));
