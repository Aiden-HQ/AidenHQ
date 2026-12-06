import { createParser } from "eventsource-parser";
import { z } from "zod";
import { COLD_PRICE, GENERATION, OPENROUTER, ZDR_ROUTING, type CatalogModel } from "../models/index.ts";
import { chargeChild, releaseChild, settleChild, stampChild, type Limits, type SpendRef, type TrueUp } from "../policy/index.ts";
import type { Store } from "../store/index.ts";

// A box's harness calls, passed through to OpenRouter with ZDR forced and billed as children of the session's spend
// envelope. Only `model` and the output bound are read; the rest of the body goes on as the harness wrote it, minus
// what could change who serves the call or what it costs outside the reservation.

export type ModelRoute = "responses" | "chat/completions" | "messages";
export type GatewayDeps = {
  store: Store;
  limits(): Limits;
  // OpenRouter's list price for a model: `cold` before the list loads (the dear default is reserved), `unlisted` for
  // one the loaded list lacks.
  price(model: string): CatalogModel | "cold" | "unlisted";
  openrouterKey(): string | undefined;
  trueUp?: TrueUp;
  upstream?: string;
  idleMs?: number;
};

/** The Anthropic-format body fields a call may carry (what Claude Code sends); any other is dropped (legacy MESSAGE_FIELDS). */
const MESSAGE_FIELDS = new Set(["model", "messages", "system", "tools", "tool_choice", "metadata", "max_tokens", "thinking", "context_management", "output_config", "stream", "stop_sequences", "temperature", "top_p", "top_k", "cache_control"]);
/** The anthropic-beta values passed upstream (Claude Code's; none changes the price); any other is dropped. */
const ANTHROPIC_BETAS = new Set(["interleaved-thinking-2025-05-14", "context-management-2025-06-27", "claude-code-20250219", "mid-conversation-tool-changes-2026-07-01", "thinking-token-count-2026-05-13", "effort-2025-11-24", "thinking-display-updates-2026-08-18"]);
// OpenRouter fields that pick another model or upstream, or buy something the reservation does not price.
const ROUTING_FIELDS = ["provider", "models", "route", "preset", "plugins", "transforms", "service_tier"];
const OUTPUT_FIELDS = ["max_output_tokens", "max_completion_tokens", "max_tokens"];
const STREAM_IDLE_MS = 120_000;
const JSON_MAX = 8 * 1024 * 1024;
const UNCONNECTED = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "FailedToOpenSocket"]);

const error = (status: number, type: string, message: string) => Response.json({ error: { code: status, type, message } }, { status });
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

// What one answer billed, read as it passes: the generation id from its envelope, the usage from its final event (or
// the whole JSON body), across the Responses, Chat and Messages shapes.
type Usage = { input: number; cached: number; output: number; cost?: number };
function usageTap(sse: boolean, onGeneration: (id: string) => Promise<void>) {
  let gen: string | undefined;
  let usage: Usage | undefined;
  let anthropic: Record<string, unknown> | undefined;
  let body = "";
  const pending: string[] = [];
  const parser = createParser({ onEvent: (e) => void pending.push(e.data) });
  const dec = new TextDecoder();
  const read = (u: Record<string, unknown>, cumulative = false): Usage => {
    const merged = cumulative ? { ...anthropic, ...u } : u;
    if (cumulative) anthropic = merged;
    const details = isMap(merged["input_tokens_details"]) ? merged["input_tokens_details"] : isMap(merged["prompt_tokens_details"]) ? merged["prompt_tokens_details"] : {};
    const isAnthropic = "cache_read_input_tokens" in merged || "cache_creation_input_tokens" in merged;
    const cached = isAnthropic ? num(merged["cache_read_input_tokens"]) : num(details["cached_tokens"]);
    const input = num(merged["input_tokens"] ?? merged["prompt_tokens"]) + (isAnthropic ? cached + num(merged["cache_creation_input_tokens"]) : 0);
    const cost = merged["cost"];
    return { input: Math.max(0, input - cached), cached, output: num(merged["output_tokens"] ?? merged["completion_tokens"]), ...(typeof cost === "number" && cost >= 0 ? { cost } : {}) };
  };
  const take = async (data: string) => {
    if (!data.includes('"id"') && !data.includes('"usage"')) return;
    let j: unknown;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    if (!isMap(j)) return;
    const inner = isMap(j["response"]) ? j["response"] : isMap(j["message"]) ? j["message"] : undefined;
    for (const id of [j["id"], inner?.["id"]]) {
      if (!gen && typeof id === "string" && GENERATION.test(id)) {
        gen = id;
        await onGeneration(id);
      }
    }
    if (j["type"] === "message_start" && isMap(inner?.["usage"])) read(inner["usage"], true);
    else if (j["type"] === "message_delta" && isMap(j["usage"])) usage = read(j["usage"], true);
    else if ((j["type"] === "response.completed" || j["type"] === "response.incomplete") && isMap(inner?.["usage"])) usage = read(inner["usage"]);
    else if (isMap(j["usage"]) && j["type"] === undefined) usage = read(j["usage"]);
  };
  return {
    async feed(chunk: Uint8Array) {
      const text = dec.decode(chunk, { stream: true });
      if (!sse) {
        if (body.length < JSON_MAX) body += text;
        return;
      }
      parser.feed(text);
      while (pending.length) await take(pending.shift() ?? "");
    },
    async end(): Promise<{ gen: string | undefined; usage: Usage | undefined }> {
      if (!sse) await take(body + dec.decode());
      return { gen, usage };
    },
  };
}

