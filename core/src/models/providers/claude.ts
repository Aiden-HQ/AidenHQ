import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { z } from "zod";
import { ModelErrorKind, type CatalogModel, type Classified, type Log, type Picks, type Provider, type RequestBody, type SecretPort } from "../types.ts";
import { SYSTEM, envelopeSchema, finalStreamer, outputItems, readAnswer, userContent, type Answer, type Ask, type Block } from "./claude-envelope.ts";

// Trust boundary: the plan login stays inside the claude box; nothing here reads, copies or forwards it.

/** Models Claude Code takes by alias on a plan, at API list prices as the estimate. Never Haiku: it can't drive the envelope. */
const MODELS: CatalogModel[] = [
  { id: "sonnet", in: 2, cachedIn: 0.1, out: 10, output: 32_000 },
  { id: "opus", in: 4, cachedIn: 0.2, out: 20, output: 32_000 },
  { id: "fable", in: 8, cachedIn: 0.2, out: 40, output: 32_000 },
];
export const CLAUDE_PICKS: Picks = {
  default: { model: "sonnet", effort: "medium" },
  checker: { model: "sonnet", effort: "medium" },
  advisor: { model: "opus", effort: "high" },
};
const TERMS = "Runs under your own plan's terms; zero data retention applies only to OpenRouter.";
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const effortOf = (e: unknown) => (e === "minimal" || e === "none" ? "low" : typeof e === "string" && EFFORTS.has(e) ? e : undefined);
/** A process silent (no stream line) this long is cut; no call, its repair included, runs longer than CALL_MS. */
export const STALL_MS = 180_000;
export const CALL_MS = 20 * 60_000;
const BOX_DOWN = /No such container|is not running/i;
const WARM_MAX_MS = 30 * 60_000;

