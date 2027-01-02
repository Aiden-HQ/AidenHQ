import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ProgressFact, SessionSpec } from "../../launcher/protocol.ts";
import { killGroup } from "./proc.ts";
import { contextOverflow, forgetSession, report, saveSession, startProcess, type Harness, type HarnessOpts, type HarnessResult } from "./harness.ts";
import { clip, sameOf, withArg } from "./steps.ts";

// Off on OpenRouter: ChatGPT connectors, the desktop's browser and computer, OpenAI's image tool, memories, hooks and plugins
// fetched from marketplaces (unpinned code).
const OFF = ["apps", "browser_use", "browser_use_external", "in_app_browser", "computer_use", "image_generation", "memories", "hooks", "plugins", "remote_plugin", "recommended_plugins", "plugin_discovery_prefetch", "tool_suggest"];
// With instant_interrupt on (Codex's default), a mid-run comment sent by turn/steer cancels the in-flight model request,
// which can end the turn as `interrupted`; off it, the comment queues for the next model call.
const NO_INSTANT_INTERRUPT = "features.instant_interrupt=false";
// The longest per-connection tool timeout, below the apps platform's (scripts/computers.ts: 300 default, 600 apps).
const AGENT_TOOL_TIMEOUT_SEC = 600;
/** The catalog shipped in the image: without it Codex uses fallback metadata for every OpenRouter alias. */
export const CODEX_MODEL_CATALOG = "/opt/aidenhq/codex-model-catalog.json";

// Codex's own tools that run commands, write files, look at them or start subagents: off for a run with only the kernel's tools
// (`spec.toolless`), with the catalog that says no model has a shell or a patch tool (`toollessCatalog`). A call of one is then
// Codex's own `unsupported call`, whatever a model writes, and the gateway refuses a request that lists one.
const OWN_TOOLS = ["shell_tool", "unified_exec", "view_image", "multi_agent", "goals", "sleep_tool"];
const Catalog = z.looseObject({ models: z.array(z.looseObject({ slug: z.string(), visibility: z.string().optional() })) });
type CatalogModel = ReturnType<typeof Catalog.parse>["models"][number];
const noTools = (models: CatalogModel[]) => models.map((m) => ({ ...m, shell_type: "disabled", apply_patch_tool_type: null }));
export const toollessCatalog = (raw: string): string => JSON.stringify({ models: noTools(Catalog.parse(JSON.parse(raw)).models) });

// Codex offers every listed catalog entry as a spawn_agent model override, and the gateway refuses any model outside
// `spec.models`: cut the shipped catalog to the session's allowed models (hidden, offering no override, when none is in it).
export const sessionCatalog = (raw: string, models: readonly string[], toolless = false): string => {
  const all = Catalog.parse(JSON.parse(raw)).models;
  const allowed = new Set(models);
  const kept = all.filter((m) => allowed.has(m.slug));
  const entries = kept.length ? kept : all.map((m) => ({ ...m, visibility: "hide" }));
  return JSON.stringify({ models: toolless ? noTools(entries) : entries });
};

/** The shipped catalog: the checkout's copy beside the runner when present (repository tests read the file under test), else the image's installed copy. */
export const shippedCatalog = (repo = join(import.meta.dirname, "..", "codex-model-catalog.json"), installed = CODEX_MODEL_CATALOG): string =>
  readFileSync(existsSync(repo) ? repo : installed, "utf8");

