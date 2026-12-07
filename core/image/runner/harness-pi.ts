import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import type { SessionSpec } from "../../launcher/protocol.ts";
import { killGroup } from "./proc.ts";
import { saveSession, startProcess, type Harness, type HarnessOpts, type HarnessResult } from "./harness.ts";

// pi (@earendil-works/pi-coding-agent) in RPC mode: the prompt is one `prompt` command on stdin, the run is over at
// `agent_settled`. The agent folder is the harness state: the listener as the one provider (the token named by its env var,
// never written), the kernel's MCP declared to the model like Codex's and Claude Code's, skills from its `skills/`. The
// repo's own `.pi` (untrusted) stays unread (--no-approve), and nothing calls pi.dev (--offline).
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function configure(spec: SessionSpec, dir: string) {
  const json = (name: string, v: unknown) => writeFileSync(join(dir, name), JSON.stringify(v), { mode: 0o600 });
  // OpenRouter's `reasoning.effort` for every level; xhigh and max are offered only when mapped.
  json("models.json", { providers: { aidenhq: { baseUrl: `${spec.kernelUrl}/api/v1`, api: "openai-completions", apiKey: "$AIDENHQ_SANDBOX_TOKEN", compat: { thinkingFormat: "openrouter" },
    models: spec.models.map((id) => ({ id, reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } })) } } });
  json("mcp.json", { mcpServers: { aidenhq: { url: `${spec.kernelUrl}/mcp`, headers: { Authorization: "Bearer ${AIDENHQ_SANDBOX_TOKEN}" }, exposure: "direct" } } });
  // A few minutes with no listener are ridden out here; the runner resumes the session for the rest.
  json("settings.json", { retry: { maxRetries: 8, maxAgentDelayMs: 30_000 } });
}

type Msg = { role?: string; stopReason?: string; errorMessage?: string; content?: { type?: string; text?: string }[] | string };
type Event = { type?: string; command?: string; success?: boolean; error?: string; data?: { disposition?: string }; aborted?: boolean; message?: Msg; toolName?: string; args?: { command?: string } };

export const pi: Harness = {
  name: "pi",
  async run(spec: SessionSpec, o: HarnessOpts): Promise<HarnessResult> {
    configure(spec, o.stateDir);
    // Ours, so it is known (and checkpointed) before pi writes anything; a resume opens the same id.
    const session = o.resume ?? `s-${randomUUID()}`;
    saveSession(o.stateDir, session);
    let said = "";
    let failure = "";
    let settled: boolean | null = null;
    const argv = ["pi", "--mode", "rpc", "--agent-dir", o.stateDir, "--session-dir", join(o.stateDir, "sessions"), "--session-id", session, "--no-approve", "--offline",
      "--provider", "aidenhq", "--model", spec.model, ...(LEVELS.includes(spec.effort) ? ["--thinking", spec.effort] : [])];
    const proc = startProcess(argv, {
      ...o,
      cwd: o.workdir,
      env: { ...process.env, AIDENHQ_SANDBOX_TOKEN: o.token, PI_OFFLINE: "1" },
      onLine(line) {
        let e: Event;
        try {
          e = JSON.parse(line);
        } catch {
          return;
        }
        if (e.type === "response" && e.command === "prompt") {
          if (e.success && e.data?.disposition === "started") proc.ready();
          else {
            failure = e.error ?? `pi did not start the prompt (${e.data?.disposition ?? "refused"})`;
            proc.child.stdin?.end();
          }
        } else if (e.type === "tool_execution_start") proc.tool(e.toolName === "bash" && e.args?.command ? `running ${e.args.command.slice(0, 120)}` : (e.toolName ?? "tool"));
        else if (e.type === "message_end" && e.message?.role === "assistant") {
          const m = e.message;
          const text = typeof m.content === "string" ? m.content : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
          if (text.trim()) said = text.trim();
          failure = m.stopReason === "error" ? (m.errorMessage ?? "the model call failed") : "";
        } else if (e.type === "agent_settled") {
          // Nothing more runs on its own: closing stdin shuts pi down.
          settled = e.aborted === true;
          proc.child.stdin?.end();
        }
      },
    });
    proc.child.stdin?.on("error", () => {});
    proc.child.stdin?.write(`${JSON.stringify({ type: "prompt", message: o.prompt })}\n`);
    try {
      const code = await proc.exited;
      if (proc.timedOut()) return { exit: "timeout", final: said, session };
      if (failure) return { exit: "failed", final: failure, session };
      if (settled === null) return { exit: "failed", final: `pi exited (${code}) before the run settled`, session };
      if (settled) return { exit: "failed", final: "the pi run was aborted", session };
      return { exit: "done", final: said, session };
    } finally {
      killGroup(proc.child.pid, "SIGTERM");
    }
  },
};