/** Claude Code's own error text for a failed call (never model output) → its kind, by documented prefixes. */
export function kindOf(text: string): ModelErrorKind {
  const t = text.trim();
  if (/^You've hit your (session|weekly|Opus|Sonnet) limit|^You've hit your limit|^You're out of extra usage/.test(t)) return "quota";
  if (/^Request rejected \(429\)|^Server is temporarily limiting requests/.test(t)) return "transient";
  if (/Not logged in|Invalid API key|\/login\b|OAuth token (has )?(expired|revoked)|invalid_grant|authentication_error/i.test(text)) return "auth";
  if (/\bmodel\b.{0,60}\b(not (available|found|supported)|isn't available|invalid)|invalid model/i.test(text)) return "refused";
  return "transient";
}

class ClaudeError extends Error {
  readonly kind: ModelErrorKind;
  readonly resetAt: string | undefined;
  constructor(kind: ModelErrorKind, message: string, resetAt?: string) {
    super(message);
    this.kind = kind;
    this.resetAt = resetAt;
  }
}
type Done = { text: string; structured?: unknown; model: string; input: number; cached: number; output: number; cost: number };
/** An answer that stayed invalid: billed, returned as an incomplete turn. */
class Invalid extends Error {
  readonly done: Done;
  constructor(why: string, done: Done) {
    super(why);
    this.done = done;
  }
}

export type Shape = { model: string; effort?: string; schema?: string; maxOutput: number };
const shapeKey = (s: Shape) => `${s.model}\u0000${s.effort ?? ""}\u0000${s.schema ?? ""}\u0000${s.maxOutput}`;

/** `claude -p` reading one stream-json message: no tools, no MCP, no settings, no session kept; never --bare (it ignores a plan login). */
export function claudeArgv(s: Shape): string[] {
  return [
    "claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence",
    "--system-prompt", SYSTEM, "--model", s.model,
    ...(s.effort ? ["--effort", s.effort] : []),
    ...(s.schema ? ["--json-schema", s.schema] : []),
  ];
}

type Proc = { child: ChildProcessWithoutNullStreams; at: number; exited: boolean; stderr: string; lines: AsyncIterator<string> };
function proc(child: ChildProcessWithoutNullStreams, now: number): Proc {
  const p: Proc = { child, at: now, exited: false, stderr: "", lines: createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]() };
  child.on("exit", () => {
    p.exited = true;
  });
  // A process that can't start reports it on stderr and its exit code; a spawn error must never throw here.
  child.on("error", (e) => {
    p.stderr += e.message;
    p.exited = true;
  });
  child.stdin.on("error", () => undefined);
  child.stderr.on("data", (d) => {
    if (p.stderr.length < 8192) p.stderr += String(d);
  });
  return p;
}

const Line = z.looseObject({
  type: z.string().optional(),
  event: z.looseObject({ type: z.string().optional(), delta: z.looseObject({ type: z.string().optional(), text: z.string().optional(), partial_json: z.string().optional() }).optional() }).optional(),
  message: z.looseObject({ model: z.string().optional() }).optional(),
  rate_limit_info: z.looseObject({ status: z.string().optional(), resetsAt: z.unknown().optional() }).optional(),
});
const Result = z.looseObject({
  subtype: z.string().optional(),
  is_error: z.boolean().optional(),
  result: z.unknown().optional(),
  structured_output: z.unknown().optional(),
  errors: z.array(z.unknown()).optional(),
  total_cost_usd: z.number().optional(),
  usage: z.looseObject({
    input_tokens: z.number().optional(),
    cache_creation_input_tokens: z.number().optional(),
    cache_read_input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
  }).optional(),
});

async function drive(p: Proc, content: Block[], o: { signal: AbortSignal; end: number; stallMs: number; onText?: (t: string) => void; onJson?: (f: string) => void }): Promise<Done> {
  let why = "";
  const kill = () => {
    if (!p.exited) p.child.kill("SIGKILL");
  };
  const cut = (w: string) => () => {
    why ||= w;
    kill();
  };
  o.signal.addEventListener("abort", kill, { once: true });
  let stall = setTimeout(cut("Claude went quiet"), o.stallMs);
  const whole = setTimeout(cut("Claude ran past its time limit"), Math.max(0, o.end - Date.now()));
  try {
    p.child.stdin.end(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
    let model = "";
    let resetAt: string | undefined;
    let result: z.infer<typeof Result> | undefined;
    for (;;) {
      const r = await p.lines.next();
      if (r.done) break;
      clearTimeout(stall);
      stall = setTimeout(cut("Claude went quiet"), o.stallMs);
      let raw: unknown;
      try {
        raw = JSON.parse(String(r.value));
      } catch {
        continue;
      }
      const e = Line.safeParse(raw);
      if (!e.success) continue;
      const d = e.data.event?.type === "content_block_delta" ? e.data.event.delta : undefined;
      if (e.data.type === "stream_event") {
        if (d?.type === "text_delta" && d.text) o.onText?.(d.text);
        else if (d?.type === "input_json_delta" && d.partial_json) o.onJson?.(d.partial_json);
      } else if (e.data.type === "assistant" && e.data.message?.model) model = e.data.message.model;
      else if (e.data.type === "rate_limit_event" && e.data.rate_limit_info?.status === "rejected" && Number(e.data.rate_limit_info.resetsAt) > 0) {
        resetAt = new Date(Number(e.data.rate_limit_info.resetsAt) * 1000).toISOString();
      } else if (e.data.type === "result") {
        const res = Result.safeParse(raw);
        if (res.success) result = res.data;
      }
    }
    if (o.signal.aborted) throw new ClaudeError("transient", "the call was cut off");
    if (why) throw new ClaudeError("transient", why);
    if (!p.exited) await new Promise((ok) => {
      p.child.once("exit", ok);
      setTimeout(ok, 5000).unref();
    });
    if (!result || result.is_error || result.subtype !== "success") {
      // Only Claude Code's own error text: an error result's, its errors list, or stderr (a success result's text is the model's).
      const said = result?.is_error && typeof result.result === "string" && result.result ? result.result : (result?.errors ?? []).map(String).join("; ");
      const text = (said || p.stderr.trim() || `claude exited with ${p.child.exitCode ?? "a signal"}`).slice(0, 1000);
      const kind = kindOf(text);
      throw new ClaudeError(kind, `Claude: ${text}`, kind === "quota" ? resetAt : undefined);
    }
    const u = result.usage ?? {};
    return {
      text: typeof result.result === "string" ? result.result : "",
      structured: result.structured_output,
      model,
      input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      cached: u.cache_read_input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cost: result.total_cost_usd ?? 0,
    };
  } finally {
    clearTimeout(stall);
    clearTimeout(whole);
    o.signal.removeEventListener("abort", kill);
    kill();
  }
}

const ToolDef = z.looseObject({ type: z.string(), name: z.string(), description: z.string().optional(), parameters: z.unknown().optional() });
const Body = z.looseObject({
  model: z.string(),
  instructions: z.string().optional(),
  input: z.array(z.record(z.string(), z.unknown())).optional(),
  tools: z.array(z.unknown()).optional(),
  reasoning: z.looseObject({ effort: z.unknown().optional() }).optional(),
  max_output_tokens: z.number().optional(),
});

export function askOf(body: RequestBody): { ask: Ask; shape: Shape } {
  const b = Body.safeParse(body);
  const model = b.success ? b.data.model : String(body["model"]);
  const m = MODELS.find((x) => x.id === model);
  if (!b.success || !m) throw new ClaudeError("refused", `Claude on a plan runs ${MODELS.map((x) => x.id).join(", ")}, not ${model}`);
  const tools = (b.data.tools ?? []).flatMap((t) => {
    const d = ToolDef.safeParse(t);
    return d.success && d.data.type === "function" ? [{ name: d.data.name, description: d.data.description ?? "", parameters: d.data.parameters }] : [];
  });
  const ask: Ask = { instructions: b.data.instructions ?? "", input: b.data.input ?? [], tools };
  const effort = effortOf(b.data.reasoning?.effort);
  // The output reserved for this call: claude is held to it.
  const asked = b.data.max_output_tokens ?? 0;
  const maxOutput = Number.isInteger(asked) && asked > 0 ? Math.min(asked, m.output) : m.output;
  return { ask, shape: { model, maxOutput, ...(effort ? { effort } : {}), ...(tools.length ? { schema: JSON.stringify(envelopeSchema()) } : {}) } };
}

type ClaudePorts = {
  /** Runs argv in the claude box with env; phase 6's sandbox launcher replaces it behind the same port. */
  spawn(argv: string[], env: Record<string, string>): ChildProcessWithoutNullStreams;
  /** Starts the claude box when it is down. */
  startBox(): Promise<void>;
  log: Log;
  now(): number;
  warm?: boolean;
  stallMs?: number;
};

/** Today's launcher as the `startBox` port. */
export async function startClaudeBox(o: { launcherUrl: string; secret: SecretPort }): Promise<void> {
  const r = await fetch(`${o.launcherUrl}/claude/start`, {
    method: "POST",
    headers: { authorization: `Bearer ${o.secret.secret("launcher_kernel_key") ?? ""}`, "content-type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(120_000),
  });
  if (!r.ok) throw new Error(`the claude box didn't start (${r.status})`);
}

const usageOf = (d: Done) => ({
  input_tokens: d.input + d.cached,
  input_tokens_details: { cached_tokens: d.cached },
  output_tokens: d.output,
  total_tokens: d.input + d.cached + d.output,
  cost: d.cost,
});
const sse = (e: Record<string, unknown>) => `event: ${String(e["type"])}\ndata: ${JSON.stringify(e)}\n\n`;
const failed = (e: ClaudeError) =>
  new Response(JSON.stringify({ error: { code: e.kind, message: e.message, ...(e.resetAt ? { reset_at: e.resetAt } : {}) } }), {
    status: e.kind === "quota" ? 429 : e.kind === "auth" ? 403 : e.kind === "refused" ? 400 : 503,
    headers: { "content-type": "application/json" },
  });
const ErrJson = z.looseObject({ error: z.looseObject({ code: z.string().optional(), message: z.string().optional(), reset_at: z.string().optional() }).optional() });

export function createClaude(o: ClaudePorts): Provider {
  const stallMs = o.stallMs ?? STALL_MS;
  const spawn = (s: Shape) => o.spawn(claudeArgv(s), { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(s.maxOutput) });
  // One warm process per learnt shape; every request still gets its own process, so no context crosses requests.
  let warmShape: Shape | undefined;
  let slot: (Proc & { key: string }) | undefined;
  const drop = () => {
    if (slot && !slot.exited) slot.child.kill("SIGKILL");
    slot = undefined;
  };
  const take = (s: Shape): Proc | undefined => {
    if (!o.warm || !slot) return undefined;
    if (slot.exited || o.now() - slot.at > WARM_MAX_MS) {
      drop();
      return undefined;
    }
    if (slot.key !== shapeKey(s)) return undefined;
    const p = slot;
    slot = undefined;
    return p;
  };
  const fill = () => {
    if (!o.warm || !warmShape || (slot && !slot.exited)) return;
    slot = Object.assign(proc(spawn(warmShape), o.now()), { key: shapeKey(warmShape) });
  };

  async function run(ask: Ask, shape: Shape, signal: AbortSignal, onText: (t: string) => void): Promise<{ ans: Answer; done: Done }> {
    if (o.warm && ask.tools.length && (!warmShape || shapeKey(shape) !== shapeKey(warmShape))) {
      warmShape = shape;
      if (slot && slot.key !== shapeKey(shape)) drop();
    }
    let streamed = false;
    const text = (t: string) => {
      if (t) {
        streamed = true;
        onText(t);
      }
    };
    const end = Date.now() + CALL_MS;
    const once = (content: Block[], p: Proc) => {
      const fin = ask.tools.length ? finalStreamer() : undefined;
      return drive(p, content, { signal, end, stallMs, ...(fin ? { onJson: (f: string) => text(fin(f)) } : { onText: text }) });
    };
    const fresh = async (s: Shape, content: Block[]): Promise<Done> => {
      const p = proc(spawn(s), o.now());
      try {
        return await once(content, p);
      } catch (e) {
        // The launcher stops the box while another provider runs: start it and try once more.
        if (!(e instanceof ClaudeError) || !BOX_DOWN.test(e.message)) throw e;
        await o.startBox();
        return once(content, proc(spawn(s), o.now()));
      }
    };
    const taken = take(shape);
    if (taken) fill();
    let content = userContent(ask);
    const first = taken ? await once(content, taken) : await fresh(shape, content);
    let done = first;
    let ans = readAnswer(ask, first);
    if ("invalid" in ans) {
      // One repair turn within what is left of the reserved output, unless text already went out. Both turns are billed.
      const room = shape.maxOutput - first.output;
      if (streamed || room < 1024) throw new Invalid(`Claude's answer wasn't valid: ${ans.invalid}`, first);
      o.log("claude: invalid envelope, one repair turn", { why: ans.invalid });
      const [head, ...rest] = content;
      const lead = head?.type === "text" ? head.text : "";
      content = [{ type: "text", text: `${lead}\n\nYour last reply wasn't valid: ${ans.invalid}. Reply again, following <reply>.` }, ...rest];
      let second: Done;
      try {
        second = await fresh({ ...shape, maxOutput: room }, content);
      } catch (e) {
        if (e instanceof ClaudeError && e.kind !== "transient") throw e;
        throw new Invalid(`Claude's repair failed: ${e instanceof Error ? e.message : String(e)}`, first);
      }
      done = { ...second, input: first.input + second.input, cached: first.cached + second.cached, output: first.output + second.output, cost: first.cost + second.cost };
      ans = readAnswer(ask, second);
      if ("invalid" in ans) throw new Invalid(`Claude's answer wasn't valid after one repair: ${ans.invalid}`, done);
    }
    fill();
    return { ans, done: { ...done, model: done.model || shape.model } };
  }

  return {
    id: "claude",
    terms: TERMS,
    boundsOutput: true,
    // Its own stall and call bounds watch the process; the answer opens only at its first output.
    idleMs: CALL_MS,
    picks: () => CLAUDE_PICKS,
    prices: async () => MODELS,
    async send(body, x) {
      let parsed: { ask: Ask; shape: Shape };
      try {
        parsed = askOf(body);
      } catch (e) {
        return failed(e instanceof ClaudeError ? e : new ClaudeError("refused", String(e)));
      }
      const id = `resp_${randomUUID()}`;
      const model = parsed.shape.model;
      const enc = new TextEncoder();
      const cut = new AbortController();
      x.signal.addEventListener("abort", () => cut.abort(), { once: true });
      let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          ctl = c;
        },
        cancel() {
          cut.abort();
        },
      });
      const push = (e: Record<string, unknown>) => {
        try {
          ctl?.enqueue(enc.encode(sse(e)));
        } catch {
          // A closed stream has no one to push to.
        }
      };
      const close = () => {
        try {
          ctl?.close();
        } catch {
          // Already closed.
        }
      };
      // The answer is held until its first output, so a failure before any output is a plain error answer.
      let open: (r: Response) => void = () => undefined;
      const first = new Promise<Response>((ok) => {
        open = ok;
      });
      let opened = false;
      const start = () => {
        if (opened) return;
        opened = true;
        open(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
        push({ type: "response.created", response: { id, model, status: "in_progress", output: [] } });
      };
      const msgId = `msg_${randomUUID()}`;
      let texting = false;
      const textDelta = (delta: string) => {
        start();
        if (!texting) {
          texting = true;
          push({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: msgId, role: "assistant", status: "in_progress", content: [] } });
        }
        push({ type: "response.output_text.delta", item_id: msgId, output_index: 0, content_index: 0, delta });
      };
      run(parsed.ask, parsed.shape, cut.signal, textDelta).then(
        ({ ans, done }) => {
          start();
          const output = outputItems(ans);
          output.forEach((item, i) => {
            if (item["type"] === "message" && texting) item["id"] = msgId;
            push({ type: "response.output_item.done", output_index: i, item });
          });
          push({ type: "response.completed", response: { id, model: done.model, status: "completed", output, usage: usageOf(done) } });
          close();
        },
        (e: unknown) => {
          if (e instanceof Invalid) {
            o.log("claude: invalid answer", { why: e.message.slice(0, 200) });
            start();
            push({ type: "response.incomplete", response: { id, model: e.done.model || model, status: "incomplete", incomplete_details: { reason: "invalid_answer" }, output: [], usage: usageOf(e.done) } });
            close();
            return;
          }
          const err = e instanceof ClaudeError ? e : new ClaudeError("transient", `Claude: ${e instanceof Error ? e.message : String(e)}`);
          if (!opened) {
            opened = true;
            open(failed(err));
            return;
          }
          push({ type: "error", code: err.kind, message: err.message, ...(err.resetAt ? { reset_at: err.resetAt } : {}) });
          close();
        },
      );
      return first;
    },
    classify(_status, text): Classified {
      let raw: unknown = {};
      try {
        raw = JSON.parse(text);
      } catch {
        raw = {};
      }
      const j = ErrJson.safeParse(raw);
      const top = ErrJson.shape.error.unwrap().safeParse(raw);
      const e = (j.success ? j.data.error : undefined) ?? (top.success ? top.data : {});
      const said = e.message ?? text;
      const known = ModelErrorKind.safeParse(e.code);
      const kind = known.success ? known.data : kindOf(said);
      return { kind, message: said.slice(0, 500), ...(e.reset_at ? { resetAt: e.reset_at } : {}) };
    },
    close: drop,
  };
}
