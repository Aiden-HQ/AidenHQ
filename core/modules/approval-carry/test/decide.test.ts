import { expect, test } from "bun:test";
import { bindingKey, fromBox, type BoxResult, fromPre, groupVerdict, opinions, pre, verdict, type Baseline, type Cover, type Review } from "../src/decide.ts";

const review = (o: Partial<Review> & Pick<Review, "id" | "state">): Review => ({ reviewer: "maya", commit: "A", at: `2026-12-07T10:00:0${o.id}Z`, writer: true, ...o });
const base: Baseline = { reviewId: 1, reviewer: "maya", commit: "A", baseRef: "main" };
const covered: Cover = { reviewId: 1, reviewer: "maya", commit: "A", covered: true, why: "clean" };
const rated = (rating: "trivial" | "same_intent" | "different") => ({ kind: "rated" as const, rating, reason: "r", change: "x", model: "m" });
const group = (...pass: boolean[]) => pass.map((p, i) => ({ number: i + 1, head: "h", pass: p }));

test("which reviews count, what the head and base allow, and what each judge answer covers", () => {
  const counted = (reviews: Review[], mode: "enforce" | "observe" = "enforce") => opinions(reviews, mode, [base]);
  const a = (id: number, state: Review["state"], writer = true) => review({ id, state, writer });
  // The latest opinionated review per writer; a comment changes nothing; a non-writer's approval does not count.
  expect(counted([a(1, "APPROVED"), a(2, "COMMENTED")]).approvals).toEqual([base]);
  expect(counted([a(1, "APPROVED"), a(2, "CHANGES_REQUESTED")])).toMatchObject({ approvals: [], blocking: [expect.anything()] });
  expect(counted([a(1, "APPROVED", false)]).approvals).toEqual([]);
  // Enforce drops a dismissed approval; observe keeps the baseline.
  expect(counted([a(1, "DISMISSED")]).approvals).toEqual([]);
  expect(counted([a(1, "DISMISSED")], "observe").approvals[0]?.commit).toBe("A");
  // A retarget is checked before head == A.
  const at = (head: string, baseRef: string, ancestor: boolean) => pre(base, { head, baseRef }, ancestor);
  expect([at("A", "release", true), at("A", "main", true), at("H", "main", false), at("H", "main", true)]).toEqual(["retargeted", "covered_head", "force_pushed", "needs_box"]);
  // Clean and a light rating cover; everything else does not.
  const covers = (r: BoxResult) => fromBox(base, r).covered;
  expect(([{ kind: "clean" }, rated("trivial"), rated("same_intent")] satisfies BoxResult[]).map(covers)).toEqual([true, true, true]);
  expect(([rated("different"), { kind: "protected", paths: ["CODEOWNERS"] }, { kind: "error", why: "timeout" }, { kind: "running" }] satisfies BoxResult[]).map(covers)).toEqual([false, false, false, false]);
});

test("verdicts: each reason, what was decided against, observe is neutral, and a group passes only with every member", () => {
  const different = fromBox({ ...base, reviewId: 7 }, { ...rated("different"), change: "removed the auth check" });
  const v = verdict("enforce", [covered, different], []);
  expect(v).toMatchObject({ conclusion: "failure", reason: "substantive", uncovered: [7] });
  expect(v.title).toBe("a change since maya's approval needs a person: removed the auth check");
  expect(verdict("enforce", [], [])).toMatchObject({ conclusion: "failure", reason: "missing_approval" });
  expect(verdict("enforce", [covered], [review({ id: 2, state: "CHANGES_REQUESTED" })])).toMatchObject({ reason: "changes_requested" });
  expect(verdict("enforce", [covered, fromBox(base, { kind: "running" })], [])).toMatchObject({ conclusion: null, reason: "pending" });
  expect(verdict("enforce", [fromBox(base, { kind: "error", why: "x" })], [])).toMatchObject({ conclusion: "failure", reason: "outage", uncovered: [] });
  expect(verdict("enforce", [covered], [])).toMatchObject({ conclusion: "success", reason: "ok" });
  expect(verdict("enforce", [fromPre(base, "retargeted")], []).reason).toBe("substantive");
  const observed = verdict("observe", [fromPre(base, "force_pushed")], []);
  expect(observed.conclusion).toBe("neutral");
  expect(observed.title).toContain("needs a person");
  expect(verdict("observe", [], []).conclusion).toBe("neutral");
  expect([groupVerdict("enforce", group(true, true)), groupVerdict("enforce", group(true, false)), groupVerdict("observe", group(false))].map((g) => g.conclusion)).toEqual(["success", "failure", "neutral"]);
});

test("bindingKey: order-free over reviews, bound to target, base, settings, head and review state", () => {
  const b = { repo: "o/r", number: 1, head: "H", baseRef: "main", baseMerged: "B", settingsRev: 1, reviews: [{ id: 1, state: "APPROVED" }, { id: 2, state: "COMMENTED" }] };
  expect(bindingKey({ ...b, reviews: [...b.reviews].reverse() })).toBe(bindingKey(b));
  for (const change of [{ baseRef: "release" }, { baseMerged: "B2" }, { settingsRev: 2 }, { head: "H2" }, { reviews: [{ id: 1, state: "DISMISSED" }, { id: 2, state: "COMMENTED" }] }]) expect(bindingKey({ ...b, ...change })).not.toBe(bindingKey(b));
});
