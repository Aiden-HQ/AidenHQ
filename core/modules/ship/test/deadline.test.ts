import { expect, test } from "bun:test";
import { batchYield, CALL_COST_MS, effectsCost, PASS_RESERVE_MS, within } from "../src/deadline.ts";

// The work pass's one deadline: a batch starts no event past its own budget or the call's reserve, and a read the pass cannot
// finish is cut rather than awaited to the kernel's deadline.

test("a batch yields on its own budget and whenever the call's reserve is all that is left", () => {
  const deadline = 1_000_000;
  expect(batchYield(10_000, deadline, 0)).toBe(true);
  expect(batchYield(9_999, deadline, 0)).toBe(false);
  expect(batchYield(0, deadline, deadline - PASS_RESERVE_MS + 1)).toBe(true);
  expect(batchYield(0, deadline, deadline - PASS_RESERVE_MS)).toBe(false);
});

test("a branch deletion is filed at its slow vendor-write cost, as the sweep's admission counts it", () => {
  expect(CALL_COST_MS["branch_delete"]).toBe(5_000);
  expect(effectsCost([{ kind: "call", tool: "branch_delete" }, { kind: "call", tool: "pr_note" }])).toBe(6_000);
});

test("a read past the pass cutoff is cut, never awaited to its own end", async () => {
  const late = new Promise<string>((resolve) => setTimeout(() => resolve("late"), 200));
  expect(await within(performance.now() + 20, late)).toBeUndefined();
});