export function codexArgv(spec: SessionSpec, catalog = CODEX_MODEL_CATALOG): string[] {
  const p = "model_providers.aidenhq";
  const c = (kv: string) => ["-c", kv];
  // An agent run searches the web (`spec.web`: live unless the agent or its recipe turned it off), and
  // its MCP server is per server: its whole tool set, whose writes may wait minutes
  // on AI review, approved without asking.
  const web = spec.web ? "live" : "disabled";
  const mcp = [...c("mcp_servers.aidenhq.startup_timeout_sec=20"), ...c(`mcp_servers.aidenhq.tool_timeout_sec=${AGENT_TOOL_TIMEOUT_SEC}`), ...c('mcp_servers.aidenhq.default_tools_approval_mode="approve"')];
  return ["codex", "app-server", ...c('sandbox_mode="danger-full-access"'), ...c('approval_policy="never"'), ...(spec.effort ? c(`model_reasoning_effort="${spec.effort}"`) : []),
    ...c(`web_search="${web}"`), ...c('model_provider="aidenhq"'), ...c(`model_catalog_json=${JSON.stringify(catalog)}`), ...c(`${p}.name="AidenHQ"`), ...c(`${p}.base_url=${JSON.stringify(`${spec.kernelUrl}/api/v1`)}`),
    ...c(`${p}.env_key="AIDENHQ_SANDBOX_TOKEN"`), ...c(`${p}.wire_api="responses"`), ...c(`${p}.stream_max_retries=${NO_RETRIES}`), ...c(`${p}.request_max_retries=${NO_RETRIES}`),
    ...c(`mcp_servers.aidenhq.url=${JSON.stringify(`${spec.kernelUrl}/mcp`)}`), ...c('mcp_servers.aidenhq.bearer_token_env_var="AIDENHQ_SANDBOX_TOKEN"'), ...mcp,
    ...c("shell_environment_policy.ignore_default_excludes=true"), ...[...OFF, ...(spec.toolless ? OWN_TOOLS : [])].flatMap((f) => c(`features.${f}=false`)), ...c(NO_INSTANT_INTERRUPT), ...c("skills.bundled.enabled=false")];
}

// Codex re-sends nothing itself: the gateway owns the retries of a call proven to have run nothing, and a call that may have run
// is never sent again (a second owner would pay twice). A kernel that is down ends the turn, and the runner resumes the thread
// once the listener answers (`runHarness`).
const NO_RETRIES = 0;

// The items that are work done in the box: a command, a file change, a web search.
const WORK_ITEMS = new Set(["commandExecution", "fileChange", "webSearch"]);
// The MCP server that serves the kernel's tool catalog: Codex starts it per thread and reports readiness asynchronously.
const REQUIRED_MCP = "aidenhq";
// A tool the thread's catalog lacks ends the run: the provider says it is not in the conversation, or the pinned registry answers `unsupported call: <name>`, and the next run starts a fresh thread.
const MISSING_TOOL = /does not exist in this conversation|unsupported call: /;
type TurnError = { message?: string; codexErrorInfo?: unknown };
type Turn = { id?: string; status?: string; error?: TurnError | null };
type Item = { id?: string; type?: string; status?: string; aggregatedOutput?: string | null; exitCode?: number | null; durationMs?: number | null; call_id?: string; text?: string; command?: string; server?: string; tool?: string; arguments?: unknown; query?: string; changes?: { path?: string }[]; content?: { text?: string }[]; error?: unknown; output?: unknown };
export type Message = { id?: number; method?: string; result?: unknown; error?: { message?: string; codexErrorInfo?: unknown; data?: unknown }; params?: { turn?: Turn; error?: unknown; willRetry?: boolean; item?: Item; itemId?: string; delta?: unknown; threadId?: string | null; name?: string; status?: string; failureReason?: string | null } };
// A running command's output is a sign of life at most this often (the judge reads minutes, not lines).
const BUSY_EVERY_MS = 60_000;
// The items that are tool calls.
const CALLS = new Set(["commandExecution", "mcpToolCall", "webSearch", "fileChange"]);
const labelOf = (item: Item): string =>
  item.type === "commandExecution" ? `Running ${clip(item.command, 120)}`
  : item.type === "mcpToolCall" ? withArg(`${item.server} · ${item.tool}`, item.arguments)
  : item.type === "webSearch" ? `Searching the web: ${clip(item.query, 120)}`
  : `Editing ${clip((item.changes ?? []).map((c) => c.path).join(", ") || "files", 120)}`;
// Ended in a way that is progress: a command that ran to its end (whatever its exit), an MCP call or an edit that succeeded, a search.
const finished = (item: Item) => item.type === "webSearch" || (item.type === "commandExecution" ? item.status === "completed" || item.status === "failed" : item.status === "completed");

/**
 * The liveness facts of Codex's app-server messages (0.166.0's protocol, `codex app-server generate-ts`): a tool call that ended as
 * progress is a step, as is an agent message; output from a command or MCP tool that has run a minute and still runs is `busy`, at
 * most once a minute per call. A start, and a call that failed or was declined, are none.
 */
