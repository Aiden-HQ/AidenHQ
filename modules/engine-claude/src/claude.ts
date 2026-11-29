// Claude Code on engine@1: the unmodified `claude` binary, signed in with the owner's own plan login, in the job's agent computer.
// The command line for a job spec, its config folder (the plan login's own folder, which the launcher mounts read-write so a
// token refresh lands where the claude box keeps it; never read here), and its stream-json events as engine events. It calls its vendor itself, so the kernel meters it at admission: the
// job's budget goes on as --max-budget-usd, and each result's cost comes back as the usage event's cost_usd.
import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineEvent, JobSpec } from "../sdk/types.ts";
import { clip, tracker, withArg } from "../sdk/progress.ts";

/** Where the launcher mounts the plan login's folder in a box (its `claudeLogin` option, read-write: services/computer/lib.ts). */
export const LOGIN = "/claude-login";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** The built-ins every job gets (an Engineer's and a crew job's alike, as Codex gives both its full shell), and web search and
 * fetch unless the job has no web. Claude Code's scheduling, worktree, messaging and remote tools stay off: the kernel owns those. */
const BUILTINS = ["Task", "Bash", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "Skill", "ToolSearch", "TodoWrite"];
const WEB = ["WebSearch", "WebFetch"];
/** What reaches its vendor on another route than the plan login: never set for `claude` here. */
const VENDOR_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];

/** The engine home: the job's state folder (a standing lease names it in job.json; a job box has it at CODEX_HOME). */
export const homeOf = (spec: JobSpec, base: NodeJS.ProcessEnv) => spec.state ?? base.CODEX_HOME ?? (() => { throw new Error("job.json names no state folder and CODEX_HOME is unset"); })();

/**
 * Claude Code's config folder: the plan login's folder when the box has it, so a token refresh (a new file in place of the old,
 * the refresh token rotating) is kept where the claude box and every other job read it. A link to the credentials from a folder
 * of our own would be replaced by the refresh and leave the shared login revoked. Session history lives there too, by session id.
 * Without the login (a test): the engine home.
 */
export const configDir = (home: string, base: NodeJS.ProcessEnv) => { const login = base.AIDENHQ_CLAUDE_LOGIN || LOGIN; return existsSync(login) ? login : home; };

