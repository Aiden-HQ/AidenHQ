import { expect, test } from "bun:test";
import type { CheckResult } from "../../launcher/protocol.ts";
import { checkVerdict, resultHash, signReceipt, verifyReceipt } from "../../src/sandbox/index.ts";

// Receipts are legacy's, byte for byte: these two were signed by legacy's own `mac` line (kernel/src/checkjobs.ts), run
// verbatim in a scratch script, not by the port under test.
const LEGACY_SECRET = "legacy-receipt-secret-0123456789abcdef"; // gitleaks:allow (a test key, signed fixtures below)
const LEGACY_FAST = {
  v: 1, check: "c-0123456789abcdef", repo: "Aiden-HQ/AidenHQ", head: "1".repeat(40), run: "fast", judge: null, policy: null, hash: "abc123",
  verdict: "pass", ran: true, summary: "fast passed", at: "2026-12-01T10:00:00.000Z", sig: "3b1e93159de5e4fb89b0ff52caac2b36453e361c30e1dc169c6c1ef4aa3fe45a",
};
const LEGACY_EVAL = {
  ...LEGACY_FAST, run: "eval", judge: "2".repeat(40), policy: "deadbeef", summary: "eval scored 40/40", result: "3".repeat(64),
  sig: "c7fe4a228dd2387cd887f89c43e0be72321d6986a91109e607dd362636747380",
};

test("a legacy receipt verifies under the same key, and the port signs the same bytes", () => {
  expect(verifyReceipt(LEGACY_SECRET, LEGACY_FAST, { repo: "aiden-hq/aidenhq", head: "1".repeat(40), run: "fast", hash: "abc123" })).toEqual({ ok: true });
  expect(verifyReceipt(LEGACY_SECRET, LEGACY_EVAL, { repo: "Aiden-HQ/AidenHQ", head: "1".repeat(40), run: "eval", hash: "abc123", judge: "2".repeat(40), policy: "deadbeef", result: "3".repeat(64) })).toEqual({ ok: true });
  const { sig, v, ...body } = LEGACY_EVAL;
  expect(v).toBe(1);
  expect(signReceipt(LEGACY_SECRET, { ...body, verdict: "pass" }).sig).toBe(sig);
});

test("a receipt binds the exact check", () => {
  const secret = "s".repeat(40);
  const head = "a".repeat(40);
  const want = { repo: "local/demo", head, run: "tests", hash: "h", result: resultHash('{"ok":true}') };
  const r = signReceipt(secret, { check: "chk_1", repo: "local/demo", head, run: "tests", judge: null, policy: null, hash: "h", verdict: "pass", ran: true, summary: "tests passed", at: "2026-12-07T00:00:00.000Z", result: want.result });
  expect(verifyReceipt(secret, r, want)).toEqual({ ok: true });
  expect(verifyReceipt(secret, r, { ...want, repo: "local/other" })).toEqual({ ok: false, why: "it is for local/demo" });
  expect(verifyReceipt(secret, r, { ...want, head: "b".repeat(40) })).toEqual({ ok: false, why: "it is for head aaaaaaaaaaaa" });
  expect(verifyReceipt(secret, r, { ...want, run: "fast" })).toEqual({ ok: false, why: "it is a tests check's" });
  expect(verifyReceipt(secret, r, { ...want, hash: "h2" })).toEqual({ ok: false, why: "it was checked by another version of the recipe" });
  expect(verifyReceipt(secret, r, { ...want, judge: "j" })).toEqual({ ok: false, why: "it was judged by null with policy null" });
  expect(verifyReceipt(secret, r, { ...want, result: resultHash("{}") })).toEqual({ ok: false, why: "its result isn't this one" });
  const flipped = r.sig.slice(0, -1) + (r.sig.endsWith("0") ? "1" : "0");
  expect(verifyReceipt(secret, { ...r, sig: flipped }, want)).toEqual({ ok: false, why: "its signature isn't the kernel's" });
  expect(verifyReceipt(secret, { ...r, verdict: "fail" }, want)).toEqual({ ok: false, why: "its signature isn't the kernel's" });
  expect(verifyReceipt("t".repeat(40), r, want)).toEqual({ ok: false, why: "its signature isn't the kernel's" });
  expect(verifyReceipt(secret, { ...r, repo: 7 }, want)).toEqual({ ok: false, why: "not a receipt" });
  expect(verifyReceipt("", r, want)).toEqual({ ok: false, why: "the kernel has no receipt_secret" });
  const idle = signReceipt(secret, { check: "chk_2", repo: "local/demo", head, run: "tests", judge: null, policy: null, hash: "h", verdict: "pass", ran: false, summary: "nothing to run", at: "x" });
  expect(verifyReceipt(secret, idle, { repo: "local/demo", head, run: "tests", hash: "h" })).toEqual({ ok: false, why: "no check ran" });
  expect(verifyReceipt(secret, idle, { repo: "local/demo", head, run: "tests", hash: "h", none: true })).toEqual({ ok: true });
  const failed = signReceipt(secret, { check: "chk_3", repo: "local/demo", head, run: "tests", judge: null, policy: null, hash: "h", verdict: "fail", ran: true, summary: "tests failed", at: "x" });
  expect(verifyReceipt(secret, failed, { repo: "local/demo", head, run: "tests", hash: "h" })).toEqual({ ok: false, why: "it didn't pass" });
});

test("the verdict comes from the out folder and the exit, never stdout", () => {
  const r = (o: Partial<CheckResult>): CheckResult => ({ exitCode: 0, timedOut: false, verdict: null, result: null, log: "PASS", ...o });
  expect(checkVerdict(r({}), "tests", 60_000)).toEqual({ verdict: "pass", ran: true, summary: "tests passed" });
  const v = (o: object) => JSON.stringify(o);
  expect(checkVerdict(r({ verdict: v({ verdict: "fail", summary: "2 failed" }) }), "tests", 60_000)).toEqual({ verdict: "fail", ran: true, summary: "2 failed" });
  expect(checkVerdict(r({ verdict: v({ verdict: "pass", ran: false, summary: "no tests declared" }) }), "tests", 60_000)).toMatchObject({ verdict: "pass", ran: false });
  // A non-zero exit or a timeout fails whatever verdict.json says.
  expect(checkVerdict(r({ exitCode: 1, verdict: v({ verdict: "pass" }) }), "tests", 60_000)).toMatchObject({ verdict: "fail", ran: true });
  expect(checkVerdict(r({ exitCode: null, timedOut: true, verdict: v({ verdict: "pass" }) }), "tests", 120_000)).toEqual({ verdict: "fail", ran: true, summary: "tests ran past its 2 min limit" });
  // A verdict.json that is there but is not a verdict fails: bad JSON, `null`, a link or an oversized file (read as "").
  for (const bad of ['"pass"', "null", "{not json", ""]) expect(checkVerdict(r({ verdict: bad }), "tests", 60_000)).toMatchObject({ verdict: "fail" });
  // So does a result.json that is there but is not readable text.
  expect(checkVerdict(r({ result: "" }), "tests", 60_000)).toMatchObject({ verdict: "fail" });
  // Or one cut off mid-write; a BOM (kept, so the hash matches the bytes written) is still JSON.
  expect(checkVerdict(r({ result: '{"ok":' }), "tests", 60_000)).toEqual({ verdict: "fail", ran: true, summary: "tests wrote a result.json that is not JSON" });
  expect(checkVerdict(r({ result: '\uFEFF{"ok":true}', verdict: "\uFEFF" + v({ verdict: "pass" }) }), "tests", 60_000)).toEqual({ verdict: "pass", ran: true, summary: "tests passed" });
});