const Body = z.looseObject({ model: z.string().min(1).max(200) });

// The request as it goes upstream: ZDR written last, so nothing in the body can unset it.
function prepare(route: ModelRoute, raw: Record<string, unknown>): Record<string, unknown> | Response {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (ROUTING_FIELDS.includes(k)) continue;
    if (route === "messages" && !MESSAGE_FIELDS.has(k)) continue;
    body[k] = v;
  }
  // A tool with a type is Anthropic's server tool, billed per use outside any reservation: custom tools only.
  const tools = body["tools"];
  if (route === "messages" && Array.isArray(tools) && tools.some((t) => !isMap(t) || (t["type"] ?? "custom") !== "custom")) {
    return error(403, "not_allowed", "only custom tools may be sent: a server tool is billed outside the call's reservation");
  }
  if (route === "responses") body["store"] = false;
  body["provider"] = ZDR_ROUTING;
  return body;
}

// The reservation for one call: its input at the list price (bytes / 3 as tokens) and its output bound (the model's
// ceiling when the request sets none), the way the loop's own estimate reads a request.
function estimate(raw: string, body: Record<string, unknown>, p: CatalogModel): number {
  const asked = OUTPUT_FIELDS.map((f) => body[f]).find((v) => typeof v === "number" && Number.isInteger(v) && v > 0);
  const out = typeof asked === "number" ? Math.min(asked, p.output) : p.output;
  return (Math.ceil(Buffer.byteLength(raw) / 3) * p.in + out * p.out) / 1e6;
}

