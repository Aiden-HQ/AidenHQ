import { expect, it } from "bun:test";
import { aiTools } from "../src/ai-markers.js";

it("aiTools: AI co-author trailers and 'Generated with' / 'via' lines are found, people and prose are not", () => {
  expect(aiTools("fix x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nCo-authored-by: Copilot <175728472+Copilot@users.noreply.github.com>")).toEqual(["claude", "copilot"]);
  expect(aiTools("## Summary\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)")).toEqual(["claude"]);
  expect(aiTools("Refactor via Cursor\nCo-authored-by: devin-ai-integration[bot] <158243242+devin-ai-integration[bot]@users.noreply.github.com>")).toEqual(["cursor", "devin"]);
  expect(aiTools("Co-authored-by: Ann Lee <ann@example.com>\nroute requests via the gateway; devin is a person; move the selection via the cursor keys")).toEqual([]);
  expect(aiTools("Co-authored-by: Claude Martin <claude@example.com>\nGenerated with Devin")).toEqual(["devin"]);
  expect(aiTools(null)).toEqual([]);
});
