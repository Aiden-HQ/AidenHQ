import { expect, test } from "bun:test";
import type { SessionSpec } from "../../launcher/protocol.ts";
import { claudeArgv } from "../../image/runner/harness-claude.ts";

test("the claude harness takes its prompt and steering as stream-json lines, echoed when consumed", () => {
  const argv = claudeArgv({ model: "m", effort: "high" } as SessionSpec, "/s/mcp.json", "sess-1");
  expect(argv.slice(0, 2)).toEqual(["claude", "-p"]);
  expect(argv.join(" ")).toContain("--input-format stream-json --output-format stream-json --replay-user-messages");
  expect(argv.join(" ")).toContain("--resume sess-1");
});