export function codexFacts(now: () => number = Date.now) {
  const running = new Map<string, string>();
  const lastBusy = new Map<string, number>();
  return {
    read(m: Message): ProgressFact[] {
      const item = m.params?.item;
      if (m.method === "item/started" && item?.id && CALLS.has(item.type ?? "")) {
        running.set(item.id, labelOf(item));
        // A call's output is a sign of life only once it has run a while: a quick command's output says nothing its end won't.
        lastBusy.set(item.id, now());
      }
      if (m.method === "item/completed" && item) {
        if (item.type === "agentMessage" && item.text?.trim()) return [{ line: `Said: ${clip(item.text, 120)}`, step: true }];
        if (!CALLS.has(item.type ?? "")) return [];
        if (item.id) {
          running.delete(item.id);
          lastBusy.delete(item.id);
        }
        if (!finished(item)) return [];
        const line = labelOf(item);
        return [{ line, step: true, ...(item.type === "commandExecution" ? { same: sameOf(item.command, item.exitCode, item.aggregatedOutput) } : {}) }];
      }
      const id = m.params?.itemId;
      if ((m.method === "item/commandExecution/outputDelta" || m.method === "item/mcpToolCall/progress") && id) {
        const t = now();
        if (t - (lastBusy.get(id) ?? -Infinity) < BUSY_EVERY_MS) return [];
        lastBusy.set(id, t);
        return [{ line: running.get(id) ?? "a running call", busy: true }];
      }
      return [];
    },
  };
}

