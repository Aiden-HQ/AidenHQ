import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { CLAUDE_MODELS, CLAUDE_OUTPUT_MAX, type ClaudeRun } from "../../../launcher/protocol.ts";
import { ModelErrorKind, type CatalogModel, type Classified, type Log, type Picks, type Provider, type RequestBody } from "../types.ts";
import { finalStreamer, outputItems, readAnswer, userContent, type Answer, type Ask, type Block } from "./claude-envelope.ts";
import { errText } from "../../kinds/index.ts";

// Trust boundary: the plan login stays inside the claude box; nothing here reads, copies or forwards it.

type ClaudeModel = (typeof CLAUDE_MODELS)[number];
/** Models Claude Code takes by alias on a plan, at API list prices as the estimate. */
const MODELS: (CatalogModel & { id: ClaudeModel })[] = [
  { id: "sonnet", in: 2, cachedIn: 0.1, out: 10, output: CLAUDE_OUTPUT_MAX },
  { id: "opus", in: 4, cachedIn: 0.2, out: 20, output: CLAUDE_OUTPUT_MAX },
  { id: "fable", in: 8, cachedIn: 0.2, out: 40, output: CLAUDE_OUTPUT_MAX },
];
export const CLAUDE_PICKS: Picks = {
  default: { model: "sonnet", effort: "medium" },
  checker: { model: "sonnet", effort: "medium" },
  advisor: { model: "opus", effort: "high" },
  vision: { model: "opus", effort: "medium" },
};
const TERMS = "Runs under your own plan's terms; zero data retention applies only to OpenRouter.";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];
const effortOf = (e: unknown): Effort | undefined => (e === "minimal" || e === "none" ? "low" : EFFORTS.find((x) => x === e));
/** A process silent (no stream line) this long is cut; no call runs longer than CALL_MS. */
export const STALL_MS = 180_000;
export const CALL_MS = 20 * 60_000;
/** The run never started: the launcher refused it or wasn't there (claude-box.ts), or its box was gone. */
const NOT_STARTED = /^the launcher (refused the claude run|couldn't be reached)|No such container|is not running/i;
const WARM_MAX_MS = 30 * 60_000;

/** Claude Code's own error text for a failed call (never model output) → its kind, by documented prefixes. */
export function kindOf(text: string): Classified["kind"] {
  const t = text.trim();
  if (/^You've hit your (session|weekly|Opus|Sonnet) limit|^You've hit your limit|^You're out of extra usage/.test(t)) return "quota";
  if (/^Request rejected \(429\)|^Server is temporarily limiting requests/.test(t)) return "transient";
  if (/Not logged in|Invalid API key|\/login\b|OAuth token (has )?(expired|revoked)|invalid_grant|authentication_error/i.test(text)) return "auth";
  if (/\bmodel\b.{0,60}\b(not (available|found|supported)|isn't available|invalid)|invalid model/i.test(text)) return "model_unavailable";
  return "transient";
}

class ClaudeError extends Error {
  readonly kind: ModelErrorKind;
  readonly resetAt: string | undefined;
  /** The run never started, so nothing reached Anthropic. */
  readonly down: boolean;
  constructor(kind: ModelErrorKind, message: string, o: { resetAt?: string | undefined; down?: boolean } = {}) {
    super(message);
    this.kind = kind;
    this.resetAt = o.resetAt;
    this.down = o.down ?? false;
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

/** One `claude -p` call's shape: the launcher builds its arguments (core/launcher/claude.ts). */
type Shape = Extract<ClaudeRun, { op: "call" }>;
const shapeKey = (s: Shape) => `${s.model}\u0000${s.effort ?? ""}\u0000${s.tools}\u0000${s.maxOutput}`;

/** A process in the claude box: what a child process offers, so a local one stands in for the launcher's in tests. */
export interface BoxProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly exitCode: number | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit" | "close", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (e: Error) => void): unknown;
  /** The run started (its box was up, or started first: a new computer image is pulled then). */
  on(event: "spawn", listener: () => void): unknown;
  once(event: "exit", listener: (code: number | null) => void): unknown;
}

type Proc = { child: BoxProcess; at: number; exited: boolean; stderr: string; lines: AsyncIterator<string> };
function proc(child: BoxProcess, now: number): Proc {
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
  child.stderr.on("data", (d: Buffer) => {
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

async function drive(p: Proc, content: Block[], o: { signal: AbortSignal; end: number; stallMs: number; onStart(): void; onText?: (t: string) => void; onJson?: (f: string) => void }): Promise<Done> {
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
        // The model began generating: from here a failure is a started call, never a refusal.
        o.onStart();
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
      // stderr only classifies: its free text is never repeated, as it could echo a credential.
      const kind = kindOf(said || p.stderr);
      const text = (said || `claude failed (${kind}, exit ${p.child.exitCode ?? "signal"})`).slice(0, 1000);
      throw new ClaudeError(kind, `Claude: ${text}`, { resetAt: kind === "quota" ? resetAt : undefined, down: NOT_STARTED.test(p.stderr) });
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
  if (!b.success || !m) throw new ClaudeError("request", `Claude on a plan runs ${MODELS.map((x) => x.id).join(", ")}, not ${model}`);
  // The Claude box answers through the CLI with no hosted search: a search asked of it is refused, never answered from memory.
  if ((b.data.tools ?? []).some((t) => z.looseObject({ type: z.literal("web_search") }).safeParse(t).success)) throw new ClaudeError("request", "Claude on a plan has no web search here: choose OpenRouter or ChatGPT as the model provider for web.search");
  const tools = (b.data.tools ?? []).flatMap((t) => {
    const d = ToolDef.safeParse(t);
    return d.success && d.data.type === "function" ? [{ name: d.data.name, description: d.data.description ?? "", parameters: d.data.parameters }] : [];
  });
  const ask: Ask = { instructions: b.data.instructions ?? "", input: b.data.input ?? [], tools };
  const effort = effortOf(b.data.reasoning?.effort);
  // The output reserved for this call: claude is held to it.
  const asked = b.data.max_output_tokens ?? 0;
  const maxOutput = Number.isInteger(asked) && asked > 0 ? Math.min(asked, m.output) : m.output;
  return { ask, shape: { op: "call", model: m.id, maxOutput, tools: tools.length > 0, ...(effort ? { effort } : {}) } };
}

type ClaudePorts = {
  /** Starts one run in the claude box (the launcher's exec route, claude-box.ts). */
  spawn(run: ClaudeRun): BoxProcess;
  log: Log;
  now(): number;
  warm?: boolean;
  stallMs?: number;
};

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
    status: e.kind === "quota" ? 429 : e.kind === "auth" ? 403 : e.kind === "request" ? 400 : 503,
    headers: { "content-type": "application/json" },
  });
const ErrJson = z.looseObject({ error: z.looseObject({ code: z.string().optional(), message: z.string().optional(), reset_at: z.string().optional() }).optional() });

export function createClaude(o: ClaudePorts): Provider {
  const stallMs = o.stallMs ?? STALL_MS;
  const spawn = (s: Shape) => o.spawn(s);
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

  async function run(ask: Ask, shape: Shape, signal: AbortSignal, on: { start(): void; text(t: string): void }): Promise<{ ans: Answer; done: Done }> {
    if (o.warm && ask.tools.length && (!warmShape || shapeKey(shape) !== shapeKey(warmShape))) {
      warmShape = shape;
      if (slot && slot.key !== shapeKey(shape)) drop();
    }
    const end = Date.now() + CALL_MS;
    const live = () => {
      if (signal.aborted) throw new ClaudeError("transient", "the call was cut off");
    };
    const once = (content: Block[], p: Proc) => {
      const fin = ask.tools.length ? finalStreamer() : undefined;
      return drive(p, content, { signal, end, stallMs, onStart: on.start, ...(fin ? { onJson: (f: string) => on.text(fin(f)) } : { onText: on.text }) });
    };
    live();
    const taken = take(shape);
    if (taken) fill();
    const content = userContent(ask);
    const done = await once(content, taken ?? proc(spawn(shape), o.now()));
    const ans = readAnswer(ask, done);
    // The loop's own corrective call (with its own reservation) answers an invalid envelope.
    if ("invalid" in ans) throw new Invalid(`Claude's answer wasn't valid: ${ans.invalid}`, done);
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
        return failed(e instanceof ClaudeError ? e : new ClaudeError("request", String(e)));
      }
      const id = `resp_${randomUUID()}`;
      const model = parsed.shape.model;
      const enc = new TextEncoder();
      const cut = new AbortController();
      if (x.signal.aborted) cut.abort();
      else x.signal.addEventListener("abort", () => cut.abort(), { once: true });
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
        if (!delta) return;
        start();
        if (!texting) {
          texting = true;
          push({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: msgId, role: "assistant", status: "in_progress", content: [] } });
        }
        push({ type: "response.output_text.delta", item_id: msgId, output_index: 0, content_index: 0, delta });
      };
      run(parsed.ask, parsed.shape, cut.signal, { start, text: textDelta }).then(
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
          const err = e instanceof ClaudeError ? e : new ClaudeError("transient", `Claude: ${errText(e)}`);
          // Only a confirmed refusal (a plan limit, a sign-in, a refused model, a run that never started) answers as one; any
          // other failure may have reached Anthropic, so it fails in-band and the hold stays.
          if (!opened && (err.kind !== "transient" || err.down)) {
            opened = true;
            open(failed(err));
            return;
          }
          start();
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
      const kind = known.success && known.data !== "ambiguous" ? known.data : kindOf(said);
      return { kind, message: said.slice(0, 500), ...(e.reset_at ? { resetAt: e.reset_at } : {}) };
    },
    // A run that finishes after this never fills the slot again until a new shape is learnt.
    close() {
      warmShape = undefined;
      drop();
    },
  };
}
