import { expect, test } from "bun:test";
import { coreTools } from "../../../src/loop/index.ts";

test("a note on how a tool or person behaves cites the run or tool result that showed it", () => {
  expect(coreTools().find((t) => t.view.name === "core__memory_note")?.view.description).toContain("the run or tool result that showed it");
});

test("memory has no rewrite tool: a fact is corrected with memory_note's `replaces`", () => {
  const names = coreTools().map((t) => t.view.name);
  expect(names).not.toContain("core__memory_rewrite");
  expect(coreTools().find((t) => t.view.name === "core__memory_note")?.view.description).toContain("`replaces`");
});
