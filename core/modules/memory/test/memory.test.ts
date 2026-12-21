import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { coreTools } from "../../../src/loop/index.ts";

// An agent's note about how a tool or person really behaves cites what showed it: the memory prompt every agent holding a memory
// tool reads and the tool it saves through say so, and the note's source is checked in code (`src/memory`: a task or an https link).

test("a note on how a tool or person behaves cites the run or tool result that showed it", () => {
  const prompt = readFileSync(new URL("../prompts/learned.md", import.meta.url), "utf8");
  expect(prompt).toContain("cites what showed it");
  const note = coreTools().find((t) => t.view.name === "core__memory_note");
  expect(note?.view.description).toContain("the run or tool result that showed it");
});

test("memory has no rewrite tool: a fact is corrected with memory_note's `replaces`", () => {
  const names = coreTools().map((t) => t.view.name);
  expect(names).not.toContain("core__memory_rewrite");
  expect(coreTools().find((t) => t.view.name === "core__memory_note")?.view.description).toContain("`replaces`");
});
