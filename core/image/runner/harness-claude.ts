import { join } from "node:path";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { PLAN_LOGIN, type AgentSessionSpec, type CodeSessionSpec, type ProgressFact, type SessionSpec } from "../../launcher/protocol.ts";
import { redact, saveSession, startProcess, type Harness, type HarnessOpts, type HarnessResult } from "./harness.ts";
import { clip, sameOf, withArg } from "./steps.ts";

// Claude Code's scheduling, worktree, messaging and remote tools stay off: the kernel owns those.
const TOOLS = ["Task", "Bash", "Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "Skill", "ToolSearch", "TodoWrite"];
// An agent run's web tools, only when it has the web (legacy engine-claude `WEB`).
const WEB = ["WebSearch", "WebFetch"];
// An agent run's tool calls may wait minutes on AI review (legacy's longest per-server tool timeout, as Codex's agent runs get).
const AGENT_TOOL_TIMEOUT_MS = 600_000;
// `user` is the config folder (CLAUDE_CONFIG_DIR, the agent's state), where its skills are installed and the only place Claude Code
// lists them from. The repo's own .claude/settings.json (untrusted) stays unread; nothing in the folder sets permissions or tools.
// On the plan the config folder is the shared login folder, whose settings no session may set for another: no source is read
// there, and the skills come as a plugin.
const settingSources = (spec: CodeSessionSpec) => (spec.plan ? "" : "user");
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// The prompt goes on stdin as a stream-json user line (the protocol that also takes steering messages mid-turn, which
// `--replay-user-messages` acknowledges when consumed). The MCP config names the token by its env var, so no token is
// written to disk.
export function claudeArgv(spec: CodeSessionSpec, mcpConfig: string, resume: string | null, plugin?: string): string[] {
  return ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--replay-user-messages", "--verbose", "--mcp-config", mcpConfig, "--strict-mcp-config", "--setting-sources", settingSources(spec),
    "--tools", TOOLS.join(","), "--permission-mode", "bypassPermissions", "--model", spec.model, ...(EFFORTS.includes(spec.effort) ? ["--effort", spec.effort] : []), ...(resume ? ["--resume", resume] : []),
    ...(spec.plan ? ["--max-budget-usd", String(spec.plan.budgetUsd)] : []), ...(plugin ? ["--plugin-dir", plugin] : [])];
}

/**
 * An agent's run on the owner's plan, as legacy engine-claude ran a job: the frozen handbook (AGENTS.md in its home) is the
 * system prompt, its tools are the kernel's MCP server, no setting source is read (the config folder is the shared login's), its
 * skills come as a plugin of only its skills folder, and it is held to the run's budget (Claude Code counts it from this
 * process, though its reported total includes a resumed conversation's).
 */
export function claudeAgentArgv(spec: AgentSessionSpec, o: { home: string; mcpConfig: string; resume: string | null; plugin?: string | undefined }): string[] {
  const { home, mcpConfig, resume, plugin } = o;
  const budget = spec.plan?.budgetUsd ?? 0;
  return ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--system-prompt-file", join(home, "AGENTS.md"),
    "--mcp-config", mcpConfig, "--strict-mcp-config", "--setting-sources", "", "--tools", [...TOOLS, ...(spec.web ? WEB : [])].join(","), "--permission-mode", "bypassPermissions",
    ...(plugin ? ["--plugin-dir", plugin] : []), "--model", spec.model, ...(EFFORTS.includes(spec.effort) ? ["--effort", spec.effort] : []),
    ...(budget > 0 ? ["--max-budget-usd", String(budget)] : []), ...(resume ? ["--resume", resume] : [])];
}

// The box is the sandbox: IS_SANDBOX lets Claude Code's bypass mode run as the launcher's uid, which is root in the standard deployment.
// No `@path` in a prompt (task text is untrusted) is read into the call without a tool call the transcript shows. FILE_MENTIONS,
// not ATTACHMENTS: that one also drops the skill list and Claude Code's file-change reminders.
// On the owner's plan (legacy engine-claude): the login folder is the config folder, never a link to its file (a refresh
// replaces the file and rotates the refresh token), and no vendor variable is set, so the unmodified CLI calls Anthropic on
// the login itself. AidenHQ never reads, relays or refreshes it.
const VENDOR_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "OPENROUTER_API_KEY"];
export const claudeEnv = (base: NodeJS.ProcessEnv, spec: Pick<SessionSpec, "kernelUrl" | "plan" | "mode">, stateDir: string, token: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...base, AIDENHQ_SANDBOX_TOKEN: token, IS_SANDBOX: "1",
    DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_MAX_RETRIES: "20", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
    ...(spec.mode === "agent" ? { MCP_TOOL_TIMEOUT: String(AGENT_TOOL_TIMEOUT_MS) } : {}),
  };
  if (!spec.plan) return { ...env, CLAUDE_CONFIG_DIR: stateDir, ANTHROPIC_BASE_URL: `${spec.kernelUrl}/api`, ANTHROPIC_AUTH_TOKEN: token };
  for (const k of VENDOR_ENV) delete env[k];
  // An agent run's shell tools (`ui-review`, self-review) reach the box gateway with the box token under OpenRouter's name, as
  // the launcher sets it; Claude Code itself never reads that variable.
  if (spec.mode === "agent") env.OPENROUTER_API_KEY = token;
  return { ...env, CLAUDE_CONFIG_DIR: base.AIDENHQ_CLAUDE_LOGIN || PLAN_LOGIN };
};

