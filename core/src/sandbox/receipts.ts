import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

// A check run's signed receipt, ported byte for byte from legacy `kernel/src/checkjobs.ts` (`signReceipt`, `verifyReceipt`):
// the same fields, the same HMAC-SHA256 over the same list, the same vault key (`receipt_secret`), so a receipt legacy
// signed verifies here and the reverse. Only the reconciler's exit transaction signs: the repo, head, run and recipe hash
// the check was asked with (its caller's contract is in check.ts), and the verdict and result from the launcher's record of
// the run, judged by the kernel (a box's own words can fail a run, never pass one that exited badly).
//
// A receipt proves what a local `runCheck` ran. It is not how a GitHub repo's required checks are judged: those are GitHub's
// statuses and check runs on the head, read from GitHub by the code host's merge rules. A merge needs a receipt only for a
// check the kernel itself runs (a local repo's change check, a recipe a module asks for), never one per named GitHub check.

export const Receipt = z.object({
  v: z.literal(1),
  check: z.string(),
  repo: z.string(),
  head: z.string(),
  run: z.string(),
  judge: z.string().nullable(),
  policy: z.string().nullable(),
  hash: z.string(),
  verdict: z.enum(["pass", "fail"]),
  ran: z.boolean(),
  summary: z.string(),
  at: z.string(),
  result: z.string().optional(),
  sig: z.string(),
});
export type Receipt = z.infer<typeof Receipt>;

// What a receipt must be bound to for its caller. `none`: the caller's policy accepts a check that had nothing to run;
// without it, a receipt of a check that did not run is refused. `result`: the sha256 of the result the caller holds.
// `hash`: the recipe the caller runs today, so a receipt from an earlier version of the recipe is refused.
export type Binding = { repo: string; head: string; run: string; hash: string; judge?: string; policy?: string; none?: boolean; result?: string };

const FIELDS = ["v", "check", "repo", "head", "run", "judge", "policy", "hash", "verdict", "ran", "summary", "at"] as const;
// `result` is signed after the fixed fields only when present, as legacy does, so receipts without one keep their signatures.
const mac = (secret: string, r: Omit<Receipt, "sig">) =>
  createHmac("sha256", secret)
    .update(JSON.stringify([...FIELDS.map((k) => r[k]), ...(r.result === undefined ? [] : [r.result])]))
    .digest("hex");

const safeEqual = (given: string, want: string) => {
  const a = Buffer.from(given), b = Buffer.from(want);
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
};

// The sha256 a receipt carries for a result: of the exact text the kernel stored for it.
export const resultHash = (text: string) => createHash("sha256").update(text).digest("hex");

export function signReceipt(secret: string, r: Omit<Receipt, "sig" | "v">): Receipt {
  if (!secret) throw new Error("the kernel has no receipt_secret");
  const body = { v: 1 as const, ...r };
  return { ...body, sig: mac(secret, body) };
}

// Whether `raw` is a genuine passing receipt for exactly `want`, else why not (legacy's reasons, word for word).
export function verifyReceipt(secret: string, raw: unknown, want: Binding): { ok: true } | { ok: false; why: string } {
  if (!secret) return { ok: false, why: "the kernel has no receipt_secret" };
  const p = Receipt.safeParse(raw);
  if (!p.success) return { ok: false, why: "not a receipt" };
  const x = p.data;
  if (!safeEqual(x.sig, mac(secret, x))) return { ok: false, why: "its signature isn't the kernel's" };
  if (x.repo.toLowerCase() !== want.repo.toLowerCase()) return { ok: false, why: `it is for ${x.repo}` };
  if (x.head !== want.head) return { ok: false, why: `it is for head ${x.head.slice(0, 12)}` };
  if (x.run !== want.run) return { ok: false, why: `it is a ${x.run} check's` };
  if (x.hash !== want.hash) return { ok: false, why: "it was checked by another version of the recipe" };
  if (x.judge !== (want.judge ?? null) || x.policy !== (want.policy ?? null)) return { ok: false, why: `it was judged by ${String(x.judge).slice(0, 12)} with policy ${x.policy}` };
  if (x.verdict !== "pass") return { ok: false, why: "it didn't pass" };
  // Missing evidence never counts as passing: a check that didn't run passes only where the caller's policy says none is needed.
  if (x.ran !== true && want.none !== true) return { ok: false, why: "no check ran" };
  if (want.result !== undefined && x.result !== want.result) return { ok: false, why: "its result isn't this one" };
  return { ok: true };
}
