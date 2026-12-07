import { expect, test } from "bun:test";
import type { SessionSpec } from "../../launcher/protocol.ts";
import { claudeArgv, claudeEnv } from "../../image/runner/harness-claude.ts";

test("the claude harness takes its prompt and steering as stream-json lines, echoed when consumed", () => {
  const argv = claudeArgv({ model: "m", effort: "high" } as SessionSpec, "/s/mcp.json", "sess-1");
  expect(argv.slice(0, 2)).toEqual(["claude", "-p"]);
  expect(argv.join(" ")).toContain("--input-format stream-json --output-format stream-json --replay-user-messages");
  expect(argv.join(" ")).toContain("--resume sess-1");
});

test("the claude harness runs in bypass mode as root too, and reaches only the kernel's gateway with the box token", () => {
  const env = claudeEnv({ PATH: "/bin" }, { kernelUrl: "http://k:8200" } as SessionSpec, "/s", "tok");
  expect(env).toMatchObject({ IS_SANDBOX: "1", ANTHROPIC_BASE_URL: "http://k:8200/api", ANTHROPIC_AUTH_TOKEN: "tok", CLAUDE_CONFIG_DIR: "/s", PATH: "/bin" });
});
