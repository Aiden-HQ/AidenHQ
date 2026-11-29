// The one model reader every first-party caller uses: the Responses format, streamed, through the model gateway (or, for the
// evals only, OpenRouter's own /api/v1/responses). Each call sends the full history (`store: false`, never a
// previous_response_id), so it works on every provider; reasoning items come back as they were and go up again unchanged.
// respondLoop runs function tools until the model answers without one. Errors are typed by kind (errorKind below):
// a plan limit (`quota`) is never retried here. Only types come from provider.ts, so every package's build takes it.
import type { ErrorKind, Usage } from "./provider.ts";

const ERROR_KINDS: readonly ErrorKind[] = ["quota", "auth", "ineligible", "unsupported", "unavailable"];
/**
 * A vendor's error code (or the gateway's own `type`, which is the kind itself) → its kind; undefined for any other code.
 * The one table: adapters classify with it, the Responses reader types errors with it.
 */
export function errorKind(code: string): ErrorKind | undefined {
  if ((ERROR_KINDS as string[]).includes(code)) return code as ErrorKind;
  return VENDOR_CODES[code];
}
const VENDOR_CODES: Record<string, ErrorKind> = {
  subscription_sharing_usage_limit_exceeded: "quota",
  subscription_sharing_user_not_eligible: "ineligible",
  subscription_sharing_unsupported_capability: "unsupported",
  subscription_sharing_usage_unavailable: "unavailable",
  subscription_sharing_user_unavailable: "unavailable",
  subscription_sharing_invalid_user: "auth",
};

/** An input or output item, as the Responses format has it (reasoning items kept as they came). */
export type Item = Record<string, unknown>;
export type FnTool = { name: string; description: string; parameters: object; run(a: Record<string, unknown>): string | Promise<string> };
export type RespondOpts = {
  /** The API base (`…/api/v1`): the call goes to `<url>/responses`. */
  url: string; headers: Record<string, string>; model: string; effort?: string; instructions?: string;
  input: Item[]; tools?: FnTool[]; schema?: { name: string; schema: object }; images?: string[]; maxOutputTokens?: number;
  signal?: AbortSignal; timeoutMs?: number; fetchFn?: typeof fetch;
  /** Only for callers that go straight to OpenRouter (the evals): `unavailable`, 5xx and a plain 429 rate limit are tried again, never a typed `quota`. */
  retry?: boolean;
  onText?(text: string): void;
};
export type RespondResult = { text: string; calls: { id: string; name: string; arguments: string }[]; output: Item[]; usage: Usage; model: string;
  /** Why the provider cut the answer off (its output limit, a content filter): the text is partial, never a finished answer. */
  incomplete?: string };

export class ModelError extends Error {
  kind: ErrorKind | "cap" | "other";
  status: number;
  /** The request field the provider blamed, when it named one (a rejected shared field fails every caller, not only this input). */
  param?: string;
  constructor(kind: ModelError["kind"], status: number, message: string, param?: string) {
    super(message);
    this.kind = kind;
    this.status = status;
    if (param) this.param = param;
  }
}

const RETRY_MS = [1000, 3000, 9000];

/** A gateway or vendor error body (`{error: {type, code, message}}`), or an SSE error event → its ModelError. */
function errorOf(status: number, j: unknown, fallback: string): ModelError {
  const e = (j && typeof j === "object" ? ((j as { error?: unknown; response?: { error?: unknown } }).error ?? (j as { response?: { error?: unknown } }).response?.error ?? j) : {}) as { type?: unknown; code?: unknown; message?: unknown; param?: unknown };
  // A streamed failure arrives on an HTTP 200: its own error code (or type) names an overload, rate limit or vendor fault,
  // which is `unavailable`, so `retry` tries it like a 5xx. A definite answer (a refusal, a bad request) stays `other`.
  const TRANSIENT = new Set(["server_error", "api_error", "overloaded_error", "rate_limit_error", "rate_limit_exceeded", "timeout"]);
  const codes = [e.type, e.code].map((c) => String(c ?? ""));
  if (status < 400 && codes.some((c) => TRANSIENT.has(c))) return new ModelError("unavailable", status, String(e.message ?? fallback).slice(0, 500));
  const kind = codes.map(errorKind).find(Boolean) ?? (codes.includes("cap_reached") ? "cap" : status >= 500 ? "unavailable" : "other");
  return new ModelError(kind, status, String(e.message ?? fallback).slice(0, 500), typeof e.param === "string" ? e.param : undefined);
}

function body(o: RespondOpts) {
  const input = o.images?.length ? [...o.input, { role: "user", content: o.images.map((image_url) => ({ type: "input_image", image_url })) }] : o.input;
  return {
    // Nothing is stored upstream, so a reasoning item comes back encrypted for the next turn to send.
    model: o.model, stream: true, store: false, include: ["reasoning.encrypted_content"], input,
    ...(o.instructions ? { instructions: o.instructions } : {}),
    ...(o.effort ? { reasoning: { effort: o.effort } } : {}),
    ...(o.tools?.length ? { tools: o.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters })) } : {}),
    ...(o.schema ? { text: { format: { type: "json_schema", name: o.schema.name, schema: o.schema.schema, strict: true } } } : {}),
    ...(o.maxOutputTokens ? { max_output_tokens: o.maxOutputTokens } : {}),
  };
}

