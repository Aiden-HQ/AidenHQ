// Claude as the gateway's provider (kernel/src/gateway/providers.ts Adapter), on the owner's own Claude plan: every call runs
// the unmodified `claude` binary in the claude box (services/computer/standing.ts ClaudeBox), signed in there with the
// owner's login (signin.ts). Nothing here reads, copies or forwards that login, and nothing calls Anthropic's API itself.
// One Responses request becomes one stream-json user message to a tool-free `claude -p` (envelope.ts), whose stream becomes
// a Responses stream: plain text as it arrives, a structured answer (function calls, or the caller's schema) when done.
// Usage and its API-equivalent cost come from claude's own result. Plan limits are claude's documented messages.
import { randomUUID } from "node:crypto";
import type { Adapter, AdapterDeps } from "../../../kernel/src/gateway/providers.ts";
import { ProviderError, STATUS, type CatalogModel, type ErrorKind, type Picks, type Usage } from "../../../kernel/sdk/src/provider.ts";
import { envelopeSchema, outputItems, readAnswer, schemaFor, userContent, finalStreamer, type Answer, type Ask, type Block } from "./envelope.ts";
import { claudeArgv, claudeEnv, createWarm, proc, type Proc, type Shape } from "./warm.ts";

/** The claude box's container (services/computer/lib.ts CLAUDE_BOX). */
export const CLAUDE_BOX = "aidenhq-claude";
/** Where the owner manages the plan's usage (the quota notice links it). */
export const MANAGE_URL = "https://claude.ai/settings/usage";

