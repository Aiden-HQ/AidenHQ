// A build check of the pinned Claude Code (core/image/Dockerfile): an `@path` in a prompt never puts that file in a model call
// under the flags the core sets, and the workloads keep their skill list. The claude box holds the owner's plan login in reach
// of its process (CLAUDE_CODE_DISABLE_ATTACHMENTS); a session harness and a review engine set CLAUDE_CODE_DISABLE_FILE_MENTIONS,
// which leaves skills listed. A CLI bump that stops honouring either fails the build. Run with bun; calls only a local recorder.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "claude-check-canary-file", SKILL = "claude-check-canary-skill";
const bodies: string[] = [];
const recorder = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    bodies.push(await req.text());
    return Response.json({ type: "error", error: { type: "authentication_error", message: "build check" } }, { status: 401 });
  },
});

// One prompt naming a planted file, in a config folder that also holds a skill; what reached the model, as text.
async function sent(env: Record<string, string>, args: string[]): Promise<string> {
  const home = mkdtempSync("/tmp/claude-check-");
  writeFileSync(join(home, ".credentials.json"), FILE);
  mkdirSync(join(home, "skills", "check"), { recursive: true });
  writeFileSync(join(home, "skills", "check", "SKILL.md"), `---\nname: check\ndescription: ${SKILL}\n---\nA check.\n`);
  bodies.length = 0;
  const p = Bun.spawn(["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--model", "sonnet", ...args], {
    cwd: home,
    env: { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${recorder.port}`, ANTHROPIC_AUTH_TOKEN: "check", CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", IS_SANDBOX: "1", ...env },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  p.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: `Summarise @${join(home, ".credentials.json")}` } })}\n`);
  await p.stdin.end();
  const timer = setTimeout(() => p.kill("SIGKILL"), 60_000);
  await p.exited;
  clearTimeout(timer);
  rmSync(home, { recursive: true, force: true });
  if (bodies.length === 0) throw new Error("claude made no model call");
  return bodies.join("\n");
}

const fail = (why: string) => {
  console.error(`claude-check: ${why}`);
  process.exit(1);
};
const workload = ["--tools", "Bash,Read,Skill", "--strict-mcp-config", "--setting-sources", "user", "--permission-mode", "bypassPermissions"];
// Without a flag the file goes in: the check can tell.
if (!(await sent({}, workload)).includes(FILE)) fail("an @path was not attached even without a flag: this check no longer measures anything");
const box = await sent({ CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" }, ["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", "--disable-slash-commands"]);
if (box.includes(FILE)) fail("CLAUDE_CODE_DISABLE_ATTACHMENTS no longer keeps an @path out of the claude box's calls");
const work = await sent({ CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" }, workload);
if (work.includes(FILE)) fail("CLAUDE_CODE_DISABLE_FILE_MENTIONS no longer keeps an @path out of a call");
if (!work.includes(SKILL)) fail("CLAUDE_CODE_DISABLE_FILE_MENTIONS drops the skill list");
void recorder.stop(true);