/** Replace `path` (whatever is there, never followed) with a link to `to`. */
function relink(path: string, to: string) {
  try { if (lstatSync(path)) unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  symlinkSync(to, path);
}

/**
 * The run's files: the job's connections as an MCP config in the job folder (each through the box
 * gateway with the run token as X-Agent-Key, named by its env var so no token is written), and the agent's skills (the kernel's
 * read-only skills/ in the home) as a plugin of only that folder.
 */
export function prepare(spec: JobSpec, jobDir: string, base: NodeJS.ProcessEnv) {
  const home = homeOf(spec, base);
  mkdirSync(home, { recursive: true });
  const servers = Object.fromEntries(spec.mcp.map((s) => [s.name, { type: "http", url: s.url, headers: { "X-Agent-Key": `\${${s.token_env}}` } }]));
  const mcp = join(jobDir, "mcp.json");
  writeFileSync(mcp, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
  let plugin: string | undefined;
  try {
    if (lstatSync(join(home, "skills")).isDirectory()) {
      plugin = join(jobDir, "plugin");
      mkdirSync(plugin, { recursive: true });
      relink(join(plugin, "skills"), join(home, "skills"));
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  return { home, mcp, plugin };
}

/**
 * The claude command line and its env. Stream-json both ways (the prompt and any live input as user messages); the handbook is
 * the whole system prompt; only the job's MCP servers and no settings file of any source; the built-ins (web search and fetch
 * only when the job has web); permissions bypassed (the box is the boundary); the session resumed when the task has one.
 */
export function claudeCommand(spec: JobSpec, jobDir: string, base: NodeJS.ProcessEnv = process.env): { argv: string[]; env: NodeJS.ProcessEnv } {
  const { home, mcp, plugin } = prepare(spec, jobDir, base);
  const config = configDir(home, base);
  const argv = ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--system-prompt-file", join(home, "AGENTS.md"),
    // A code-mode job's connections are files: their index is part of its instructions.
    ...(spec.tools ? ["--append-system-prompt-file", spec.tools.index] : []),
    "--mcp-config", mcp, "--strict-mcp-config", "--setting-sources", "",
    "--tools", [...BUILTINS, ...(spec.web ? WEB : [])].join(","), "--permission-mode", "bypassPermissions",
    ...(plugin ? ["--plugin-dir", plugin] : []),
    ...(spec.model.id ? ["--model", spec.model.id] : []), ...(EFFORTS.includes(spec.model.effort) ? ["--effort", spec.model.effort] : []),
    ...(spec.budget_usd && spec.budget_usd > 0 ? ["--max-budget-usd", String(spec.budget_usd)] : []),
    ...(spec.session ? ["--resume", spec.session] : [])];
  const env: NodeJS.ProcessEnv = { ...base, CLAUDE_CONFIG_DIR: config, AIDENHQ_ENGINE_HOME: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    MCP_TOOL_TIMEOUT: String(Math.max(60, ...spec.mcp.map((s) => s.tool_timeout_s ?? 300)) * 1000) };
  for (const k of VENDOR_ENV) delete env[k];
  return { argv, env };
}

/** One user message on stream-json input. */
export const userLine = (text: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;

/** How a turn ended: its words, whether it failed, and what the vendor said it cost. */
export type TurnEnd = { text: string; error: boolean; subtype: string };

/**
 * Claude Code's stream-json events as engine events: its session, token use and cost (per result: the result's tokens, and the
 * cost since the last result, since `total_cost_usd` counts up over the process), words, task list and tool calls.
 */
export function claudeEvents(spec: JobSpec, emit: (e: EngineEvent) => void, onEnd: (end: TurnEnd) => void = () => {}) {
  const p = tracker();
  let session = "", spent = 0;
  return {
    take(e: any) {
      if (e?.type === "system" && e.subtype === "init" && e.session_id && !session) emit({ t: "session", id: (session = String(e.session_id)) });
      if (e?.type === "result") {
        const u = e.usage ?? {};
        const total = Number(e.total_cost_usd);
        const cost = Number.isFinite(total) && total >= spent ? total - spent : 0;
        if (Number.isFinite(total)) spent = Math.max(spent, total);
        emit({ t: "usage", input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), cached: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0, model: spec.model.id || "claude", cost_usd: cost });
        const errors = Array.isArray(e.errors) ? e.errors.map(String).join("; ") : "";
        onEnd({ text: String(e.result ?? "") || errors, error: e.is_error === true || e.subtype !== "success", subtype: String(e.subtype ?? "") });
        return;
      }
      if (e?.type !== "assistant") return;
      let changed = false;
      for (const c of e.message?.content ?? []) {
        if (c?.type === "text") changed = p.said(c.text) || changed;
        if (c?.type !== "tool_use") continue;
        const name = String(c.name ?? ""), input = c.input ?? {};
        const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
        if (name === "TodoWrite" && Array.isArray(input.todos)) changed = p.plan(input.todos.map((t: any) => ({ step: String(t.content ?? ""), done: t.status === "completed", ...(t.status === "in_progress" ? { doing: true } : {}) }))) || changed;
        else if (name === "Bash") changed = p.step(`Running ${clip(input.command, 120)}`);
        else if (mcp) changed = p.step(withArg(`${mcp[1]} · ${mcp[2]}`, input));
        else if (name === "WebSearch") changed = p.step(`Searching the web: ${clip(input.query, 120)}`);
        else if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(name)) changed = p.step(`Editing ${clip(input.file_path ?? input.notebook_path ?? "a file", 120)}`);
        else changed = p.step(withArg(name, input));
      }
      if (changed) emit(p.snapshot());
    },
  };
}
