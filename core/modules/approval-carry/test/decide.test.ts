import { expect, test } from "bun:test";
import { bindingKey, fromBox, fromPre, groupVerdict, opinions, pre, verdict, type Baseline, type Cover, type Review } from "../src/decide.ts";

const review = (o: Partial<Review> & Pick<Review, "id" | "state">): Review => ({ reviewer: "maya", commit: "A", at: `2026-12-07T10:00:0${o.id}Z`, writer: true, ...o });
const base: Baseline = { reviewId: 1, reviewer: "maya", commit: "A", baseRef: "main" };
const covered = (id = 1): Cover => ({ reviewId: id, reviewer: "maya", commit: "A", covered: true, why: "clean" });

test("opinions: latest opinionated review per writer", () => {
  const a = opinions([review({ id: 1, state: "APPROVED" }), review({ id: 2, state: "COMMENTED" })], "enforce", [base]);
  expect(a.approvals).toEqual([base]);
  const b = opinions([review({ id: 1, state: "APPROVED" }), review({ id: 2, state: "CHANGES_REQUESTED" })], "enforce", [base]);
  expect(b.blocking.length).toBe(1);
  expect(b.approvals).toEqual([]);
  expect(opinions([review({ id: 1, state: "APPROVED", writer: false })], "enforce", [base]).approvals).toEqual([]);
});

test("opinions: enforce drops a DISMISSED approval; observe keeps the baseline", () => {
  const dismissed = [review({ id: 1, state: "DISMISSED" })];
  expect(opinions(dismissed, "enforce", [base]).approvals).toEqual([]);
  expect(opinions(dismissed, "observe", [base]).approvals[0]?.commit).toBe("A");
});

test("pre: a retarget is checked before head == A", () => {
  expect(pre(base, { head: "A", baseRef: "release" }, true)).toBe("retargeted");
});

test("pre: the head, a force-push, and everything else for the box", () => {
  expect(pre(base, { head: "A", baseRef: "main" }, true)).toBe("covered_head");
  expect(pre(base, { head: "H", baseRef: "main" }, false)).toBe("force_pushed");
  expect(pre(base, { head: "H", baseRef: "main" }, true)).toBe("needs_box");
});

test("fromBox: clean and a light rating cover; everything else does not", () => {
  const model = "m";
  expect(fromBox(base, { kind: "clean" }).covered).toBe(true);
  expect(fromBox(base, { kind: "rated", rating: "trivial", reason: "r", model }).covered).toBe(true);
  expect(fromBox(base, { kind: "rated", rating: "same_intent", reason: "r", model }).covered).toBe(true);
  expect(fromBox(base, { kind: "rated", rating: "different", reason: "r", change: "x", model }).covered).toBe(false);
  expect(fromBox(base, { kind: "protected", paths: ["CODEOWNERS"] }).covered).toBe(false);
  expect(fromBox(base, { kind: "error", why: "timeout" }).covered).toBe(false);
  expect(fromBox(base, { kind: "running" }).covered).toBe(false);
});

test("verdict: each reason, and uncovered lists what was decided against", () => {
  expect(verdict("enforce", [], [])).toMatchObject({ conclusion: "failure", reason: "missing_approval" });
  expect(verdict("enforce", [covered()], [review({ id: 2, state: "CHANGES_REQUESTED" })])).toMatchObject({ reason: "changes_requested" });
  expect(verdict("enforce", [covered(), fromBox(base, { kind: "running" })], [])).toMatchObject({ conclusion: null, reason: "pending" });
  expect(verdict("enforce", [fromBox(base, { kind: "error", why: "x" })], [])).toMatchObject({ conclusion: "failure", reason: "outage", uncovered: [] });
  expect(verdict("enforce", [covered()], [])).toMatchObject({ conclusion: "success", reason: "ok" });
  const different = fromBox({ ...base, reviewId: 7 }, { kind: "rated", rating: "different", reason: "r", change: "removed the auth check", model: "m" });
  const v = verdict("enforce", [covered(), different], []);
  expect(v).toMatchObject({ conclusion: "failure", reason: "substantive", uncovered: [7] });
  expect(v.title).toBe("a change since maya's approval needs a person: removed the auth check");
  expect(verdict("enforce", [fromPre(base, "retargeted")], []).reason).toBe("substantive");
});

test("verdict: observe is always neutral", () => {
  const v = verdict("observe", [fromPre(base, "force_pushed")], []);
  expect(v.conclusion).toBe("neutral");
  expect(v.title).toContain("needs a person");
  expect(verdict("observe", [], []).conclusion).toBe("neutral");
});

test("groupVerdict: a pass needs every member; observe is neutral", () => {
  expect(groupVerdict("enforce", [{ number: 1, head: "a", pass: true }, { number: 2, head: "b", pass: true }]).conclusion).toBe("success");
  expect(groupVerdict("enforce", [{ number: 1, head: "a", pass: true }, { number: 2, head: "b", pass: false }]).conclusion).toBe("failure");
  expect(groupVerdict("observe", [{ number: 1, head: "a", pass: false }]).conclusion).toBe("neutral");
});

test("bindingKey: order-free over reviews, bound to target, base, settings, head and review state", () => {
  const b = { repo: "o/r", number: 1, head: "H", baseRef: "main", baseMerged: "B", settingsRev: 1, reviews: [{ id: 1, state: "APPROVED" }, { id: 2, state: "COMMENTED" }] };
  expect(bindingKey({ ...b, reviews: [...b.reviews].reverse() })).toBe(bindingKey(b));
  for (const change of [{ baseRef: "release" }, { baseMerged: "B2" }, { settingsRev: 2 }, { head: "H2" }, { reviews: [{ id: 1, state: "DISMISSED" }, { id: 2, state: "COMMENTED" }] }]) expect(bindingKey({ ...b, ...change })).not.toBe(bindingKey(b));
});