async function once(o: RespondOpts): Promise<RespondResult> {
  const signal = AbortSignal.any([...(o.signal ? [o.signal] : []), AbortSignal.timeout(o.timeoutMs ?? 600_000)]);
  const res = await (o.fetchFn ?? fetch)(`${o.url.replace(/\/$/, "")}/responses`, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream", ...o.headers }, body: JSON.stringify(body(o)), signal });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let j: unknown;
    try { j = JSON.parse(text); } catch {}
    throw errorOf(res.status, j, `the model call answered ${res.status}`);
  }
  if (!res.body) throw new ModelError("unavailable", res.status, "the model call answered without a body");
  let text = "", model = o.model, done = false, incomplete: string | undefined, buf = "";
  const output: Item[] = [];
  const usage: Usage = { input: 0, cached: 0, output: 0, model };
  const event = (data: string) => {
    if (!data || data === "[DONE]") return;
    let j: { type?: string; delta?: unknown; item?: Item; response?: { model?: unknown; output?: unknown; usage?: Record<string, unknown> }; error?: unknown } & Record<string, unknown>;
    try { j = JSON.parse(data); } catch { return; }
    if (j.type === "response.output_text.delta" && typeof j.delta === "string") { text += j.delta; o.onText?.(j.delta); return; }
    if (j.type === "response.output_item.done" && j.item) { output.push(j.item); return; }
    if (j.type === "error" || j.type === "response.failed" || (j.error && !j.type)) throw errorOf(res.status, j, "the model call failed");
    if (j.type === "response.completed" || j.type === "response.incomplete") {
      const r = (j.response ?? {}) as { model?: unknown; output?: unknown; usage?: Record<string, unknown>; status?: unknown; incomplete_details?: { reason?: unknown } };
      if (typeof r.model === "string") model = r.model;
      // `response.incomplete` (or a `completed` event whose response says `status: "incomplete"`): the provider stopped short of
      // an answer (an output limit, a filter). The text is partial, so callers must label or retry it, never report it as the answer.
      if (j.type === "response.incomplete" || r.status === "incomplete") {
        const why = r.incomplete_details?.reason;
        incomplete = typeof why === "string" && why ? why : "the answer was cut off";
      }
      // A stream that never sent output_item.done events still carries the whole output here.
      if (!output.length && Array.isArray(r.output)) output.push(...(r.output as Item[]));
      const u = r.usage ?? {};
      const cached = Number((u.input_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens ?? 0) || 0;
      Object.assign(usage, { input: Math.max(0, (Number(u.input_tokens) || 0) - cached), cached, output: Number(u.output_tokens) || 0, model, ...(typeof u.cost === "number" ? { costUsd: u.cost } : {}) });
      done = true;
    }
  };
  const dec = new TextDecoder();
  const reader = res.body.getReader();
  // Read to the response's terminal event (a stream left open after it is not waited on), then let go of the body.
  try {
    for (;;) {
      const r = await reader.read();
      buf += r.done ? dec.decode() : dec.decode(r.value, { stream: true });
      const events = buf.split(/\r?\n\r?\n/);
      buf = r.done ? "" : events.pop()!;
      for (const ev of events) event(ev.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(l[5] === " " ? 6 : 5)).join("\n"));
      if (r.done || done) break;
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (!done) throw new ModelError("unavailable", res.status, "the model's stream ended before the response completed");
  if (!text) text = output.flatMap((i) => (i.type === "message" && Array.isArray(i.content) ? (i.content as { type?: string; text?: string }[]).filter((c) => c.type === "output_text").map((c) => c.text ?? "") : [])).join("");
  const calls = output.filter((i) => i.type === "function_call").map((i) => ({ id: String(i.call_id ?? i.id ?? ""), name: String(i.name ?? ""), arguments: String(i.arguments ?? "{}") }));
  return { text, calls, output, usage, model, ...(incomplete ? { incomplete } : {}) };
}

/** One model call: streamed, `store: false`, the whole history in `input`. */
export async function respond(o: RespondOpts): Promise<RespondResult> {
  for (let n = 0; ; n++) {
    try {
      return await once(o);
    } catch (e) {
      // A ModelError is the model's answer; anything else is the transport's (a reset, a timeout).
      const passing = e instanceof ModelError ? e.kind === "unavailable" || e.status >= 500 || (e.kind === "other" && e.status === 429) : true;
      const again = o.retry && passing && n < RETRY_MS.length && !o.signal?.aborted;
      if (!again) throw e;
      await new Promise((r) => setTimeout(r, RETRY_MS[n]));
    }
  }
}

/** Calls the model, runs the function tools it asks for, and calls it again with their results, until it answers without one. */
export async function respondLoop(o: RespondOpts & { maxTurns: number }): Promise<RespondResult & { turns: number }> {
  let input = [...o.input];
  const total: Usage = { input: 0, cached: 0, output: 0, model: o.model };
  for (let turn = 1; ; turn++) {
    const r = await respond({ ...o, input });
    Object.assign(total, { input: total.input + r.usage.input, cached: total.cached + r.usage.cached, output: total.output + r.usage.output, model: r.model });
    if (r.usage.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + r.usage.costUsd;
    // A cut-off answer ends the loop: its tool calls may be truncated too, and more turns can't un-cut it.
    if (r.incomplete) return { ...r, usage: total, turns: turn };
    if (!r.calls.length || !o.tools?.length) return { ...r, usage: total, turns: turn };
    if (turn >= o.maxTurns) throw new ModelError("other", 200, `max_turns: the model asked for more than ${o.maxTurns} rounds of tool calls`);
    const results: Item[] = [];
    for (const c of r.calls) {
      const tool = o.tools.find((t) => t.name === c.name);
      let out: string;
      if (!tool) out = `no tool ${c.name}`;
      else {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(c.arguments || "{}"); } catch { out = "the arguments weren't JSON"; results.push({ type: "function_call_output", call_id: c.id, output: out }); continue; }
        try { out = await tool.run(args); } catch (e) { out = `the tool failed: ${(e as Error).message}`; }
      }
      results.push({ type: "function_call_output", call_id: c.id, output: out });
    }
    input = [...input, ...r.output, ...results];
  }
}
