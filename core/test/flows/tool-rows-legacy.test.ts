import { expect, test } from "bun:test";
import { coreTools } from "../../src/loop/index.ts";
import { LEGACY_TOOLS } from "../../src/tool-rows/index.ts";

// core__tool_find points a legacy tool's name at its successors: each must be a real core tool, and the legacy name no longer one.
const isLocalCore = (tool: string) => coreTools().some((t) => t.view.tool === tool);

test("every legacy tool name maps to core tools that exist, and is none itself", () => {
  for (const [legacy, to] of Object.entries(LEGACY_TOOLS)) {
    expect([legacy, !isLocalCore(legacy)]).toEqual([legacy, true]);
    expect(to.length).toBeGreaterThan(0);
    for (const t of to) expect([legacy, t, isLocalCore(t)]).toEqual([legacy, t, true]);
  }
});
