import type { SessionSpec } from "../../launcher/protocol.ts";
import { killGroup } from "./proc.ts";
import { saveSession, startProcess, type Harness, type HarnessOpts, type HarnessResult } from "./harness.ts";

// Off on OpenRouter: ChatGPT connectors, the desktop's browser and computer, OpenAI's image tool, memories, hooks and plugins
// fetched from marketplaces (unpinned code).
const OFF = ["apps", "browser_use", "browser_use_external", "in_app_browser", "computer_use", "image_generation", "memories", "hooks", "plugins", "remote_plugin", "recommended_plugins", "plugin_discovery_prefetch", "tool_suggest"];
// Codex's own maximum for both: a few minutes with no listener are ridden out here; the runner resumes the thread for the rest.
const RETRIES = 100;
// Legacy's longest per-connection tool timeout below the apps platform's (scripts/computers.ts: 300 default, 600 apps).
const AGENT_TOOL_TIMEOUT_SEC = 600;

export function codexArgv(spec: SessionSpec): string[] {
  const p = "model_providers.aidenhq";
  const c = (kv: string) => ["-c", kv];
  const agent = spec.mode === "agent";
  // An agent run searches the web as legacy's job did (codex.ts `spec.web`: live unless the agent or its recipe turned it off), and
  // its MCP server is legacy's per server (services/computer/lib.ts mcpBlock): its whole tool set, whose writes may wait minutes
  // on AI review, approved without asking.
  const web = agent && spec.web ? "live" : "disabled";
  const mcp = agent ? [...c("mcp_servers.aidenhq.startup_timeout_sec=20"), ...c(`mcp_servers.aidenhq.tool_timeout_sec=${AGENT_TOOL_TIMEOUT_SEC}`), ...c('mcp_servers.aidenhq.default_tools_approval_mode="approve"')] : [];
  return ["codex", "app-server", ...c('sandbox_mode="danger-full-access"'), ...c('approval_policy="never"'), ...(spec.effort ? c(`model_reasoning_effort="${spec.effort}"`) : []),
    ...c(`web_search="${web}"`), ...c('model_provider="aidenhq"'), ...c(`${p}.name="AidenHQ"`), ...c(`${p}.base_url=${JSON.stringify(`${spec.kernelUrl}/api/v1`)}`),
    ...c(`${p}.env_key="AIDENHQ_SANDBOX_TOKEN"`), ...c(`${p}.wire_api="responses"`), ...c(`${p}.stream_max_retries=${RETRIES}`), ...c(`${p}.request_max_retries=${RETRIES}`),
    ...c(`mcp_servers.aidenhq.url=${JSON.stringify(`${spec.kernelUrl}/mcp`)}`), ...c('mcp_servers.aidenhq.bearer_token_env_var="AIDENHQ_SANDBOX_TOKEN"'), ...mcp,
    ...c("shell_environment_policy.ignore_default_excludes=true"), ...OFF.flatMap((f) => c(`features.${f}=false`)), ...c("skills.bundled.enabled=false")];
}

// The items that are work done in the box: a command, a file change, a web search.
const WORK_ITEMS = new Set(["commandExecution", "fileChange", "webSearch"]);
type Turn = { id?: string; status?: string; error?: { message?: string } | null };
type Message = { id?: number; method?: string; result?: unknown; error?: { message?: string }; params?: { turn?: Turn; error?: unknown; item?: { type?: string; text?: string; command?: string; server?: string; tool?: string } } };

