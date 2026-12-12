import { expect, test } from "bun:test";
import { labelIs } from "../src/official.ts";

test("the fixed decision-flow labels match exactly; a repo's own label matches case-insensitively", () => {
  expect(labelIs("agent-build", "agent-build")).toBe(true);
  expect(labelIs("Agent-Build", "agent-build")).toBe(false);
  expect(labelIs("Needs-Decision", "needs-decision")).toBe(false);
  expect(labelIs("Agent-Fix", "agent-fix")).toBe(true);
  expect(labelIs("bug", "agent-fix")).toBe(false);
});
