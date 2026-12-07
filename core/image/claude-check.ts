// A build check of the pinned Claude Code (core/image/Dockerfile): an `@path` in a prompt never puts that file in a model call
// under the flags the core sets, and the workloads keep their skill list. The claude box holds the owner's plan login in reach
// of its process (CLAUDE_CODE_DISABLE_ATTACHMENTS); a session harness and a review engine set CLAUDE_CODE_DISABLE_FILE_MENTIONS,
// which leaves skills listed. A CLI bump that stops honouring either fails the build. Run with bun; calls only a local recorder.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "claude-check-canary-file", SKILL = "claude-check-canary-skill", PROMPT = "Summarise @";
// Every request of a run (a leak may ride any of them), and whether the prompt's own model call was among them.
const bodies: string[] = [];
let prompted = false;
const fail = (why: string): never => {
  console.error(`claude-check: ${why}`);
  process.exit(1);
};
const recorder = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = await req.text();
    bodies.push(body);
    if (req.method === "POST" && new URL(req.url).pathname === "/v1/messages" && body.includes(PROMPT)) prompted = true;
    return Response.json({ type: "error", error: { type: "authentication_error", message: "build check" } }, { status: 401 });
  },
});

// One prompt naming a planted file, in a config folder that also holds a skill; every request the run made, as text.
// `env` is the flag under test and the sign-in: a plan's OAuth token (the claude box) or a gateway bearer (a workload).
async function sent(env: Record<string, string>, args: string[]): Promise<string> {
  const home = mkdtempSync("/tmp/claude-check-");
  writeFileSync(join(home, ".credentials.json"), FILE);
  mkdirSync(join(home, "skills", "check"), { recursive: true });
  writeFileSync(join(home, "skills", "check", "SKILL.md"), `---\nname: check\ndescription: ${SKILL}\n---\nA check.\n`);
  bodies.length = 0;
  prompted = false;
  const p = Bun.spawn(["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--model", "sonnet", ...args], {
    cwd: home,
    env: { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${recorder.port}`, CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", IS_SANDBOX: "1", ...env },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  p.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: `${PROMPT}${join(home, ".credentials.json")}` } })}\n`);
  await p.stdin.end();
  let late = false;
  const timer = setTimeout(() => ((late = true), p.kill("SIGKILL")), 60_000);
  await p.exited;
  clearTimeout(timer);
  rmSync(home, { recursive: true, force: true });
  if (late) fail("claude did not finish within a minute");
  if (!prompted) fail("claude sent no model call with the prompt");
  return bodies.join("\n");
}

const box = ["--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", "--disable-slash-commands"];
// The Claude harness's own tools and setting sources (core/image/runner/harness-claude.ts): its skills are listed from the config folder.
const workload = ["--tools", "Task,Bash,Read,Edit,Write,NotebookEdit,Glob,Grep,Skill,ToolSearch,TodoWrite", "--strict-mcp-config", "--setting-sources", "user", "--permission-mode", "bypassPermissions"];
const plan = { CLAUDE_CODE_OAUTH_TOKEN: "check" }, gateway = { ANTHROPIC_AUTH_TOKEN: "check" };
// Without the flag the file goes in, in each setup: the check can tell.
if (!(await sent(plan, box)).includes(FILE)) fail("the claude box attached no @path even without its flag: this check no longer measures anything");
if (!(await sent(gateway, workload)).includes(FILE)) fail("a workload attached no @path even without its flag: this check no longer measures anything");
if ((await sent({ ...plan, CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" }, box)).includes(FILE)) fail("CLAUDE_CODE_DISABLE_ATTACHMENTS no longer keeps an @path out of the claude box's calls");
const work = await sent({ ...gateway, CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" }, workload);
if (work.includes(FILE)) fail("CLAUDE_CODE_DISABLE_FILE_MENTIONS no longer keeps an @path out of a call");
if (!work.includes(SKILL)) fail("CLAUDE_CODE_DISABLE_FILE_MENTIONS drops the skill list");
// With no setting sources the config folder's skills are not listed: this is what the harness once passed, and why its agent had none.
if ((await sent({ ...gateway, CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" }, workload.map((a) => (a === "user" ? "" : a)))).includes(SKILL)) fail("an empty --setting-sources lists skills now: the harness's choice of \"user\" needs revisiting");
void recorder.stop(true);