/** The claude box up, through the launcher (only the kernel's key opens it): the sign-in, and a probe of a login kept while another provider ran. */
export async function startClaudeBox(deps: Pick<AdapterDeps, "env" | "secret">) {
  const r = await fetch(`${deps.env("AIDENHQ_LAUNCHER_URL", "http://10.231.0.1:8199")}/claude/start`, { method: "POST", headers: { authorization: `Bearer ${deps.secret("launcher_kernel_key")}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`the claude box didn't start: ${String(await r.json().then((j: { error?: string }) => j.error, () => r.status)).slice(0, 300)}`);
}
/** Docker's words for a box that isn't up (the launcher stops it while another provider is active). */
const BOX_DOWN = /No such container|is not running/i;

/**
 * The models Claude Code takes by alias on a plan, at the API's list prices as the estimate (USD per million tokens). Never
 * Haiku: it can't drive the envelope's function calls (spike 2026-11-28: 0/3), and any id not listed here is refused.
 */
const MODELS: CatalogModel[] = [
  { id: "sonnet", name: "Claude Sonnet", provider: "anthropic", created: 0, context: 1_000_000, output: 32_000, in: 2, cached_in: 0.1, out: 10, tools: true, reasoning: true },
  { id: "opus", name: "Claude Opus", provider: "anthropic", created: 0, context: 1_000_000, output: 32_000, in: 4, cached_in: 0.2, out: 20, tools: true, reasoning: true },
  { id: "fable", name: "Claude Fable", provider: "anthropic", created: 0, context: 1_000_000, output: 32_000, in: 8, cached_in: 0.2, out: 40, tools: true, reasoning: true },
];
export const PICKS: Picks = {
  default: { model: "sonnet", effort: "medium" },
  checker: { model: "sonnet", effort: "medium" },
  advisor: { model: "opus", effort: "high" },
};
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const effortOf = (e: unknown) => (e === "minimal" || e === "none" ? "low" : typeof e === "string" && EFFORTS.has(e) ? e : undefined);

/**
 * Claude Code's own error or result text for a failed call (never model output) → its kind, by its documented prefixes at
 * the start of the text; anything else passes and is tried again.
 */
export function kindOf(text: string): ErrorKind {
  const t = text.trim();
  if (/^You've hit your (session|weekly|Opus|Sonnet) limit|^You've hit your limit|^You're out of extra usage/.test(t)) return "quota";
  if (/^Request rejected \(429\)|^Server is temporarily limiting requests/.test(t)) return "unavailable";
  if (/Not logged in|Invalid API key|\/login\b|OAuth token (has )?(expired|revoked)|invalid_grant|authentication_error/i.test(text)) return "auth";
  if (/\bmodel\b.{0,60}\b(not (available|found|supported)|isn't available|invalid)|invalid model/i.test(text)) return "unsupported";
  return "unavailable";
}

/** Responses usage, as OpenAI shapes it (Codex refuses a completed response without total_tokens). */
const usageOf = (d: { input: number; cached: number; output: number; cost: number }) => ({ input_tokens: d.input + d.cached, input_tokens_details: { cached_tokens: d.cached }, output_tokens: d.output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: d.input + d.cached + d.output, cost: d.cost });
type Done = { text: string; structured?: unknown; model: string; input: number; cached: number; output: number; cost: number };
/** An answer that stayed invalid after its repair (or had no room for one): what it used is still billed. */
export class Invalid extends Error { done: Done; constructor(why: string, done: Done) { super(why); this.done = done; } }
/** A process that says nothing (no stream line) for this long is cut; no call (its repair included) runs longer than CALL_MS. */
export const STALL_MS = 180_000, CALL_MS = 20 * 60_000;

/** One request to one process: its message written, its stream read to the result. Throws a ProviderError on failure. */
async function drive(p: Proc, content: Block[], o: { signal: AbortSignal; end: number; onText?(t: string): void; onJson?(f: string): void; stallMs?: number }): Promise<Done> {
  let why = "";
  const kill = () => { if (!p.exited) p.child.kill("SIGKILL"); };
  const cut = (w: string) => () => { why ||= w; kill(); };
  o.signal.addEventListener("abort", kill, { once: true });
  // The gateway's own idle cut starts only once the answer opens: until then these bound it.
  let stall = setTimeout(cut("Claude went quiet"), o.stallMs ?? STALL_MS);
  const whole = setTimeout(cut("Claude ran past its time limit"), Math.max(0, o.end - Date.now()));
  try {
    p.child.stdin.end(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
    let model = "", resetAt: string | undefined;
    let result: Record<string, unknown> | undefined;
    for (;;) {
      const r = await p.lines.next();
      if (r.done) break;
      clearTimeout(stall);
      stall = setTimeout(cut("Claude went quiet"), o.stallMs ?? STALL_MS);
      let e: Record<string, any>;
      try { e = JSON.parse(r.value); } catch { continue; }
      if (e.type === "stream_event") {
        const d = e.event?.type === "content_block_delta" ? e.event.delta : undefined;
        if (d?.type === "text_delta" && typeof d.text === "string") o.onText?.(d.text);
        else if (d?.type === "input_json_delta" && typeof d.partial_json === "string") o.onJson?.(d.partial_json);
      } else if (e.type === "assistant" && typeof e.message?.model === "string") model = e.message.model;
      else if (e.type === "rate_limit_event" && e.rate_limit_info?.status === "rejected" && Number(e.rate_limit_info.resetsAt) > 0) resetAt = new Date(Number(e.rate_limit_info.resetsAt) * 1000).toISOString();
      else if (e.type === "result") result = e;
    }
    if (o.signal.aborted) throw new ProviderError("unavailable", "the call was cut off");
    if (why) throw new ProviderError("unavailable", why);
    if (!p.exited) await new Promise((ok) => { p.child.once("exit", ok); setTimeout(ok, 5000).unref(); });
    if (!result || result.is_error || result.subtype !== "success") {
      // Only Claude Code's own error text: an error result's, its errors list, or stderr (a success result's text is the model's).
      const said = result?.is_error && typeof result.result === "string" && result.result ? result.result : Array.isArray(result?.errors) ? (result!.errors as unknown[]).join("; ") : "";
      const why = (said || p.stderr.trim() || `claude exited with ${p.child.exitCode ?? "a signal"}`).slice(0, 1000);
      const kind = kindOf(why);
      throw new ProviderError(kind, `Claude: ${why}`, kind === "quota" && resetAt ? { resetAt } : {});
    }
    const u = (result.usage ?? {}) as Record<string, number>;
    const cached = Number(u.cache_read_input_tokens) || 0;
    return {
      text: typeof result.result === "string" ? result.result : "", structured: result.structured_output, model: model || "",
      input: (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0), cached, output: Number(u.output_tokens) || 0,
      cost: Number(result.total_cost_usd) || 0,
    };
  } finally {
    clearTimeout(stall);
    clearTimeout(whole);
    o.signal.removeEventListener("abort", kill);
    kill();
  }
}

/** A Responses body → what it asks; a form the envelope can't carry (a hosted tool, an unknown model) is `unsupported`. */
export function askOf(body: Record<string, unknown>): { ask: Ask; shape: Shape } {
  const model = String(body.model ?? "");
  if (!MODELS.some((m) => m.id === model)) throw new ProviderError("unsupported", `Claude on a plan runs ${MODELS.map((m) => m.id).join(", ")}, not ${model}`, { param: "model" });
  // Only function tools cross the envelope. Codex also lists hosted and grouped ones (web_search, a `namespace` for its
  // sub-agents, freeform tools): those have nothing behind them here, so the call goes on without them.
  const tools = ((Array.isArray(body.tools) ? body.tools : []) as Record<string, unknown>[]).filter((t) => t.type === "function" && typeof t.name === "string");
  const fmt = ((body.text as { format?: Record<string, unknown> } | undefined)?.format ?? {}) as { type?: string; schema?: object };
  const ask: Ask = {
    instructions: typeof body.instructions === "string" ? body.instructions : "",
    input: typeof body.input === "string" ? [{ role: "user", content: body.input }] : Array.isArray(body.input) ? (body.input as Record<string, unknown>[]) : [],
    tools: tools.map((t) => ({ name: String(t.name), description: typeof t.description === "string" ? t.description : "", parameters: t.parameters })),
    ...(fmt.type === "json_schema" && fmt.schema && typeof fmt.schema === "object" ? { schema: fmt.schema } : {}),
  };
  const schema = schemaFor(ask);
  const effort = effortOf((body.reasoning as { effort?: unknown } | undefined)?.effort);
  // The output the gateway reserved for this call (its spend limits may have lowered it): claude is held to it.
  const asked = Number(body.max_output_tokens), ceiling = MODELS.find((m) => m.id === model)!.output;
  const maxOutput = Number.isInteger(asked) && asked > 0 ? Math.min(asked, ceiling) : ceiling;
  return { ask, shape: { model, maxOutput, ...(effort ? { effort } : {}), ...(schema ? { schema: JSON.stringify(schema) } : {}) } };
}

/** Requests over claude processes: one cold process each, or the warm slot's when it fits. */
export function createRunner(deps: Pick<AdapterDeps, "boxSpawn" | "now" | "log">, o: { warm?: boolean; stallMs?: number } = {}) {
  const spawn = (s: Shape) => deps.boxSpawn(CLAUDE_BOX, claudeArgv(s), claudeEnv(s));
  const warm = o.warm ? createWarm(spawn, deps.now) : undefined;
  // Until a chat request says otherwise: the default pick with functions and no schema of its own.
  warm?.learn({ model: PICKS.default.model, effort: PICKS.default.effort, schema: JSON.stringify(envelopeSchema()), maxOutput: MODELS[0]!.output });
  /** One request: its answer and what it used. `onText` sees a plain-text answer (or an envelope's text final) as it arrives. */
  async function run(ask: Ask, shape: Shape, signal: AbortSignal, onText: (t: string) => void = () => {}) {
    // The owner chat's shape: functions, no schema of its own. The warm slot keeps the last such request's shape.
    if (warm && ask.tools.length && !ask.schema) warm.learn(shape);
    const live = !ask.tools.length && !ask.schema;
    let streamed = false;
    const text = (t: string) => { if (t) { streamed = true; onText(t); } };
    const end = Date.now() + CALL_MS;
    const once = (content: Block[], p: Proc) => {
      const fin = ask.tools.length && !ask.schema ? finalStreamer() : undefined;
      return drive(p, content, { signal, end, ...(o.stallMs ? { stallMs: o.stallMs } : {}), ...(live ? { onText: text } : {}), ...(fin ? { onJson: (f: string) => text(fin(f)) } : {}) });
    };
    const taken = warm?.take(shape);
    // The warm process is this request's now: the slot is filled again at once.
    if (taken) warm!.fill();
    let content = userContent(ask);
    const first = await once(content, taken ?? proc(spawn(shape), deps.now()));
    let done = first, ans = readAnswer(ask, first);
    if ("invalid" in ans) {
      // One repair turn (a fresh process, told what was wrong), within what is left of the call's reserved output, unless text
      // already went out. Whatever happens, both are billed.
      const room = shape.maxOutput - first.output;
      if (streamed || room < 1024) throw new Invalid(`Claude's answer wasn't valid: ${ans.invalid}`, first);
      deps.log("claude: invalid envelope, one repair turn", { why: ans.invalid });
      const [head, ...rest] = content;
      content = [{ type: "text", text: `${(head as { text: string }).text}\n\nYour last reply wasn't valid: ${ans.invalid}. Reply again, following <reply>.` }, ...rest];
      const again = { ...shape, maxOutput: room };
      let second: Done;
      try { second = await once(content, proc(spawn(again), deps.now())); } catch (e) {
        // A plan limit or a lost login is the call's answer; any other failure of the repair keeps the first try billed. The first
        // attempt was billed (Claude returned a result), so its usage rides the refusal: the gateway pauses the provider and settles
        // the spend it already incurred. Retried as a stream failure (unavailable) it stays an all-billed Invalid below.
        if (e instanceof ProviderError && e.kind !== "unavailable") {
          if (first.input || first.cached || first.output || first.cost) e.usage = { input: first.input, cached: first.cached, output: first.output, costUsd: first.cost, model: first.model || shape.model };
          throw e;
        }
        throw new Invalid(`Claude's repair failed: ${(e as Error).message}`, first);
      }
      done = { ...second, input: first.input + second.input, cached: first.cached + second.cached, output: first.output + second.output, cost: first.cost + second.cost };
      ans = readAnswer(ask, second);
      if ("invalid" in ans) throw new Invalid(`Claude's answer wasn't valid after one repair: ${ans.invalid}`, done);
    }
    warm?.fill();
    return { ans: ans as Answer, done: { ...done, model: done.model || shape.model } };
  }
  /** One short call on the route the fleet uses: true, or why not. */
  async function probe(model: string): Promise<true | ProviderError> {
    try {
      const { ans } = await run({ instructions: "", input: [{ role: "user", content: "Reply with the single word OK." }], tools: [] }, { model, effort: "low", maxOutput: 1024 }, AbortSignal.timeout(120_000));
      return ans.text.trim() ? true : new ProviderError("unavailable", "Claude answered with nothing");
    } catch (e) {
      return e instanceof ProviderError ? e : new ProviderError("unavailable", `Claude: ${(e as Error).message}`);
    }
  }
  return { run, probe, warm, close: () => warm?.close() };
}

const sse = (e: Record<string, unknown>) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`;
/** A failure before any output: the gateway classifies its body (`classify` below). */
const failed = (e: ProviderError) => new Response(JSON.stringify({ error: { code: e.kind, message: e.message, ...(e.resetAt ? { reset_at: e.resetAt } : {}), ...(e.param ? { param: e.param } : {}), ...(e.usage ? { usage: e.usage } : {}) } }), { status: e.status, headers: { "content-type": "application/json" } });

export function createAdapter(deps: AdapterDeps): Adapter {
  const runner = createRunner(deps, { warm: true });
  return {
    id: "claude",
    billing: "plan",
    // engine-claude: one turn per job, and a live session (live input, connections as code) for the session profile. A check job
    // is credential-free, so it never gets the plan login: it runs Codex through the gateway, which this adapter serves.
    engine: { default: "claude", session: "claude-session", check: "codex-openrouter" },
    routes: ["responses"],
    concurrency: { max: 3, interactive: 1 },
    manageUrl: MANAGE_URL,
    // Signed in: the account the model step recorded (signin.ts); a login lost since shows as an `auth` failure.
    unready: () => (deps.secret("claude_account") ? undefined : "Claude isn't signed in (the model step)"),
    catalog: async () => MODELS,
    async price(route, ids) {
      if (route !== "responses") return { unavailable: true };
      const missing = ids.filter((id) => !MODELS.some((m) => m.id === id));
      if (missing.length) return { missing };
      return { prices: ids.map((id) => { const m = MODELS.find((x) => x.id === id)!; return { in: m.in, cached_in: m.cached_in ?? m.in, out: m.out, max_output: m.output }; }) };
    },
    suggest: () => PICKS,
    async invoke(route, body, { signal }) {
      let parsed;
      try {
        if (route !== "responses") throw new ProviderError("unsupported", `Claude on a plan serves Responses only, not ${route}`);
        parsed = askOf(body);
      } catch (e) { return failed(e as ProviderError); }
      const id = `resp_${randomUUID()}`, model = parsed.shape.model;
      const enc = new TextEncoder();
      const cut = new AbortController();
      signal.addEventListener("abort", () => cut.abort(), { once: true });
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({ start(c) { ctl = c; }, cancel() { cut.abort(); } });
      const push = (e: Record<string, unknown>) => { try { ctl.enqueue(enc.encode(sse(e))); } catch {} };
      // The answer is held back until its first output (or its failure), so a failure before any output is a plain error answer.
      let open!: (r: Response) => void;
      const first = new Promise<Response>((ok) => { open = ok; });
      let opened = false;
      const start = () => {
        if (opened) return;
        opened = true;
        open(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
        push({ type: "response.created", response: { id, object: "response", model, status: "in_progress", output: [] } });
      };
      // Responses clients (Codex) need each item announced before its deltas and its done, and usage with total_tokens.
      const msgId = `msg_${randomUUID()}`;
      let texting = false;
      const textDelta = (delta: string) => {
        start();
        if (!texting) {
          texting = true;
          push({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: msgId, role: "assistant", status: "in_progress", content: [] } });
          push({ type: "response.content_part.added", item_id: msgId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
        }
        push({ type: "response.output_text.delta", item_id: msgId, output_index: 0, content_index: 0, delta });
      };
      runner.run(parsed.ask, parsed.shape, cut.signal, textDelta).then(({ ans, done }) => {
        start();
        const output = outputItems(ans);
        output.forEach((item, i) => {
          if (item.type === "message" && texting) item.id = msgId;
          else push({ type: "response.output_item.added", output_index: i, item: { ...item, status: "in_progress" } });
          push({ type: "response.output_item.done", output_index: i, item });
        });
        push({ type: "response.completed", response: { id, object: "response", model: done.model, status: "completed", output, usage: usageOf(done) } });
        try { ctl.close(); } catch {}
      }, (e: unknown) => {
        // An answer that stayed invalid: billed and never retried, and a failure to the caller. Its output opens the answer
        // (so the gateway reads it through, not as a refusal before output), the error fails the SDK reader, and the
        // incomplete response after it carries the usage the gateway settles.
        if (e instanceof Invalid) {
          deps.log("claude: invalid answer", { why: e.message.slice(0, 200) });
          start();
          const u = e.done;
          push({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: `msg_${randomUUID()}`, role: "assistant", status: "incomplete", content: [] } });
          push({ type: "error", code: "invalid_answer", message: e.message.slice(0, 500) });
          push({ type: "response.incomplete", response: { id, object: "response", model: u.model || model, status: "incomplete", incomplete_details: { reason: "invalid_answer" }, output: [], usage: usageOf(u) } });
          try { ctl.close(); } catch {}
          return;
        }
        const err = e instanceof ProviderError ? e : new ProviderError("unavailable", `Claude: ${(e as Error).message}`);
        if (!opened) { opened = true; open(failed(err)); return; }
        push({ type: "error", code: err.kind, message: err.message, ...(err.resetAt ? { reset_at: err.resetAt } : {}) });
        try { ctl.close(); } catch {}
      });
      return first;
    },
    classify(_status, text) {
      let e: { code?: unknown; message?: unknown; reset_at?: unknown; param?: unknown; usage?: unknown } = {};
      try { const j = JSON.parse(text) as { error?: typeof e } & typeof e; e = j.error && typeof j.error === "object" ? j.error : j; } catch {}
      const said = typeof e.message === "string" ? e.message : text;
      const kind = typeof e.code === "string" && e.code in STATUS ? (e.code as ErrorKind) : kindOf(said);
      const u = e.usage as Partial<Usage> | undefined;
      const usage = u && typeof u === "object" && typeof u.input === "number" && typeof u.cached === "number" && typeof u.output === "number" && typeof u.costUsd === "number"
        ? { input: u.input, cached: u.cached, output: u.output, costUsd: u.costUsd, model: typeof u.model === "string" ? u.model : "" } : undefined;
      return new ProviderError(kind, said.slice(0, 500), { ...(typeof e.reset_at === "string" ? { resetAt: e.reset_at } : {}), ...(typeof e.param === "string" ? { param: e.param } : {}), ...(usage ? { usage } : {}) });
    },
    // Switching back to a kept login: the launcher stopped the box while another provider ran, so it is started, then probed again.
    async probe(model) {
      const r = await runner.probe(model);
      if (r === true || !BOX_DOWN.test(r.message)) return r;
      try { await startClaudeBox(deps); } catch (e) { return new ProviderError("unavailable", (e as Error).message); }
      return runner.probe(model);
    },
    close: () => runner.close(),
  };
}