/** The slowest commands a run kept in its result, so a long run can be attributed after its box is purged. */
// A cut in the middle of an emoji leaves half a pair, which Postgres refuses in jsonb.
const wellFormed = (s: string) => s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
const KEPT_COMMANDS = 20;
type CommandTime = { cmd: string; at: string; ms: number; exit: number | null };
/** Each shell command's start, duration and exit from the app-server's item events, the slowest kept. */
export function commandTimes(now: () => number = Date.now) {
  const began = new Map<string, { at: number; cmd: string }>();
  const kept: CommandTime[] = [];
  return {
    read(m: Message) {
      const item = m.params?.item;
      if (item?.type !== "commandExecution" || !item.id) return;
      if (m.method === "item/started") began.set(item.id, { at: now(), cmd: wellFormed(clip(item.command, 200)) });
      if (m.method !== "item/completed") return;
      const start = began.get(item.id);
      began.delete(item.id);
      const raw = item.durationMs ?? (start === undefined ? undefined : now() - start.at);
      const ms = raw === undefined ? undefined : Math.max(0, raw);
      if (ms === undefined) return;
      kept.push({ cmd: wellFormed(clip(item.command, 200)), at: new Date(now() - ms).toISOString(), ms: Math.round(ms), exit: item.exitCode ?? null });
      kept.sort((a, b) => b.ms - a.ms).splice(KEPT_COMMANDS);
    },
    // A command still running when the run ended (a timeout's, the longest of all) counts for what it ran so far, with no exit.
    slowest: () => [...kept, ...[...began.values()].map((c) => ({ cmd: c.cmd, at: new Date(c.at).toISOString(), ms: Math.max(0, now() - c.at), exit: null }))].sort((a, b) => b.ms - a.ms).slice(0, KEPT_COMMANDS),
  };
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((ok) => (signal.aborted ? ok() : (signal.addEventListener("abort", () => ok(), { once: true }), void setTimeout(ok, ms))));
// A function-call output's body: 0.166.0 serializes it directly as a string or content items, and an older build wrapped it in `{ success, body }`, whose `success` is never serialized.
const ContentItem = z.looseObject({ text: z.string().optional() });
const OutputBody = z.union([z.string(), z.array(ContentItem), z.looseObject({ body: z.union([z.string(), z.array(ContentItem)]).optional() })]);
const outputText = (output: unknown): string | undefined => {
  const out = OutputBody.safeParse(output);
  if (!out.success) return undefined;
  const body = typeof out.data === "object" && !Array.isArray(out.data) ? out.data.body : out.data;
  return typeof body === "string" ? body : body?.map((c) => c.text ?? "").join("\n");
};

/** Codex's own non-dispatched answer carries an empty call id, while a tool's output carries the model's: text a tool returned can't be mistaken for the registry's miss. */
const REFUSED_CALL = /^unsupported call: \S+$/;
const refusedOutput = (item: Item | undefined): string | undefined => {
  if (item?.type !== "function_call_output" || item.call_id) return undefined;
  const said = outputText(item.output)?.trim();
  return said !== undefined && REFUSED_CALL.test(said) ? said.slice(0, 500) : undefined;
};

const errorMessage = (e: unknown): string | undefined =>
  typeof e === "string" ? e : typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : undefined;

/** The message of Codex's refusal: a tool absent from the thread's catalog is never text the run merely read. */
const missingTool = (m: Message): string | undefined => {
  const errors = [m.error, m.params?.error, m.params?.turn?.error, m.params?.item?.error];
  for (const e of errors) {
    const said = errorMessage(e);
    if (said !== undefined && MISSING_TOOL.test(said)) return said.slice(0, 500);
  }
  return refusedOutput(m.params?.item);
};

/** Whether Codex's error payload or RPC rejection says the model's context window is exhausted, by its structured code or its message. */
const overflowError = (e: unknown): boolean => {
  if (typeof e === "string") return contextOverflow(e);
  if (typeof e !== "object" || e === null) return false;
  if ("codexErrorInfo" in e && e.codexErrorInfo !== undefined) {
    const info = typeof e.codexErrorInfo === "string" ? e.codexErrorInfo : JSON.stringify(e.codexErrorInfo) ?? "";
    if (contextOverflow(info)) return true;
  }
  if ("message" in e && typeof e.message === "string" && contextOverflow(e.message)) return true;
  return "data" in e && overflowError(e.data);
};
const overflowText = (final: string, overflow: boolean): string =>
  overflow && !contextOverflow(final) ? `context window exceeded${final ? `: ${final}` : ""}` : final;
// A response cut off at the model's output-token limit leaves the thread unusable; unlike context-window exhaustion its reason
// is output length, so `contextOverflow` does not match it.
const MAX_OUTPUT_TOKENS = /Incomplete response returned,\s*reason:\s*max_output_tokens/i;
const maxOutputTokensError = (e: unknown): boolean => {
  if (typeof e === "string") return MAX_OUTPUT_TOKENS.test(e);
  if (typeof e !== "object" || e === null) return false;
  if ("message" in e && typeof e.message === "string" && MAX_OUTPUT_TOKENS.test(e.message)) return true;
  return "data" in e && maxOutputTokensError(e.data);
};

export const codex: Harness = {
  name: "codex",
  async run(spec: SessionSpec, o: HarnessOpts): Promise<HarnessResult> {
    const env = { ...process.env, CODEX_HOME: o.stateDir, AIDENHQ_SANDBOX_TOKEN: o.token };
    let said = "";
    // A call began after the last message: Codex ends the turn on the next response, which may hold no message at all.
    let interim = false;
    let failure = "";
    let failureTerminal = false;
    let failureOverflow = false;
    let failureNonResumable = false;
    let steps = 0;
    let seq = 0;
    let turnId = "";
    let ownThread = o.resume ?? "";
    const step = o.step ?? o.progress;
    const facts = codexFacts();
    const timed = commandTimes();
    // A run that failed or timed out is the one worth attributing: every end carries what its commands took.
    const withTimes = (r: HarnessResult): HarnessResult => ({ ...r, commands: timed.slowest() });
    // Comments handed to the turn and not yet read, and the acknowledgements in flight (a comment is read once its user message starts).
    const unread: { id: string; text: string }[] = [];
    let acks: Promise<void> = Promise.resolve();
    const read = (content: { text?: string }[] | undefined) => {
      const ids: string[] = [];
      for (const c of content ?? []) {
        const i = unread.findIndex((x) => x.text === c.text);
        const [got] = i < 0 ? [] : unread.splice(i, 1);
        if (got) ids.push(got.id);
      }
      const inbox = o.inbox;
      if (!ids.length || !inbox) return;
      step(ids.length > 1 ? `Reading ${ids.length} new comments` : "Reading a new comment");
      toAck.push(...ids);
      acks = acks.then(flush);
    };
    // The kernel keeps what was acknowledged; one it could not be told stays queued and goes with the next, and again as the turn ends.
    const toAck: string[] = [];
    const flush = async () => {
      const inbox = o.inbox;
      const ids = toAck.splice(0);
      if (!ids.length || !inbox) return;
      try {
        await inbox.read(ids);
      } catch (e) {
        toAck.unshift(...ids);
        o.progress(`a comment's acknowledgement failed: ${e instanceof Error ? e.message : e}`);
      }
    };
    const calls = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
    let turnDone: (t: Turn) => void = () => {};
    const turn = new Promise<Turn>((r) => (turnDone = r));
    let gone: string | null = null;
    let missing: string | null = null;
    // Codex reports each thread's MCP startup asynchronously; a thread-wide (null threadId) status is the older scope and exact-thread state wins.
    const mcp = new Map<string, NonNullable<Message["params"]>>();
    let mcpWait: { thread: string; ok: () => void; no: (e: Error) => void } | null = null;
    let mcpFailure: { threadId: string | null; message: string } | null = null;
    let mcpActive = true;
    let mcpWaiting = false;
    let preTurn = true;
    const mcpFailed = (p: NonNullable<Message["params"]>) => {
      const detail = [errorMessage(p.error), p.failureReason].filter((x): x is string => typeof x === "string" && x.length > 0).join("; ");
      return `the ${REQUIRED_MCP} MCP server ${p.status === "cancelled" ? "was cancelled" : "failed"}${detail ? `: ${detail}` : ""}`;
    };
    const settleMcp = (error?: string) => {
      const w = mcpWait;
      if (!w) return;
      mcpWait = null;
      if (error === undefined) w.ok();
      else w.no(new Error(error));
    };
    const mcpOutcome = (thread: string): { ok: true } | { ok: false; error: string } | undefined => {
      const state = mcp.get(thread) ?? mcp.get("");
      if (state?.status === "ready") return { ok: true };
      if (state?.status === "failed" || state?.status === "cancelled") return { ok: false, error: mcpFailed(state) };
      return undefined;
    };
    const recordMcp = (p: NonNullable<Message["params"]>) => {
      if (p.name !== REQUIRED_MCP) return;
      const key = p.threadId ?? "";
      mcp.set(key, p);
      if (!mcpWait || (key !== "" && key !== mcpWait.thread)) return;
      const outcome = mcpOutcome(mcpWait.thread);
      if (outcome) settleMcp(outcome.ok ? undefined : outcome.error);
    };
    const waitMcpReady = (thread: string) =>
      new Promise<void>((ok, no) => {
        if (gone) return no(new Error(gone));
        const failure = mcpFailure && (mcpFailure.threadId === null || mcpFailure.threadId === thread) ? mcpFailure.message : undefined;
        if (failure !== undefined) return no(new Error(failure));
        const outcome = mcpOutcome(thread);
        if (outcome?.ok === true) return ok();
        if (outcome) return no(new Error(outcome.error));
        mcpWait = { thread, ok, no };
      });
    // Every call is answered, rejected when the app-server exits or breaks its pipe: the runner always reaches result.json.
    const lost = (why: string) => {
      gone ??= why;
      for (const c of calls.values()) c.no(new Error(why));
      calls.clear();
      if (mcpWait) settleMcp(why);
    };
    const shipped = shippedCatalog();
    const catalog = join(o.stateDir, "models.json");
    const tmp = `${catalog}.tmp`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, sessionCatalog(shipped, spec.models, Boolean(spec.toolless)), { flag: "wx" });
    renameSync(tmp, catalog);
    const proc = startProcess(codexArgv(spec, catalog), {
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
        if (m.method === "mcpServer/startupStatus/updated") {
          recordMcp(m.params ?? {});
          return;
        }
        // Codex delivers subagent threads' notifications on the same connection: their finished commands, edits, searches
        // and running-call output still count as progress, but only the run's own thread drives its turn and message.
        const tid = m.params?.threadId;
        const child = m.id === undefined && ownThread !== "" && typeof tid === "string" && tid !== ownThread;
        const refused = child ? undefined : missingTool(m);
        if (!missing && refused !== undefined) {
          missing = refused;
          forgetSession(o.stateDir);
          turnDone({ status: "failed", error: { message: missing } });
          lost(missing);
          return;
        }
        if (m.method === "item/started" && WORK_ITEMS.has(m.params?.item?.type ?? "")) steps++;
        timed.read(m);
        if (!child || m.params?.item?.type !== "agentMessage") report(o, facts.read(m));
        if (child) return;
        if (m.id !== undefined && m.method) {
          proc.child.stdin?.write(`${JSON.stringify({ id: m.id, error: { code: -32601, message: "not supported" } })}\n`);
        } else if (m.id !== undefined) {
          const c = calls.get(m.id);
          calls.delete(m.id);
          if (m.error) c?.no(new Error(overflowText(m.error.message ?? JSON.stringify(m.error), overflowError(m.error))));
          else c?.ok(m.result);
        } else if (m.method === "turn/started" && m.params?.turn?.id) turnId ||= m.params.turn.id;
        else if (m.method === "turn/completed" && m.params?.turn) turnDone(m.params.turn);
        else if (m.method === "error" && m.params?.error) {
          failure = JSON.stringify(m.params.error).slice(0, 500);
          failureTerminal ||= m.params.willRetry !== true;
          failureOverflow = m.params.willRetry !== true && overflowError(m.params.error);
          failureNonResumable = m.params.willRetry !== true && maxOutputTokensError(m.params.error);
          if (mcpActive && m.params.willRetry !== true) {
            const why = errorMessage(m.params.error) ?? failure;
            mcpFailure = { threadId: m.params.threadId ?? null, message: why };
            if (mcpWait && (mcpFailure.threadId === null || mcpFailure.threadId === mcpWait.thread)) settleMcp(why);
          }
        }
        else if (m.method === "item/started" && m.params?.item?.type === "userMessage") read(m.params.item.content);
        else if (m.method === "item/completed" && m.params?.item?.type === "agentMessage" && m.params.item.text?.trim()) [said, interim] = [m.params.item.text.trim(), false];
        else if (m.method === "item/started" && (CALLS.has(m.params?.item?.type ?? "") || m.params?.item?.type === "collabAgentToolCall")) interim = said !== "";
        else if (m.method === "item/agentMessage/delta" && typeof m.params?.delta === "string" && m.params.delta) o.delta?.(m.params.delta);
      },
    });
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
    // A failure that leaves the thread unusable drops it, so the next attempt (or the agent's retry) starts fresh.
    const failed = (final: string, overflow: boolean, nonResumable = false): HarnessResult => {
      if (overflow || nonResumable) {
        forgetSession(o.stateDir);
        return withTimes({
          exit: "failed", final: overflow ? overflowText(final, true) : final, session: null, steps,
          ...(overflow ? { contextOverflow: true as const } : { nonResumable: true as const }),
        });
      }
      return withTimes({ exit: "failed", final, session, steps });
    };
    const end = proc.exited.then((code) => ({ exited: code }));
    const polling = new AbortController();
    try {
      await call("initialize", { clientInfo: { name: "aidenhq", title: "AidenHQ", version: "1" }, capabilities: { experimentalApi: true } });
      proc.child.stdin?.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
      const base = { cwd: o.workdir, approvalPolicy: "never", sandbox: "danger-full-access", model: spec.model };
      // The registry's miss arrives only as a raw Response item, which 0.166.0 emits only when `thread/start` opts in (`thread/resume` has no such field, so its miss is the provider error below).
      const started = await call(o.resume ? "thread/resume" : "thread/start", o.resume ? { ...base, threadId: o.resume, excludeTurns: true } : { ...base, experimentalRawEvents: true });
      const id = threadId(started);
      ownThread = id;
      // Codex starts the thread's MCP servers asynchronously: a turn started first would see no kernel tools.
      mcpWaiting = true;
      await waitMcpReady(id);
      mcpWaiting = false;
      mcpActive = false;
      preTurn = false;
      session = id;
      saveSession(o.stateDir, id);
      const begun = await call("turn/start", { threadId: id, input: [{ type: "text", text: o.prompt, text_elements: [] }] });
      turnId ||= turnIdOf(begun);
      // A comment that arrives while the turn runs steers it: a refused steer (the turn just ended) waits for the next run.
      void steering(id);
      const result = await Promise.race([turn, end]);
      if (missing) return withTimes({ exit: "failed", final: missing, session: null });
      if ("exited" in result) {
        if (proc.timedOut()) return withTimes({ exit: "timeout", final: said, session });
        return failed(failure || `codex app-server exited (${result.exited})`, failureOverflow, failureNonResumable);
      }
      if (result.status === "completed") return withTimes({ exit: "done", final: said, session, steps, ...(interim ? { interim: true as const } : {}) });
      // No error and no terminal failure notification: Codex cancelled the turn and saved its thread, so the kernel resumes the item.
      if (result.status === "interrupted" && !result.error && !failureTerminal) return withTimes({ exit: "failed", final: "the turn ended interrupted", session, steps, interrupted: true });
      return failed(
        result.error?.message || failure || `the turn ended ${result.status}`,
        overflowError(result.error) || failureOverflow,
        maxOutputTokensError(result.error) || failureNonResumable,
      );
    } catch (e) {
      if (proc.timedOut()) return withTimes({ exit: "timeout", final: mcpWaiting ? `the ${REQUIRED_MCP} MCP server did not become ready before the deadline` : said, session });
      if (missing) return withTimes({ exit: "failed", final: missing, session: null });
      const why = e instanceof Error ? e.message : String(e);
      const result = failed(why, contextOverflow(why), MAX_OUTPUT_TOKENS.test(why));
      return preTurn ? { ...result, preTurn: true as const } : result;
    } finally {
      polling.abort();
      // What the turn read before it ended is acknowledged first: the run's finish counts those comments as answered.
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      const settled = (async () => {
        await acks;
        for (let tries = 0; tries < 3 && toAck.length; tries++) {
          await sleep(1000, new AbortController().signal);
          await flush();
        }
      })();
      await Promise.race([settled, new Promise<void>((ok) => (giveUp = setTimeout(ok, 30_000)))]);
      clearTimeout(giveUp);
      proc.child.stdin?.end();
      killGroup(proc.child.pid, "SIGTERM");
    }

    // The inbox is polled until the turn ends. A comment already handed to the turn is not handed again; a poll that fails never fails the run.
    async function steering(thread: string) {
      const inbox = o.inbox;
      if (!inbox) return;
      const sent = new Set<string>();
      while (!polling.signal.aborted && !gone) {
        let got: { id: string; text: string }[];
        try {
          got = await inbox.poll(AbortSignal.any([polling.signal, o.abort]));
        } catch {
          // ignore: the kernel may be restarting; the next poll asks again
          await sleep(2000, polling.signal);
          continue;
        }
        const fresh = got.filter((c) => !sent.has(c.id));
        if (!fresh.length || !turnId) {
          if (got.length) await sleep(1000, polling.signal);
          continue;
        }
        for (const c of fresh) sent.add(c.id);
        unread.push(...fresh);
        try {
          await call("turn/steer", { threadId: thread, expectedTurnId: turnId, input: fresh.map((c) => ({ type: "text", text: c.text, text_elements: [] })) });
        } catch {
          // ignore: Codex refused (the turn just ended or can't be steered): these stay owed to the next run
          for (const c of fresh) {
            sent.delete(c.id);
            const i = unread.findIndex((x) => x.id === c.id);
            if (i >= 0) unread.splice(i, 1);
          }
          await sleep(1000, polling.signal);
        }
      }
    }
  },
};

function turnIdOf(r: unknown): string {
  return typeof r === "object" && r !== null && "turn" in r && typeof r.turn === "object" && r.turn !== null && "id" in r.turn && typeof r.turn.id === "string" ? r.turn.id : "";
}

function threadId(r: unknown): string {
  if (typeof r === "object" && r !== null && "thread" in r && typeof r.thread === "object" && r.thread !== null && "id" in r.thread && typeof r.thread.id === "string") return r.thread.id;
  throw new Error("codex returned no thread id");
}