type Content = { type?: string; id?: string; tool_use_id?: string; is_error?: boolean; name?: string; text?: string; input?: Record<string, unknown>; content?: unknown };
export type Event = {
  type?: string; subtype?: string; session_id?: string; result?: string; is_error?: boolean; errors?: unknown[]; total_cost_usd?: number; message?: { content?: Content[] };
  rate_limit_info?: { status?: string; resetsAt?: unknown };
};

// The tool calls that are work done in the box (a command, a file change, a web search), as Codex's work items are.
const WORK = new Set(["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "WebSearch"]);
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** A tool call in legacy engine-claude's words (`claudeEvents`): what the kernel's progress judge reads. */
export function claudeStep(name: string, input: Record<string, unknown> = {}): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (name === "Bash") return `Running ${clip(input["command"], 120)}`;
  if (mcp) return withArg(`${mcp[1]} · ${mcp[2]}`, input);
  if (name === "WebSearch") return `Searching the web: ${clip(input["query"], 120)}`;
  if (EDITS.has(name)) return `Editing ${clip(input["file_path"] ?? input["notebook_path"] ?? "a file", 120)}`;
  return withArg(name, input);
}

/**
 * The liveness facts of Claude Code's `stream-json`, the same contract as `codexFacts`: a tool call is a step once its result comes
 * back (a `tool_result` in a `user` event, a subagent's too), except a call other than a shell command answered with an error; an
 * assistant text is a step.
 * A call that only started is none.
 */
export function claudeFacts() {
  const asked = new Map<string, { name: string; input: Record<string, unknown> | undefined }>();
  return {
    read(e: Event): ProgressFact[] {
      const out: ProgressFact[] = [];
      for (const c of e.message?.content ?? []) {
        if (e.type === "assistant" && c.type === "tool_use" && c.id && c.name) asked.set(c.id, { name: c.name, input: c.input });
        if (e.type === "assistant" && c.type === "text" && c.text?.trim()) out.push({ line: `Said: ${clip(c.text, 120)}`, step: true });
        if (e.type !== "user" || c.type !== "tool_result" || !c.tool_use_id) continue;
        const call = asked.get(c.tool_use_id);
        asked.delete(c.tool_use_id);
        // A shell command that ended is progress whatever its exit; any other call that failed (an edit not applied, an MCP error) is not.
        if (!call || (c.is_error === true && call.name !== "Bash")) continue;
        out.push({ line: claudeStep(call.name, call.input), step: true, ...(call.name === "Bash" ? { same: sameOf(call.input?.["command"], c.is_error, JSON.stringify(c.content ?? "")) } : {}) });
      }
      return out;
    },
  };
}

export const claude: Harness = {
  name: "claude",
  async run(spec: SessionSpec, o: HarnessOpts): Promise<HarnessResult> {
    if (spec.mode === "agent") return runAgentTurn(spec, o);
    // The `user` source also reads settings.json (hooks, env, permissions). The folder is writable by the session and checkpointed, so
    // a file left there never carries into a turn: the settings of a turn are the flags and env above, and the folder holds skills.
    rmSync(join(o.stateDir, "settings.json"), { force: true });
    const mcp = join(o.stateDir, "mcp.json");
    writeFileSync(mcp, JSON.stringify({ mcpServers: { aidenhq: { type: "http", url: `${spec.kernelUrl}/mcp`, headers: { Authorization: "Bearer ${AIDENHQ_SANDBOX_TOKEN}" } } } }), { mode: 0o600 });
    const env = claudeEnv(process.env, spec, o.stateDir, o.token);
    // On the plan the config folder is the login's, so the session's own skills come as a plugin of only that folder (legacy).
    let plugin: string | undefined;
    if (spec.plan && existsSync(join(o.stateDir, "skills"))) {
      // Made fresh each run: never a folder a restored checkpoint left.
      plugin = join(o.stateDir, "plugin");
      rmSync(plugin, { recursive: true, force: true });
      mkdirSync(plugin);
      symlinkSync(join(o.stateDir, "skills"), join(plugin, "skills"));
    }
    let session: string | null = o.resume;
    const outcome: { r: { final: string; error: boolean } | null; cost: number } = { r: null, cost: 0 };
    const proc = startProcess(claudeArgv(spec, mcp, o.resume, plugin), {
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
          if (typeof e.total_cost_usd === "number" && e.total_cost_usd >= 0) outcome.cost = e.total_cost_usd;
        }
        if (e.type === "assistant") {
          for (const c of e.message?.content ?? []) if (c.type === "tool_use" && c.name) o.progress(c.name);
        }
      },
    });
    proc.child.stdin?.write(`${JSON.stringify({ type: "user", message: { role: "user", content: o.prompt } })}\n`);
    const code = await proc.exited;
    // Only a plan session reports its cost: an OpenRouter one is billed by the gateway, call by call.
    const cost = spec.plan && outcome.cost > 0 ? { costUsd: outcome.cost } : {};
    if (proc.timedOut()) return { exit: "timeout", final: "", session, ...cost };
    if (outcome.r === null) return { exit: "failed", final: `claude exited (${code}) without a result`, session, ...cost };
    const { final, error } = outcome.r;
    return { exit: error ? "failed" : "done", final, session, ...cost, ...(error ? { error: final.slice(0, 4000) } : {}) };
  },
};

