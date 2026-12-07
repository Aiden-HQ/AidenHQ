import { expect, test } from "bun:test";
import { rates, verdict, type Scored } from "../../evals/review.ts";

const f = (outcome: Scored["outcome"], reported: boolean): Scored => ({ outcome, reported });

test("recall counts the fixed findings a review reports, false positives the reported ones nobody fixed", () => {
  const r = rates([f("fixed", true), f("fixed", true), f("fixed", false), f("dismissed", true), f("open", false)]);
  expect(r.fixed).toBe(3);
  expect(r.reported).toBe(3);
  expect(r.recall).toBeCloseTo(2 / 3);
  expect(r.falsePositive).toBeCloseTo(1 / 3);
  expect(rates([])).toEqual({ recall: 1, falsePositive: 0, fixed: 0, reported: 0 });
});

test("the review eval passes within 5 points of recall and no more false positives", () => {
  const today = { recall: 0.8, falsePositive: 0.4, fixed: 100, reported: 100 };
  expect(verdict(today, { ...today, recall: 0.76, falsePositive: 0.3 })).toEqual({ pass: true, reasons: [] });
  // Exactly five points down passes (0.4 - 0.05 is not 0.35 in floating point).
  expect(verdict({ ...today, recall: 0.4 }, { ...today, recall: 0.35, falsePositive: 0.4 }).pass).toBe(true);
  expect(verdict(today, { ...today, recall: 0.74 }).reasons).toEqual(["recall of fixed findings fell from 80.0% to 74.0% (at most 5 points allowed)"]);
  expect(verdict(today, { ...today, falsePositive: 0.41 }).reasons).toEqual(["false positives rose from 40.0% to 41.0%"]);
});
