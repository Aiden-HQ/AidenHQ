import { expect, test } from "bun:test";
import { coreToolOf } from "../src/loop/tools.ts";
import { LEGACY_TOOLS } from "../src/tool-rows/index.ts";

// core__tool_find points a legacy tool's name at its successors: each must be a real core tool, and the legacy name no longer one.
test("every legacy tool name maps to core tools that exist, and is none itself", () => {
  for (const [legacy, to] of Object.entries(LEGACY_TOOLS)) {
    expect([legacy, coreToolOf(legacy) === undefined]).toEqual([legacy, true]);
    expect(to.length).toBeGreaterThan(0);
    for (const t of to) expect([legacy, t, coreToolOf(t) !== undefined]).toEqual([legacy, t, true]);
  }
});