// `env` is the session's envelope and `models` its allowed list, both from the sandbox's own record.
export async function forwardModel(call: { env: SpendRef; models: readonly string[]; route: ModelRoute; req: Request }, d: GatewayDeps): Promise<Response> {
  const { env, models, route, req } = call;
  const raw = await req.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return error(400, "bad_request", "the body is not JSON");
  }
  const head = Body.safeParse(parsed);
  if (!head.success || !isMap(parsed)) return error(400, "bad_request", "the body names no model");
  const model = head.data.model;
  if (!models.includes(model)) return error(400, "model_not_allowed", `this session may not call ${model}`);
  const listed = d.price(model);
  if (listed === "unlisted") return error(400, "model_not_allowed", `OpenRouter lists no model ${model}`);
  const body = prepare(route, parsed);
  if (body instanceof Response) return body;
  const sse = body["stream"] === true;

  const usd = estimate(raw, body, listed === "cold" ? COLD_PRICE : listed);
  const child = await chargeChild(d.store, env, usd, model, d.limits());
  if ("kind" in child) return error(child.code === "envelope_closed" ? 409 : 402, child.code, child.why);
  const c: SpendRef = { ws: env.ws, id: child.id };
  const key = d.openrouterKey();
  if (!key) {
    await releaseChild(d.store, c);
    return error(503, "no_upstream_key", "no OpenRouter key is set for this install");
  }

  const headers: Record<string, string> = { "content-type": "application/json", accept: sse ? "text/event-stream" : "application/json", authorization: `Bearer ${key}` };
  if (route === "messages") {
    const version = req.headers.get("anthropic-version");
    if (version) headers["anthropic-version"] = version;
    const betas = (req.headers.get("anthropic-beta") ?? "").split(",").map((b) => b.trim()).filter((b) => ANTHROPIC_BETAS.has(b));
    if (betas.length) headers["anthropic-beta"] = betas.join(",");
  }
  // The upstream call has its own abort, never the box's: a box that hangs up leaves the answer read to its end and billed.
  const cut = new AbortController();
  const idleMs = d.idleMs ?? STREAM_IDLE_MS;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const poke = () => {
    clearTimeout(idle);
    idle = setTimeout(() => cut.abort(new Error("the model's stream went quiet")), idleMs);
  };
  let generation: string | undefined;
  const stamp = async (id: string) => {
    if (generation) return;
    generation = id;
    await stampChild(d.store, c, id);
  };

  poke();
  let res: Response;
  try {
    res = await fetch(`${d.upstream ?? OPENROUTER}/${route}`, { method: "POST", headers, body: JSON.stringify(body), signal: cut.signal });
  } catch (e) {
    clearTimeout(idle);
    // Only a refused connection proves nothing reached the vendor; any other failure keeps the hold for the reconciler.
    if (e instanceof Error && "code" in e && typeof e.code === "string" && UNCONNECTED.has(e.code)) await releaseChild(d.store, c);
    return error(502, "upstream_unreachable", "OpenRouter could not be reached");
  }
  const header = res.headers.get("x-generation-id") ?? "";
  if (GENERATION.test(header)) await stamp(header);

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    clearTimeout(idle);
    const tap = usageTap(false, stamp);
    await tap.feed(new TextEncoder().encode(text));
    await tap.end();
    if (!generation) await releaseChild(d.store, c);
    return new Response(text, { status: res.ok ? 502 : res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
  }

  const tap = usageTap(sse, stamp);
  const finish = async () => {
    const { usage } = await tap.end();
    if (usage) {
      const p = d.price(model);
      const cost = usage.cost ?? (typeof p === "string" ? undefined : (usage.input * p.in + usage.cached * p.cachedIn + usage.output * p.out) / 1e6);
      await settleChild(d.store, c, { ...(cost === undefined ? {} : { costUsd: cost }), ...(generation ? { generationId: generation } : {}), tokens: { input: usage.input, cached: usage.cached, output: usage.output } });
      return;
    }
    // Cut off before its usage: OpenRouter's record of the generation says what it cost; without one the reconciler
    // trues it up when the envelope closes.
    const cost = generation && d.trueUp ? await d.trueUp(generation).catch(() => undefined) : undefined;
    if (generation && cost !== undefined) await settleChild(d.store, c, { costUsd: cost, generationId: generation, tokens: {} });
  };
  const reader = res.body.getReader();
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            poke();
            // The generation is stamped before the chunk that named it goes on.
            await tap.feed(value);
            if (open) {
              try {
                controller.enqueue(value);
              } catch {
                open = false;
              }
            }
          }
          if (open) controller.close();
        } catch (e) {
          if (open) {
            try {
              controller.error(e);
            } catch {
              // the box already left
            }
          }
        } finally {
          clearTimeout(idle);
          await finish().catch((e) => console.error("sandbox gateway: settling a harness call failed", e));
        }
      })();
    },
    cancel() {
      open = false;
    },
  });
  return new Response(stream, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? (sse ? "text/event-stream" : "application/json"), "cache-control": "no-cache" } });
}

// `GET /api/v1/models` for a harness sizing its context: the session's own models, as the loaded list prices them.
export function modelList(models: readonly string[], price: GatewayDeps["price"]): Response {
  return Response.json({
    object: "list",
    data: models.map((id) => {
      const p = price(id);
      return { id, object: "model", ...(typeof p === "string" ? {} : { max_completion_tokens: p.output }) };
    }),
  });
}
