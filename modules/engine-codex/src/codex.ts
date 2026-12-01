import type { EngineEvent, JobSpec } from "../sdk/types.ts";
import { tracker, withArg, clip } from "../sdk/progress.ts";

// Off on OpenRouter: ChatGPT connectors, the desktop's browser and computer, OpenAI's image tool, memories across runs, hooks, and
// plugins fetched from marketplaces (unpinned code).
const CODEX_OFF = ["apps", "browser_use", "browser_use_external", "in_app_browser", "computer_use", "image_generation", "memories", "hooks", "plugins", "remote_plugin", "recommended_plugins", "plugin_discovery_prefetch", "tool_suggest"];

// `codex app-server` (JSON-RPC over stdio; the model goes on thread/start or thread/resume). The box is the boundary: Codex's own sandbox is off.
export function codexCommand(spec: JobSpec, base: NodeJS.ProcessEnv = process.env): { argv: string[]; env: NodeJS.ProcessEnv } {
  const search = spec.web ? "live" : "disabled";
  const provider = ["-c", 'model_provider="or"', "-c", 'model_providers.or.name="OpenRouter"', "-c", `model_providers.or.base_url=${JSON.stringify(spec.model.base_url)}`, "-c", `model_providers.or.env_key="${spec.model.token_env}"`, "-c", 'model_providers.or.wire_api="responses"'];
  const off = CODEX_OFF.flatMap((f) => ["-c", `features.${f}=false`]);
  const argv = ["codex", "app-server",
    "-c", 'sandbox_mode="danger-full-access"', "-c", 'approval_policy="never"',
    ...(spec.model.effort ? ["-c", `model_reasoning_effort="${spec.model.effort}"`] : []),
    "-c", `web_search="${search}"`, ...provider,
    // The box's env holds only the run's own revocable token and its read-only gh token, which its shell tools need.
    "-c", "shell_environment_policy.ignore_default_excludes=true", ...off,
    // Codex's bundled skills are off: their listing is prompt text every call. The agent's own skills are in its Codex home.
    "-c", "skills.bundled.enabled=false"];
  return { argv, env: { ...base, ...(spec.state ? { CODEX_HOME: spec.state } : {}) } };
}

/** The app-server's notifications as engine events: progress, usage per model request, and each turn's last words. */
export function codexEvents(spec: JobSpec, emit: (e: EngineEvent) => void) {
  const p = tracker();
  const ours = new Set<string>();
  let used = { input: 0, cached: 0, output: 0 }, said = "", lastError = "";
  return {
    /** Comments codex took (a steer or a turn): a step, so the kernel marks them seen. */
    read(n: number) { p.step(n > 1 ? `Reading ${n} new comments` : "Reading a new comment"); emit(p.snapshot()); },
    /** The current turn's last words. */
    said: () => said,
    /** Codex's last error it won't retry, in its own words. */
    lastError: () => lastError,
    take(m: { method?: string; params?: any }) {
      const q = m.params ?? {};
      // Only a turn this job started counts its tokens: a resumed thread first replays its old total.
      if (m.method === "turn/started" && q.turn?.id) ours.add(q.turn.id), (said = "");
      if (m.method === "error" && q.willRetry !== true && q.error?.message) lastError = clip(String(q.error.message), 500);
      if (m.method === "thread/tokenUsage/updated" && q.tokenUsage?.total) {
        const t = q.tokenUsage.total;
        const now = { input: t.inputTokens ?? 0, cached: t.cachedInputTokens ?? 0, output: t.outputTokens ?? 0 };
        // Cumulative per thread: each of our turns reports the delta since the last total. `last` (this model request's own count) is
        // the delta even on a resumed thread whose earlier total was never shown here (excludeTurns). Either way inputTokens includes
        // the cached ones and outputTokens the reasoning ones. A turn's start repeats the last total: nothing new, nothing emitted.
        const l = q.tokenUsage.last;
        const d = l && Number.isFinite(l.inputTokens) ? { input: l.inputTokens ?? 0, cached: l.cachedInputTokens ?? 0, output: l.outputTokens ?? 0 } : undefined;
        const cached = d ? d.cached : Math.max(0, now.cached - used.cached), input = d ? Math.max(0, d.input - d.cached) : Math.max(0, now.input - used.input - cached), output = d ? d.output : Math.max(0, now.output - used.output);
        if (ours.has(q.turnId) && input + cached + output > 0) emit({ t: "usage", input, cached, output, model: spec.model.id || "codex" });
        used = now;
        return;
      }
      let changed = false;
      if (m.method === "turn/plan/updated" && Array.isArray(q.plan)) {
        changed = p.plan(q.plan.map((s: any) => ({ step: String(s.step ?? ""), done: s.status === "completed", ...(s.status === "inProgress" ? { doing: true } : {}) })));
      }
      const it = q.item;
      if (it && m.method === "item/started") {
        if (it.type === "commandExecution" && it.command) changed = p.step(`Running ${clip(it.command, 120)}`);
        if (it.type === "mcpToolCall") changed = p.step(withArg(`${it.server} · ${it.tool}`, it.arguments));
        if (it.type === "webSearch" && it.query) changed = p.step(`Searching the web: ${clip(it.query, 120)}`);
      }
      if (it && m.method === "item/completed") {
        if (it.type === "fileChange") changed = p.step(`Editing ${(it.changes ?? []).map((c: any) => c.path).join(", ") || "files"}`);
        if (it.type === "agentMessage" && typeof it.text === "string") {
          if (it.text.trim()) said = it.text.trim();
          changed = p.said(it.text) || changed;
        }
      }
      if (changed) emit(p.snapshot());
    },
  };
}