export const codex: Harness = {
  name: "codex",
  async run(spec: SessionSpec, o: HarnessOpts): Promise<HarnessResult> {
    const env = { ...process.env, CODEX_HOME: o.stateDir, AIDENHQ_SANDBOX_TOKEN: o.token };
    let said = "";
    let failure = "";
    let steps = 0;
    let seq = 0;
    const calls = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
    let turnDone: (t: Turn) => void = () => {};
    const turn = new Promise<Turn>((r) => (turnDone = r));
    const proc = startProcess(codexArgv(spec), {
      ...o,
      cwd: o.workdir,
      env,
      onLine(line) {
        let m: Message;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (m.method === "item/started" && WORK_ITEMS.has(m.params?.item?.type ?? "")) steps++;
        if (m.id !== undefined && m.method) {
          proc.child.stdin?.write(`${JSON.stringify({ id: m.id, error: { code: -32601, message: "not supported" } })}\n`);
        } else if (m.id !== undefined) {
          const c = calls.get(m.id);
          calls.delete(m.id);
          if (m.error) c?.no(new Error(m.error.message ?? JSON.stringify(m.error)));
          else c?.ok(m.result);
        } else if (m.method === "turn/completed" && m.params?.turn) turnDone(m.params.turn);
        else if (m.method === "error" && m.params?.error) failure = JSON.stringify(m.params.error).slice(0, 500);
        else if (m.method === "item/started" && m.params?.item?.type === "commandExecution" && m.params.item.command) o.progress(`running ${m.params.item.command.slice(0, 120)}`);
        else if (m.method === "item/started" && m.params?.item?.type === "mcpToolCall") o.progress(`${m.params.item.server} ${m.params.item.tool}`);
        else if (m.method === "item/completed" && m.params?.item?.type === "agentMessage" && m.params.item.text?.trim()) said = m.params.item.text.trim();
      },
    });
    // Every call is answered, rejected when the app-server exits or breaks its pipe: the runner always reaches result.json.
    let gone: string | null = null;
    const lost = (why: string) => {
      gone ??= why;
      for (const c of calls.values()) c.no(new Error(why));
      calls.clear();
    };
    proc.child.stdin?.on("error", (e) => lost(`codex app-server pipe: ${e.message}`));
    proc.child.on("error", (e) => lost(`codex app-server failed to start: ${e.message}`));
    void proc.exited.then((code) => lost(`codex app-server exited (${code})`));
    const call = (method: string, params: unknown) =>
      new Promise<unknown>((ok, no) => {
        if (gone) return no(new Error(gone));
        calls.set(++seq, { ok, no });
        proc.child.stdin?.write(`${JSON.stringify({ id: seq, method, params })}\n`);
      });
    let session: string | null = o.resume;
    const end = proc.exited.then((code) => ({ exited: code }));
    try {
      await call("initialize", { clientInfo: { name: "aidenhq", title: "AidenHQ", version: "1" }, capabilities: { experimentalApi: true } });
      proc.child.stdin?.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
      const base = { cwd: o.workdir, approvalPolicy: "never", sandbox: "danger-full-access", model: spec.model };
      const started = await call(o.resume ? "thread/resume" : "thread/start", o.resume ? { ...base, threadId: o.resume, excludeTurns: true } : base);
      const id = threadId(started);
      session = id;
      saveSession(o.stateDir, id);
      await call("turn/start", { threadId: id, input: [{ type: "text", text: o.prompt, text_elements: [] }] });
      const result = await Promise.race([turn, end]);
      if ("exited" in result) {
        if (proc.timedOut()) return { exit: "timeout", final: said, session };
        return { exit: "failed", final: failure || `codex app-server exited (${result.exited})`, session };
      }
      if (result.status === "completed") return { exit: "done", final: said, session, steps };
      return { exit: "failed", final: result.error?.message || failure || `the turn ended ${result.status}`, session };
    } catch (e) {
      if (proc.timedOut()) return { exit: "timeout", final: said, session };
      return { exit: "failed", final: e instanceof Error ? e.message : String(e), session };
    } finally {
      proc.child.stdin?.end();
      killGroup(proc.child.pid, "SIGTERM");
    }
  },
};

function threadId(r: unknown): string {
  if (typeof r === "object" && r !== null && "thread" in r && typeof r.thread === "object" && r.thread !== null && "id" in r.thread && typeof r.thread.id === "string") return r.thread.id;
  throw new Error("codex returned no thread id");
}
