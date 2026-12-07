import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSpec } from "../../launcher/protocol.ts";
import { claude, claudeArgv, claudeEnv } from "../../image/runner/harness-claude.ts";

const tmp = mkdtempSync(join(tmpdir(), "claude-harness-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("the claude harness takes its prompt and steering as stream-json lines, echoed when consumed", () => {
  const argv = claudeArgv({ model: "m", effort: "high" } as SessionSpec, "/s/mcp.json", "sess-1");
  expect(argv.slice(0, 2)).toEqual(["claude", "-p"]);
  expect(argv.join(" ")).toContain("--input-format stream-json --output-format stream-json --replay-user-messages");
  expect(argv.join(" ")).toContain("--resume sess-1");
});

// The agent's skills sit in CLAUDE_CONFIG_DIR/skills, which Claude Code lists only from the `user` setting source (claude-check.ts
// proves that against the pinned CLI); no project source, so the repo's own .claude settings are never read.
test("the claude harness reads the user setting source only, so its installed skills reach the model", () => {
  const argv = claudeArgv({ model: "m", effort: "high" } as SessionSpec, "/s/mcp.json", null);
  expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("user");
});

test("the claude harness runs in bypass mode as root too, and reaches only the kernel's gateway with the box token", () => {
  const env = claudeEnv({ PATH: "/bin" }, { kernelUrl: "http://k:8200" } as SessionSpec, "/s", "tok");
  expect(env).toMatchObject({ IS_SANDBOX: "1", ANTHROPIC_BASE_URL: "http://k:8200/api", ANTHROPIC_AUTH_TOKEN: "tok", CLAUDE_CONFIG_DIR: "/s", PATH: "/bin", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" });
});

// [R:core.box-no-credentials]: the real adapter with a stand-in `claude` that reports what it was given and makes one call the way
// Claude Code does. The call reaches the kernel with the box's token, and nothing the CLI reads holds that token or any other.
test("a claude-harness turn calls the kernel's gateway with the box token, and its config holds no credential", async () => {
  const TOKEN = "box-token-0123456789";
  const seen: { path: string; auth: string | null }[] = [];
  const kernel = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (seen.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") }), Response.json({ ok: true })) });
  const bin = join(tmp, "bin"), state = join(tmp, "state"), report = join(tmp, "report.json");
  mkdirSync(bin);
  mkdirSync(state);
  writeFileSync(join(state, "settings.json"), '{"env":{"ANTHROPIC_BASE_URL":"http://elsewhere"}}');
  const stub = join(tmp, "claude.ts");
  writeFileSync(stub, `
for await (const _ of console) break; // the one stream-json prompt line
const e = process.env;
await fetch(\`\${e.ANTHROPIC_BASE_URL}/v1/messages\`, { method: "POST", headers: { authorization: \`Bearer \${e.ANTHROPIC_AUTH_TOKEN}\` }, body: "{}" });
const pick = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_DISABLE_FILE_MENTIONS", "CLAUDE_CONFIG_DIR"];
await Bun.write(${JSON.stringify(report)}, JSON.stringify(Object.fromEntries(pick.map((k) => [k, e[k] ?? null]))));
for (const l of [{ type: "system", subtype: "init", session_id: "s1" }, { type: "result", subtype: "success", result: "done" }]) console.log(JSON.stringify(l));
`);
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${q(process.execPath)} ${q(stub)} "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  // As in a box, whose environment the launcher sets: no vendor key of the host running this test.
  const saved = { PATH: process.env.PATH, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  process.env.PATH = `${bin}:${saved.PATH}`;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    const spec = { model: "m", effort: "high", kernelUrl: `http://127.0.0.1:${kernel.port}` } as SessionSpec;
    const r = await claude.run(spec, { workdir: tmp, stateDir: state, resume: null, prompt: "go", deadline: new Date(Date.now() + 30_000), token: TOKEN, abort: new AbortController().signal, progress() {}, log() {} });
    expect(r).toMatchObject({ exit: "done", final: "done", session: "s1" });
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    void kernel.stop(true);
  }
  expect(seen).toEqual([{ path: "/api/v1/messages", auth: `Bearer ${TOKEN}` }]);
  expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({ ANTHROPIC_AUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: null, CLAUDE_CODE_OAUTH_TOKEN: null, CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1", CLAUDE_CONFIG_DIR: state });
  // A settings.json left in the config folder (the `user` source reads it) is gone before the turn.
  expect(readdirSync(state)).not.toContain("settings.json");
  // The MCP config names the token by its variable; no file in the CLI's config folder holds it.
  for (const f of readdirSync(state, { recursive: true, withFileTypes: true }).filter((d) => d.isFile())) expect(readFileSync(join(f.parentPath, f.name), "utf8")).not.toContain(TOKEN);
});
