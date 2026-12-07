import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { coreTools } from "../../../src/loop/index.ts";

// An agent's note about how a tool or person really behaves cites what showed it: the memory prompt every crew agent reads and
// the tool it saves through say so, and the note's source is checked in code (`src/memory`: a task or an https link).

test("a note on how a tool or person behaves cites the run or tool result that showed it", () => {
  const prompt = readFileSync(new URL("../prompts/learned.md", import.meta.url), "utf8");
  expect(prompt).toContain("A note about how a tool or person behaves cites what showed it: its source is the task whose run saw it happen, or a link to the tool result, and you save it once you have seen it.");
  const note = coreTools().find((t) => t.view.name === "core__memory_note");
  expect(note?.view.description).toContain("A note about how a tool or person behaves has as its source the run or tool result that showed it.");
});
