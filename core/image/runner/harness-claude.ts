import { join } from "node:path";
import { rmSync, writeFileSync } from "node:fs";
import type { SessionSpec } from "../../launcher/protocol.ts";
import { saveSession, startProcess, type Harness, type HarnessOpts, type HarnessResult } from "./harness.ts";

// Claude Code's scheduling, worktree, messaging and remote tools stay off: the kernel owns those.
const TOOLS = ["Task", "Bash", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "Skill", "ToolSearch", "TodoWrite"];
// `user` is the config folder (CLAUDE_CONFIG_DIR, the agent's state), where its skills are installed and the only place Claude Code
// lists them from. The repo's own .claude/settings.json (untrusted) stays unread; nothing in the folder sets permissions or tools.
export const SETTING_SOURCES = "user";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// The prompt goes on stdin as a stream-json user line (the protocol that also takes steering messages mid-turn, which
// `--replay-user-messages` acknowledges when consumed). The MCP config names the token by its env var, so no token is
// written to disk.
export function claudeArgv(spec: SessionSpec, mcpConfig: string, resume: string | null): string[] {
  return ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--replay-user-messages", "--verbose", "--mcp-config", mcpConfig, "--strict-mcp-config", "--setting-sources", SETTING_SOURCES,
    "--tools", TOOLS.join(","), "--permission-mode", "bypassPermissions", "--model", spec.model, ...(EFFORTS.includes(spec.effort) ? ["--effort", spec.effort] : []), ...(resume ? ["--resume", resume] : [])];
}

// The box is the sandbox: IS_SANDBOX lets Claude Code's bypass mode run as the launcher's uid, which is root in the standard deployment.
// No `@path` in a prompt (task text is untrusted) is read into the call without a tool call the transcript shows. FILE_MENTIONS,
// not ATTACHMENTS: that one also drops the skill list and Claude Code's file-change reminders.
export const claudeEnv = (base: NodeJS.ProcessEnv, spec: SessionSpec, stateDir: string, token: string): NodeJS.ProcessEnv => ({
  ...base, CLAUDE_CONFIG_DIR: stateDir, ANTHROPIC_BASE_URL: `${spec.kernelUrl}/api`, ANTHROPIC_AUTH_TOKEN: token, AIDENHQ_SANDBOX_TOKEN: token, IS_SANDBOX: "1",
  DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_MAX_RETRIES: "20", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
});

type Event = { type?: string; subtype?: string; session_id?: string; result?: string; is_error?: boolean; errors?: unknown[]; message?: { content?: { type?: string; name?: string; text?: string }[] } };

export const claude: Harness = {
  name: "claude",
  async run(spec: SessionSpec, o: HarnessOpts): Promise<HarnessResult> {
    // The `user` source also reads settings.json (hooks, env, permissions). The folder is writable by the session and checkpointed, so
    // a file left there never carries into a turn: the settings of a turn are the flags and env above, and the folder holds skills.
    rmSync(join(o.stateDir, "settings.json"), { force: true });
    const mcp = join(o.stateDir, "mcp.json");
    writeFileSync(mcp, JSON.stringify({ mcpServers: { aidenhq: { type: "http", url: `${spec.kernelUrl}/mcp`, headers: { Authorization: "Bearer ${AIDENHQ_SANDBOX_TOKEN}" } } } }), { mode: 0o600 });
    const env = claudeEnv(process.env, spec, o.stateDir, o.token);
    let session: string | null = o.resume;
    const outcome: { r: { final: string; error: boolean } | null } = { r: null };
    const proc = startProcess(claudeArgv(spec, mcp, o.resume), {
      ...o,
      cwd: o.workdir,
      env,
      onLine(line) {
        let e: Event;
        try {
          e = JSON.parse(line);
        } catch {
          return;
        }
        if (e.type === "system" && e.subtype === "init" && e.session_id) saveSession(o.stateDir, (session = e.session_id));
        if (e.type === "result") {
          // The turn is over: closing stdin ends the stream-json session so the process exits.
          proc.child.stdin?.end();
          outcome.r = { final: String(e.result ?? "") || (e.errors ?? []).map(String).join("; "), error: e.is_error === true || e.subtype !== "success" };
        }
        if (e.type === "assistant") {
          for (const c of e.message?.content ?? []) if (c.type === "tool_use" && c.name) o.progress(c.name);
        }
      },
    });
    proc.child.stdin?.write(`${JSON.stringify({ type: "user", message: { role: "user", content: o.prompt } })}\n`);
    const code = await proc.exited;
    if (proc.timedOut()) return { exit: "timeout", final: "", session };
    if (outcome.r === null) return { exit: "failed", final: `claude exited (${code}) without a result`, session };
    const { final, error } = outcome.r;
    return { exit: error ? "failed" : "done", final, session };
  },
};