/**
 * An agent's turn on the owner's plan (legacy engine-claude's one-turn engine): the prompt as the one user message, the steps
 * as the progress judge reads them, the result's words the final. A failed result is Claude Code's own error (a plan limit, a lost
 * sign-in), with when the limit resets; the kernel pauses the run on it. No retry starts another process (it would get its budget again).
 */
async function runAgentTurn(spec: AgentSessionSpec, o: HarnessOpts): Promise<HarnessResult> {
  rmSync(join(o.stateDir, "settings.json"), { force: true });
  const mcp = join(o.stateDir, "mcp.json");
  writeFileSync(mcp, JSON.stringify({ mcpServers: { aidenhq: { type: "http", url: `${spec.kernelUrl}/mcp`, headers: { Authorization: "Bearer ${AIDENHQ_SANDBOX_TOKEN}" } } } }), { mode: 0o600 });
  // Made fresh each run: never a folder an earlier run left.
  const plugin = join(o.stateDir, "plugin");
  rmSync(plugin, { recursive: true, force: true });
  const skills = existsSync(join(o.stateDir, "skills"));
  if (skills) {
    mkdirSync(plugin);
    symlinkSync(join(o.stateDir, "skills"), join(plugin, "skills"));
  }
  const step = o.step ?? o.progress;
  const facts = claudeFacts();
  let session: string | null = o.resume;
  let steps = 0;
  let resetAt: string | undefined;
  const outcome: { r: { final: string; error: boolean } | null; cost: number } = { r: null, cost: 0 };
  const proc = startProcess(claudeAgentArgv(spec, { home: o.stateDir, mcpConfig: mcp, resume: o.resume, plugin: skills ? plugin : undefined }), {
    ...o,
    cwd: o.workdir,
    env: claudeEnv(process.env, spec, o.stateDir, o.token),
    onLine(line) {
      let e: Event;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      if (e.type === "system" && e.subtype === "init" && e.session_id) saveSession(o.stateDir, (session = e.session_id));
      if (e.type === "rate_limit_event" && e.rate_limit_info?.status === "rejected" && Number(e.rate_limit_info.resetsAt) > 0) resetAt = new Date(Number(e.rate_limit_info.resetsAt) * 1000).toISOString();
      if (e.type === "result") {
        proc.child.stdin?.end();
        outcome.r = { final: String(e.result ?? "") || (e.errors ?? []).map(String).join("; "), error: e.is_error === true || e.subtype !== "success" };
        if (typeof e.total_cost_usd === "number" && e.total_cost_usd >= 0) outcome.cost = e.total_cost_usd;
      }
      if (e.type === "assistant") for (const c of e.message?.content ?? []) if (c.type === "text" && c.text) o.delta?.(redact(c.text));
      for (const c of e.message?.content ?? []) if (c.type === "tool_use" && c.name && WORK.has(c.name)) steps++;
      for (const f of facts.read(e)) {
        if (o.fact) o.fact(f);
        else if (f.step) step(f.line);
      }
    },
  });
  proc.child.stdin?.write(`${JSON.stringify({ type: "user", message: { role: "user", content: o.prompt } })}\n`);
  const code = await proc.exited;
  const cost = outcome.cost > 0 ? { costUsd: outcome.cost } : {};
  if (proc.timedOut()) return { exit: "timeout", final: "", session, steps, ...cost };
  if (outcome.r === null) return { exit: "failed", final: `claude exited (${code}) without a result`, session, steps, ...cost };
  const { final, error } = outcome.r;
  return { exit: error ? "failed" : "done", final, session, steps, ...cost, ...(error ? { error: final.slice(0, 4000), ...(resetAt ? { resetAt } : {}) } : {}) };
}
