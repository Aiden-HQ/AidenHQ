import { randomUUID } from "node:crypto";
import { createParser } from "eventsource-parser";
import { z } from "zod";
import { GENERATION, backoffMs, createMemory, deadlines, judged, FIRST_TOKEN_MS, STREAM_IDLE_MS, OPENROUTER, OPENROUTER_WEB_SEARCH_TOKENS, OPENROUTER_WEB_SEARCH_USD, ranNothing, retryAfterMs, servedBy, ZDR_ROUTING, type CallRecord, type CatalogModel, type Classified, type Memory, type ModelErrorKind, type Provider, type ProviderId, PROVIDER_LABEL as LABEL } from "../models/index.ts";
import { chargeChild, leaveUnpriced, noteCall, releaseUnstarted, settle as settleRow, stampGeneration, type LimitsOf, type SpendRef, type SpendRow, type TrueUp } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import { append } from "../events/index.ts";
import { isMap, TOOL_SEARCH_LIMIT, type WorkspaceId, log } from "../kinds/index.ts";

// A box's harness calls, passed through to the provider the session launched on and billed as children of its spend
// envelope: OpenRouter with ZDR forced, or the ChatGPT plan's Codex backend (an agent run's Responses calls). Only `model` and the output bound are read; the rest of the body goes
// on as the harness wrote it, minus what could change who serves the call or what it costs outside the reservation.
//
// Retries have one owner here: a call proven to have run nothing (a refused connection, an error answer naming no generation, a
// stream that ended before any output with no generation or usage) is made again, as a new child row, after a backoff that
// honours `Retry-After`, with no cap on the tries. A call that may have run and been billed (it named a generation, sent
// output, or was cut after it was sent) is never replayed: the box gets a typed `ambiguous` answer, and the work is resumed
// by the run's own recovery. Every terminal answer is a 400 whose `error.type` is the outcome kind.

export type ModelRoute = "responses" | "chat/completions" | "messages";
/** The providers a box's calls go to through this gateway. */
export type BoxProvider = ProviderId;
export type GatewayDeps = {
  store: Store;
  limits: LimitsOf;
  // The provider's list price for a model (OpenRouter's unless named): `cold` before the list loads, `unlisted` for one
  // the loaded list lacks.
  price(model: string, provider?: BoxProvider): CatalogModel | "cold" | "unlisted";
  // The ChatGPT plan's provider, whose `send` takes a Responses body; absent, a session on it gets no model calls.
  chatgpt?: Pick<Provider, "send">;
  // The Claude plan's provider (its calls run in the claude box): what an agent run's box tools (self-review) call on that plan.
  // Claude Code itself calls Anthropic on the mounted login.
  claude?: Pick<Provider, "send">;
  // How the provider reads a refusal (its plan limit, a lost sign-in): a caller that may pause learns of one.
  classify?(provider: BoxProvider, status: number, text: string): Classified;
  // A `role:<name>` the box names (a review combo may) as the model id the role is on this install; any other id as it is.
  resolve?(model: string): string;
  /** The provider's non-secret account id, which what the install learns about its models is scoped to. */
  account?(provider: BoxProvider): string;
  /** What the install learned about models since the last price refresh (a model with no route, one that takes no deferred tools); one process-wide default when absent. */
  memory?: Memory;
  openrouterKey(): string | undefined;
  trueUp?: TrueUp;
  upstream?: string;
  /** A call's deadlines: its first output, then each event after the last (defaults in `models`). */
  firstTokenMs?: number;
  idleMs?: number;
  /** How long an answer that may need a re-ask is held before it goes on unjudged (well inside the harness's own idle cut). */
  holdMs?: number;
};

/** The Anthropic-format body fields a call may carry (what Claude Code sends); any other is dropped. */
const MESSAGE_FIELDS = new Set(["model", "messages", "system", "tools", "tool_choice", "metadata", "max_tokens", "thinking", "context_management", "output_config", "stream", "stop_sequences", "temperature", "top_p", "top_k", "cache_control"]);
/** The anthropic-beta values passed upstream (Claude Code's; none changes the price); any other is dropped. */
const ANTHROPIC_BETAS = new Set(["interleaved-thinking-2025-05-14", "context-management-2025-06-27", "claude-code-20250219", "mid-conversation-tool-changes-2026-07-01", "thinking-token-count-2026-05-13", "effort-2025-11-24", "thinking-display-updates-2026-08-18"]);
// OpenRouter fields that pick another model or upstream, or buy something the reservation does not price.
// Also the fields that ask for non-text output (images, audio), which the token prices do not cover: a box gets text.
const ROUTING_FIELDS = ["provider", "models", "route", "preset", "plugins", "transforms", "service_tier", "modalities", "image_config", "audio"];
// Each route's output bound, as its upstream reads it. Chat's two spellings collapse to `max_tokens`.
const OUTPUT_FIELD: Record<ModelRoute, string> = { responses: "max_output_tokens", "chat/completions": "max_tokens", messages: "max_tokens" };
// Tools the harness runs itself, per route; any other (a vendor's web search, code interpreter, MCP connector) is
// billed per use outside the reservation, so it is dropped from the request.
const CLIENT_TOOLS: Record<ModelRoute, Set<string>> = { responses: new Set(["function", "custom", "local_shell"]), "chat/completions": new Set(["function"]), messages: new Set(["custom"]) };
const DEFAULT_TOOL: Record<ModelRoute, string | undefined> = { responses: undefined, "chat/completions": undefined, messages: "custom" };
// A request may carry arbitrarily many tools the harness cannot run: only the first few get their own warning.
const DROPPED_TOOL_WARNINGS = 5;
// Tool choices that name no particular tool: with a surviving tool they stay valid as they are.
// What a run with only the kernel's tools may offer its model (`toolless`): the kernel's own MCP tools, and Codex's reads of what
// that server lists and its question to nobody. Any other tool would run in the box.
const KERNEL_TOOLS = "mcp__aidenhq";
const HARMLESS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "request_user_input"]);
const ownTool = (tools: unknown): string | undefined => {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) return "tools";
  const t = tools.find((x) => !isMap(x) || !(x["type"] === "namespace" ? x["name"] === KERNEL_TOOLS : HARMLESS.has(String(x["name"]))));
  return t === undefined ? undefined : isMap(t) ? String(t["name"] ?? t["type"]) : "tools";
};
const GENERIC_TOOL_CHOICES = new Set(["auto", "none", "required", "any"]);
const HOLD_MS = 90_000;
const JSON_MAX = 8 * 1024 * 1024;
const UNCONNECTED = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "FailedToOpenSocket"]);

const error = (status: number, type: string, message: string, extra: Record<string, unknown> = {}) => Response.json({ error: { code: status, type, message, ...extra } }, { status });
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

// What one answer billed, read as it passes: the generation id from its envelope, the usage from its final event (or
// the whole JSON body), across the Responses, Chat and Messages shapes.
type Usage = { input: number; cached: number; output: number; cost?: number };
// What the box's token reads as in a model's input: every string of the decoded body is masked, however its JSON spelt it.
const TOKEN_MASK = "[this computer's AidenHQ token]";
const masked = (v: unknown, token: string): unknown =>
  typeof v === "string" ? v.replaceAll(token, TOKEN_MASK) : Array.isArray(v) ? v.map((x) => masked(x, token)) : isMap(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [masked(k, token), masked(x, token)])) : v;
// An event carrying output, in the Responses, Chat and Messages shapes.
const OUTPUT = /"(delta|item|content_block)"\s*:/;
// Whether an event carries output: an item, a content block, or a delta with something in it (a chat chunk's role alone, an empty text, are none).
const blank = (v: unknown): boolean => v === null || v === "" || (Array.isArray(v) && v.every(blank)) || (isMap(v) && Object.entries(v).every(([k, x]) => k === "role" || blank(x)));
const blankText = (v: unknown): boolean => isMap(v) && (v["type"] === "text" || v["type"] === "text_delta") && (v["text"] === undefined || v["text"] === "");
export const emitted = (j: Record<string, unknown>): boolean =>
  j["item"] !== undefined || (j["content_block"] !== undefined && !blankText(j["content_block"])) || (j["delta"] !== undefined && !blank(j["delta"]) && !blankText(j["delta"])) || (Array.isArray(j["choices"]) && j["choices"].some((c) => isMap(c) && !blank(c["delta"]) && !blankText(c["delta"])));
// `onFailed`: a stream's failure event (`error`, `response.failed`), which a 200 may carry for a plan limit.
function usageTap(sse: boolean, onGeneration: (id: string) => Promise<void>, onFailed?: (data: string) => Promise<void>, needs: ReadonlySet<string> = new Set(), refusal: (data: string) => boolean = () => false) {
  let gen: string | undefined;
  let usage: Usage | undefined;
  let anthropic: Record<string, unknown> | undefined;
  let body = "";
  // Output came (a delta, an item, a content block); the vendor refused the call in its stream before any did.
  let produced = false;
  let refused = false;
  // The tools an answer called without the arguments their schemas require, by name.
  const lost: string[] = [];
  const checked = new Set<string>();
  // The answer called one of the kernel's own tools, which a harness lists as its MCP server's.
  let called = false;
  // Events that are not a failure: a stream that sent any may be running at the vendor, ids or no ids (a plan names none of ours).
  let started = 0;
  let tokened = false;
  let failedData: string | undefined;
  const unbilled = () => refused && !produced;
  let ended: Promise<{ gen: string | undefined; usage: Usage | undefined; unbilled: boolean }> | undefined;
  const pending: string[] = [];
  const parser = createParser({ onEvent: (e) => void pending.push(e.data) });
  const dec = new TextDecoder();
  const read = (u: Record<string, unknown>, cumulative = false): Usage => {
    // A later event's null field never erases a count an earlier one reported.
    const merged = cumulative ? { ...anthropic, ...Object.fromEntries(Object.entries(u).filter(([, v]) => v !== null && v !== undefined)) } : u;
    if (cumulative) anthropic = merged;
    const details = isMap(merged["input_tokens_details"]) ? merged["input_tokens_details"] : isMap(merged["prompt_tokens_details"]) ? merged["prompt_tokens_details"] : {};
    const isAnthropic = "cache_read_input_tokens" in merged || "cache_creation_input_tokens" in merged;
    const cached = isAnthropic ? num(merged["cache_read_input_tokens"]) : num(details["cached_tokens"]);
    const input = num(merged["input_tokens"] ?? merged["prompt_tokens"]) + (isAnthropic ? cached + num(merged["cache_creation_input_tokens"]) : 0);
    const cost = merged["cost"];
    return { input: Math.max(0, input - cached), cached, output: num(merged["output_tokens"] ?? merged["completion_tokens"]), ...(typeof cost === "number" && cost >= 0 ? { cost } : {}) };
  };
  // `whole`: the answer's whole JSON body (a call without `stream`), whose usage is top-level whatever its shape.
  const take = async (data: string, whole = false) => {
    const failure = !whole && data.includes('"error"');
    if (!failure && !whole && data && data !== "[DONE]") started++;
    const mayOutput = !whole && OUTPUT.test(data);
    if (!failure && !mayOutput && !data.includes('"id"') && !data.includes('"usage"')) return;
    let j: unknown;
    try {
      j = JSON.parse(data);
    } catch {
      // Not read: taken as output, so a hold is never released on a guess.
      if (mayOutput) produced = true;
      return;
    }
    if (!isMap(j)) {
      if (mayOutput) produced = true;
      return;
    }
    // An error event is typed (`error`, `response.failed`), or a chat-shaped chunk whose top-level `error` ends it (OpenRouter's mid-stream failure).
    const errored = failure && (j["type"] === "error" || j["type"] === "response.failed" || (j["type"] === undefined && isMap(j["error"])));
    // A failure event is not output, whatever else it carries; a role-only or empty delta is none either.
    if (mayOutput && !errored && emitted(j)) produced = true;
    if (mayOutput && !errored && emitted(j) && j["type"] !== "response.output_item.added") tokened = true;
    // A call is checked once, whether its item event or the final output (a whole body's, a stream's last event) lists it.
    const calls: unknown[] = [];
    if (j["type"] === "response.output_item.done") calls.push(j["item"]);
    for (const out of [j["output"], isMap(j["response"]) ? j["response"]["output"] : undefined]) if (Array.isArray(out)) calls.push(...out);
    for (const it of calls) {
      if (!isMap(it) || it["type"] !== "function_call") continue;
      const id = typeof it["call_id"] === "string" ? it["call_id"] : `#${lost.length}:${String(it["name"])}`;
      if (checked.has(id)) continue;
      checked.add(id);
      called ||= String(it["namespace"] ?? it["name"]).startsWith("mcp__");
      if (needs.has(`${typeof it["namespace"] === "string" ? it["namespace"] : ""}/${String(it["name"])}`) && noArguments(it["arguments"])) lost.push(String(it["name"]));
    }
    if (failure && !errored && !whole) started++;
    if (errored) {
      failedData ??= data;
      refused ||= !produced && refusal(data);
      if (onFailed) await onFailed(data);
    }
    const inner = isMap(j["response"]) ? j["response"] : isMap(j["message"]) ? j["message"] : undefined;
    for (const id of [j["id"], inner?.["id"]]) {
      if (!gen && typeof id === "string" && GENERATION.test(id)) {
        gen = id;
        await onGeneration(id);
      }
    }
    if (whole) {
      if (isMap(j["usage"])) usage = read(j["usage"]);
    } else if (j["type"] === "message_start" && isMap(inner?.["usage"])) read(inner["usage"], true);
    else if (j["type"] === "message_delta" && isMap(j["usage"])) usage = read(j["usage"], true);
    else if ((j["type"] === "response.completed" || j["type"] === "response.incomplete") && isMap(inner?.["usage"])) usage = read(inner["usage"]);
    else if (isMap(j["usage"]) && j["type"] === undefined) usage = read(j["usage"]);
  };
  return {
    // How many events the chunk completed: a keep-alive comment is none, so it is never progress.
    async feed(chunk: Uint8Array): Promise<number> {
      const text = dec.decode(chunk, { stream: true });
      if (!sse) {
        if (body.length < JSON_MAX) body += text;
        return 1;
      }
      parser.feed(text);
      const n = pending.length;
      while (pending.length) await take(pending.shift() ?? "");
      return n;
    },
    output: () => produced,
    // The model began to answer: a delta or a finished item (an announced item is not yet an answer), which is what the first-output deadline waits for.
    token: () => tokened,
    started: () => started,
    usage: () => usage,
    // Usage was reported, or a Messages stream's input at `message_start`: the call billed something.
    billed: () => usage !== undefined || anthropic !== undefined,
    unbilled,
    failure: () => failedData,
    lost: () => lost,
    called: () => called,
    // A stream's final usage has arrived, or the vendor refused it (the answer's billing is known before its last event goes on).
    reported: () => usage !== undefined || unbilled(),
    end(): Promise<{ gen: string | undefined; usage: Usage | undefined; unbilled: boolean }> {
      return (ended ??= (async () => {
        if (!sse) await take(body + dec.decode(), true);
        // A Messages call that failed before `message_delta` still reported its input at `message_start`: settle that
        // usage rather than release billed work at zero.
        if (usage === undefined && anthropic) usage = read(anthropic);
        return { gen, usage, unbilled: unbilled() };
      })());
    },
  };
}

const Body = z.looseObject({ model: z.string().min(1).max(200) });

// OpenRouter's deferred-tool protocol, asking it to defer none of a request's tools (none, below its threshold).
const NO_DEFERRAL = { profile: "universal", protocol: "v1", search: { type: "bm25", max_results: 5 }, validation: "runtime", min_deferred_tools: TOOL_SEARCH_LIMIT } as const;
// An account the protocol is not open to refuses it outright (403); a model no upstream serves it for refuses it (400). Neither is a
// failure: the request is asked again without the field, and the install remembers it (per account, until the price list refreshes).
const DEFERRAL_REFUSED = /deferred-tool protocol is unavailable/i;
const MODEL_REFUSES_DEFERRAL = /no endpoint supports deferred tools/i;
// The functions a request offers, a namespace's members counted one by one.
const functionCount = (tools: unknown): number => (Array.isArray(tools) ? tools.reduce<number>((n, t) => n + (isMap(t) && t["type"] === "namespace" && Array.isArray(t["tools"]) ? t["tools"].length : 1), 0) : 0);

// The agents (this process) already recorded at the limit: one event each, so a run that keeps its tools does not repeat it.
const toldAtLimit = new Set<string>();
/**
 * A request of an agent run at the limit goes up as it came (nothing is dropped from its tools). A run lists at most DIRECT_TOOLS
 * tools (loop/tail.ts), so one at the limit is an engineering defect, not something the owner can act on: it is one
 * `tool.over_limit` event in the event log (agent and count) and a log line, never an owner notice. Never fails the call.
 */
async function reportAtLimit(store: Store, ws: WorkspaceId, affinity: string | undefined, functions: number): Promise<void> {
  const agent = affinity?.startsWith("agent:") ? affinity.slice("agent:".length) : undefined;
  if (!agent || toldAtLimit.has(agent)) return;
  try {
    const row = (await store.tx((tx) => tx.query("select key from core.agents where workspace_id = $1 and id = $2", [ws, agent]))).rows[0];
    const key = row ? String(row.key).slice(0, 80) : "unknown";
    log("warn", "sandbox gateway", `agent ${key} sent a request of ${functions} tools, at or over the ${TOOL_SEARCH_LIMIT} OpenRouter can carry`);
    await store.tx((tx) => append(tx, ws, { source: "gateway", sourceId: `tool.over_limit:${agent}`, kind: "tool.over_limit", actor: { kind: "system" }, body: { agent: key, offered: functions } }));
    toldAtLimit.add(agent);
  } catch (e) {
    log("error", "sandbox gateway", "recording an agent at the tool limit failed", e);
  }
}

/**
 * An answer called tools without the arguments their schemas require: one `tool.args_lost` event per call in the event log
 * (its agent, model, tool and the request's tool count, never the arguments) and one log line. Count them per agent and model
 * with `select body->>'agent', body->>'model', count(*) from events.log where kind = 'tool.args_lost' group by 1, 2`. Best
 * effort: it never holds a call up.
 */
async function recordLostArguments(store: Store, ws: WorkspaceId, lost: { affinity: string | undefined; model: string; tools: string[]; offered: number }): Promise<void> {
  const { model, tools, offered } = lost;
  const agent = lost.affinity?.startsWith("agent:") ? lost.affinity.slice("agent:".length) : undefined;
  try {
    const row = agent ? (await store.tx((tx) => tx.query("select key from core.agents where workspace_id = $1 and id = $2", [ws, agent]))).rows[0] : undefined;
    const key = row ? String(row.key).slice(0, 80) : "unknown";
    for (const tool of tools) {
      log("warn", "sandbox gateway", `lost arguments: agent ${key} model ${model} tool ${tool.slice(0, 80)} (${offered} tools offered)`);
      await store.tx((tx) => append(tx, ws, { source: "gateway", sourceId: `tool.args_lost:${randomUUID()}`, kind: "tool.args_lost", actor: { kind: "system" }, body: { agent: key, model, tool: tool.slice(0, 80), offered } }));
    }
  } catch (e) {
    log("error", "sandbox gateway", "recording lost tool arguments failed", e);
  }
}

const positive = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);

// A tool's name wherever its route puts it: top-level (Responses, Anthropic), nested under `function` (Chat Completions).
function toolName(t: unknown): string | undefined {
  if (!isMap(t)) return undefined;
  if (typeof t["name"] === "string") return t["name"];
  const fn = t["function"];
  return isMap(fn) && typeof fn["name"] === "string" ? fn["name"] : undefined;
}

// Every name a surviving tool answers to, including a namespace's members.
function keptToolNames(kept: unknown[]): Set<string> {
  const names = new Set<string>();
  for (const t of kept) {
    const name = toolName(t);
    if (name !== undefined) names.add(name);
    if (isMap(t) && Array.isArray(t["tools"])) {
      for (const m of t["tools"]) {
        const member = toolName(m);
        if (member !== undefined) names.add(member);
      }
    }
  }
  return names;
}

/**
 * A `tool_choice` must match the tools that survive the filter: an upstream refuses a choice naming a tool the request no
 * longer carries, and filtering must never quietly turn a caller's explicit constraint into a different call. `auto`,
 * `none` and no choice go on as they came; an explicit choice that cannot be honored is a 400.
 */
function reconcileToolChoice(body: Record<string, unknown>, kept: unknown[]): Response | undefined {
  const choice = body["tool_choice"];
  if (choice === undefined) return;
  const type = typeof choice === "string" ? choice : isMap(choice) && typeof choice["type"] === "string" ? choice["type"] : undefined;
  if (type === undefined) return;
  if (GENERIC_TOOL_CHOICES.has(type)) {
    if ((type === "required" || type === "any") && kept.length === 0) return error(400, "bad_request", "tool_choice requires a tool, but this harness runs none of the request's tools");
    return;
  }
  const name = toolName(choice);
  const exists = name !== undefined ? keptToolNames(kept).has(name) : kept.some((t) => isMap(t) && t["type"] === type);
  if (!exists) return error(400, "bad_request", `tool_choice names ${(name ?? type).slice(0, 80)}, a tool this harness does not run`);
}

// The request as it goes upstream, and what it may cost: its input at the list price (bytes / 3 as tokens) plus its
// output bound, which is always written into the body (the model's ceiling when the request sets none), so the upstream
// never generates more than was reserved. ZDR is written last, so nothing in the body can unset it.
// `web`: the box may search the web  (its agent's `web_search`): the Responses `web_search` tool goes up
// unchanged, and an estimate of its searches is reserved with the call (the true-up settles it).
function prepare(route: ModelRoute, raw: string, parsed: Record<string, unknown>, p: CatalogModel, web: boolean, provider: BoxProvider, deferral: boolean): { body: Record<string, unknown>; usd: number; output?: { max: number; fixedUsd: number; perTokenUsd: number } } | Response {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (ROUTING_FIELDS.includes(k) || k === "web_search_options") continue;
    if (route === "messages" && !MESSAGE_FIELDS.has(k)) continue;
    body[k] = v;
  }
  const client = (t: unknown): boolean => isMap(t) && CLIENT_TOOLS[route].has(String(t["type"] ?? DEFAULT_TOOL[route]));
  // Codex groups MCP tools as a Responses `namespace` of functions: allowed when every member is one the harness runs.
  const search = (t: unknown) => web && route === "responses" && isMap(t) && t["type"] === "web_search";
  const allowed = (t: unknown) => client(t) || search(t) || (route === "responses" && isMap(t) && t["type"] === "namespace" && Array.isArray(t["tools"]) && t["tools"].every(client));
  const tools = body["tools"];
  if (tools !== undefined && !Array.isArray(tools)) {
    return error(403, "not_allowed", "only tools the harness runs itself may be sent: a vendor's own tool is billed outside the call's reservation");
  }
  if (Array.isArray(tools)) {
    // One entry the harness does not run is billed outside the reservation: drop it, never the whole call. The request's
    // array is unbounded, so only a few entries are named in the log and the rest are counted on one line.
    const kept: unknown[] = [];
    const examples: string[] = [];
    let dropped = 0;
    for (const t of tools) {
      if (allowed(t)) {
        kept.push(t);
        continue;
      }
      dropped++;
      if (examples.length < DROPPED_TOOL_WARNINGS) {
        const type = (isMap(t) && typeof t["type"] === "string" ? t["type"] : "none").slice(0, 80);
        const name = isMap(t) && typeof t["name"] === "string" ? ` name ${t["name"].slice(0, 80)}` : "";
        examples.push(`type ${type}${name}`);
      }
    }
    body["tools"] = kept;
    for (const one of examples) log("warn", "sandbox gateway", `dropping a tool the harness does not run: ${one}`);
    if (dropped > examples.length) log("warn", "sandbox gateway", `dropping ${dropped} tools the harness does not run: ${examples.length} named above, ${dropped - examples.length} more`);
    if (dropped > 0) {
      const unsatisfiable = reconcileToolChoice(body, kept);
      if (unsatisfiable) return unsatisfiable;
    }
  }
  const searches = Array.isArray(body["tools"]) && body["tools"].some(search);
  const field = OUTPUT_FIELD[route];
  const given = route === "chat/completions" ? (body["max_completion_tokens"] ?? body["max_tokens"]) : body[field];
  // A bound the harness set must be one the upstream accepts; absent, the model's listed ceiling is written.
  if (given !== undefined && positive(given) === undefined) return error(400, "bad_request", `${field} must be a positive whole number`);
  delete body["max_completion_tokens"];
  // The ChatGPT backend takes no output bound (its provider strips it), so its whole ceiling is reserved.
  const out = provider === "chatgpt" ? p.output : Math.min(positive(given) ?? p.output, p.output);
  body[field] = out;
  if (route === "responses") body["store"] = false;
  // OpenRouter's managed tool search, now and then, stands a large tool list behind its own `tool_search`/`tool_exec` pair, and
  // some upstreams answer `tool_exec` with the arguments gone, so every call of a run reaches its tool as `{}`. Its protocol
  // defers nothing below a count, and the most it takes is 100: a request under it asks for every tool as it is.
  if (route === "responses" && provider === "openrouter" && deferral && functionCount(body["tools"]) > 0 && functionCount(body["tools"]) < NO_DEFERRAL.min_deferred_tools) body["deferred_tools"] = NO_DEFERRAL;
  // The plan's own search is the plan's; OpenRouter's is billed per search beside the tokens.
  const searchUsd = searches && provider === "openrouter" ? OPENROUTER_WEB_SEARCH_USD + (OPENROUTER_WEB_SEARCH_TOKENS * p.in) / 1e6 : 0;
  const fixedUsd = Math.ceil(Buffer.byteLength(raw) / 3) * p.in / 1e6 + searchUsd;
  const perTokenUsd = p.out / 1e6;
  return { body, usd: fixedUsd + out * perTokenUsd, ...(given === undefined && provider !== "chatgpt" ? { output: { max: out, fixedUsd, perTokenUsd } } : {}) };
}

// `env` is the session's envelope and `models` its allowed list, both from the sandbox's own record; null (a model check):
// any model the install's list prices.
// `provider`: the one the session launched on (OpenRouter unless named); a plan serves the Responses route only.
// `paused`: told when the provider refuses for its limit or a lost sign-in; the box then gets a refusal it doesn't retry, and
// its run waits out the pause.
// `refused`: told when a call is refused at admission; its code says whether it was the install's own spend limit.
export type Pause = { kind: "quota" | "auth"; resetAt?: string; message: string };
// `affinity`: one stable name for the caller (its agent, a check's module): OpenRouter keeps it on one upstream host, whose
// prompt cache then serves its next run.
// `repeat`: names the call the run just made again for the same answer: the next answer is asked of another upstream.
// `token`: the box's own credential, which reaches the box's shell (its `aidenhq` and `gh` commands call the kernel with it):
// wherever it shows up in what the model is sent (a command that printed the environment, a file read), it goes up masked,
// so the model never holds it to repeat, store or work around its tools with.
const PROCESS_MEMORY = createMemory();

/** A terminal answer: 400, with the outcome kind as its `error.type`, so a harness or recipe branches on a field, never on text. */
const typed = (kind: ModelErrorKind, message: string, extra: Record<string, unknown> = {}) => error(400, kind, message, extra);
// The kind of an error answer when no provider reading is wired (a status alone).
const byStatus = (status: number, text: string): Classified => ({ kind: status === 401 ? "auth" : status === 402 ? "quota" : status === 408 || status === 429 || status >= 500 ? "transient" : "request", message: text.slice(0, 300) || `the provider answered ${status}` });
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    if (signal.aborted) return done();
    const onAbort = () => (clearTimeout(t), done());
    const t = setTimeout(() => (signal.removeEventListener("abort", onAbort), done()), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

// The answer as it ended: what the hold needs to judge it, read after the body is drained.
type Inspect = () => { generation: string | undefined; lost: string[]; called: boolean; failure: string | undefined };
type Out = { res: Response; inspect?: Inspect } | { retry: { afterMs?: number | undefined } } | { reask: true };

export async function forwardModel(call: { confirm?: boolean; env: SpendRef; models: readonly string[] | null; route: ModelRoute; req: Request; token: string; web?: boolean; toolless?: boolean; provider?: BoxProvider; affinity?: string; repeat?: string; paused?(p: Pause): Promise<void>; failed?(kind: ModelErrorKind, message: string): Promise<void>; refused?(code: string, why: string): Promise<void>; admitted?(): Promise<void> }, d: GatewayDeps): Promise<Response> {
  const { env, models, route, req } = call;
  // A terminal answer is also told to the run (its box's state), so the run's recovery reads the typed outcome rather than text.
  const refuse = async (kind: ModelErrorKind, message: string, extra: Record<string, unknown> = {}) => (await call.failed?.(kind, message).catch((e: unknown) => log("error", "sandbox gateway", "recording a call's outcome failed", e)), typed(kind, message, extra));
  let provider = call.provider ?? "openrouter";
  if (provider !== "openrouter" && route !== "responses") return error(400, "unsupported", `the ${provider} provider serves the Responses API only`);
  const raw = await req.text();
  let parsed: unknown;
  try {
    parsed = call.token ? masked(JSON.parse(raw), call.token) : JSON.parse(raw);
  } catch {
    return error(400, "bad_request", "the body is not JSON");
  }
  const head = Body.safeParse(parsed);
  if (!head.success || !isMap(parsed)) return error(400, "bad_request", "the body names no model");
  const model = d.resolve?.(head.data.model) ?? head.data.model;
  if (models && !models.includes(model)) return error(400, "model_not_allowed", `this session may not call ${model}`);
  const own = call.toolless ? ownTool(parsed["tools"]) : undefined;
  if (own !== undefined) return await refuse("request", `this run has only the kernel's tools, and its harness offered the model ${own.slice(0, 80)}, which runs in its computer`);
  // The Claude plan serves only its own models: a review combo naming an OpenRouter model goes to OpenRouter, under the same
  // envelope (the plan's own Claude Code calls never come here).
  if (provider === "claude" && d.price(model, "claude") === "unlisted") provider = "openrouter";
  const listed = d.price(model, provider);
  if (listed === "unlisted") return error(400, "model_not_allowed", `${LABEL[provider]} lists no model ${model}`);
  // No list ever loaded for this provider and account (a first start that could not reach it): nothing was sent, so the
  // call is said loudly and resumed once the provider's list loads, never waited on here.
  if (listed === "cold") return await refuse("transient", `no model list for ${LABEL[provider]} has ever loaded, so ${model} has no known price or output bound: the call is made again once the provider's list loads`, { cold: true });
  const scope = (topic: string) => `${provider}:${d.account?.(provider) ?? ""}:${topic}`;
  const memory = d.memory ?? PROCESS_MEMORY;
  // What the install already learned: this model has no route for this account now.
  // A confirming probe asks the upstream again whatever was remembered.
  const gone = call.confirm ? undefined : memory.get(scope("unavailable"), model);
  if (gone) return await refuse("model_unavailable", gone);
  const prepared = prepare(route, raw, parsed, listed, call.web === true, provider, !memory.get(scope("deferral"), "*") && !memory.get(scope("deferral"), model));
  if (prepared instanceof Response) return prepared;
  const { body, output: outputBudget } = prepared;
  let { usd } = prepared;
  body["model"] = model;
  const sse = body["stream"] === true;
  const key = provider === "openrouter" ? d.openrouterKey() : undefined;
  const plan = provider === "chatgpt" ? d.chatgpt : provider === "claude" ? d.claude : undefined;
  // The client went away while the body was prepared: no upstream call is started for it (one already under way is read out and billed).
  if (req.signal.aborted) return error(499, "client_closed_request", "the client closed the request");
  // Only OpenRouter picks among upstreams, and only a Responses answer (what an agent's harness speaks) is judged.
  const needs = provider === "openrouter" && route === "responses" ? needsArguments(body["tools"]) : new Set<string>();
  const avoidKey = `${env.ws}:${env.id}`;
  // A request that could not ask OpenRouter to defer no tools may be served by an upstream that drops a required argument:
  // its answer is held and asked around once. A request that carried `deferred_tools` stays on the pass-through path.
  const mayLose = provider === "openrouter" && route === "responses" && needs.size > 0;
  const read = (status: number, text: string): Classified => d.classify?.(provider, status, text) ?? byStatus(status, text);
  if (call.repeat !== undefined && key && AVOIDED.get(avoidKey)?.repeat !== call.repeat) {
    await avoidRepeating(call.repeat, key);
    if (req.signal.aborted) return error(499, "client_closed_request", "the client closed the request");
  }
  for (let n = 1; ; ) {
    const out = await attempt();
    if ("res" in out) {
      // A confirming probe that the provider took clears what the first probe remembered: the model is back.
      if (call.confirm && out.res.ok) memory.remove(scope("unavailable"), model);
      if (mayLose && body["deferred_tools"] === undefined && out.res.ok && out.res.body && out.inspect) return await askAround(out.res, out.res.body, out.inspect);
      return out.res;
    }
    // The request's shape was corrected: asked again at once.
    if ("reask" in out) {
      if (req.signal.aborted) return error(499, "client_closed_request", "the client closed the request");
      continue;
    }
    await pause(backoffMs(n++, out.retry.afterMs), req.signal);
    if (req.signal.aborted) return error(499, "client_closed_request", "the client closed the request");
  }

  // An upstream can drop part of a call's arguments (a field inside a list), which no schema check here sees: the model means the
  // whole call, the tool answers the same refusal, and the caller's affinity keeps it on that upstream. Once per repeat, since the
  // harness's own tools do not end one; an upstream OpenRouter did not name is asked for again on the next call.
  async function avoidRepeating(repeat: string, bearer: string): Promise<void> {
    const generation = CALLED.get(avoidKey);
    const upstream = generation ? await servedBy({ upstream: d.upstream ?? OPENROUTER, key: bearer, generation, deadlineMs: 5_000, signal: req.signal }) : undefined;
    if (!upstream || req.signal.aborted) return;
    rememberAvoided(avoidKey, upstream, repeat);
    log("warn", "sandbox gateway", `${upstream} wrote the same tool call again for the same answer: this run avoids it from now on`);
  }

  // One held answer, judged once: a whole answer that lost a required argument is asked again from another upstream; every
  // other answer, and any fallback, goes on exactly as it came.
  async function askAround(first: Response, stream: ReadableStream<Uint8Array>, inspect: Inspect): Promise<Response> {
    const held = await hold(stream, d.holdMs ?? HOLD_MS);
    const { generation, lost } = inspect();
    if (!held.whole || !lost.length) return replay(first, held);
    const upstream = generation && key ? await servedBy({ upstream: d.upstream ?? OPENROUTER, key, generation, signal: req.signal }) : undefined;
    if (!upstream) {
      log("error", "sandbox gateway", "an answer called a tool without its required arguments, and OpenRouter did not say which upstream served it: passed on as it came");
      return replay(first, held);
    }
    if (req.signal.aborted) return replay(first, held);
    const avoid = [...new Set([...(AVOIDED.get(avoidKey)?.upstreams ?? []), upstream])];
    const second = await attempt(avoid, true, d.holdMs ?? HOLD_MS);
    // No other upstream would take it (or the retry failed): the first answer goes on, and the run keeps its routing.
    if (!("res" in second) || !second.res.ok || !second.res.body) {
      if ("res" in second) await second.res.body?.cancel().catch(() => undefined);
      log("error", "sandbox gateway", `${upstream} answered a tool call without its required arguments, and asking again without it failed: passed on as it came`);
      return replay(first, held);
    }
    // A 200 can still be a failed stream, and a hold that timed out never judged the fallback at all: judged before the box is
    // promised the fallback. Only the release on visible text carries a fallback on unjudged.
    const retried = await hold(second.res.body, d.holdMs ?? HOLD_MS);
    const judged = retried.failed === undefined && (retried.whole ? second.inspect?.().failure === undefined : retried.why === "visible");
    if (!judged) {
      await retried.reader.cancel().catch(() => undefined);
      log("error", "sandbox gateway", `${upstream} answered a tool call without its required arguments, and asking again without it ${retried.whole ? "failed in its stream" : "did not finish in time"}: passed on as it came`);
      return replay(first, held);
    }
    rememberAvoided(avoidKey, upstream);
    const now = second.inspect?.();
    // One let go on its first words may still call a tool.
    if (now?.generation && (now.called || !retried.whole)) remember(CALLED, avoidKey, now.generation);
    log("warn", "sandbox gateway", `${upstream} answered a tool call without its required arguments; asked again without it, and this run avoids it from now on`);
    return replay(second.res, retried);
  }

  // One upstream call, billed as its own child of the envelope.
  async function attempt(avoid: readonly string[] = [], quiet = false, firstMs = d.firstTokenMs ?? FIRST_TOKEN_MS): Promise<Out> {
    const child = await chargeChild(d.store, env, usd, model, d.limits);
    if ("kind" in child) {
      // Every admission refusal is recorded on the box's run state (the install's own spend limit parks its run; another
      // refusal clears a stale spend marker). The provider's quota 402 never reaches here: it is an upstream answer.
      await call.refused?.(child.code, child.why).catch((e: unknown) => log("error", "sandbox gateway", "recording a call's outcome failed", e));
      return { res: error(child.code === "envelope_closed" ? 409 : 402, child.code, child.why) };
    }
    if (call.admitted) await call.admitted().catch((e: unknown) => log("error", "sandbox gateway", "clearing a call's spend-limit outcome failed", e));
    const c: SpendRow = { ws: env.ws, id: child.id, child: true };
    if (provider === "openrouter" ? !key : !plan) {
      await d.store.tx((tx) => releaseUnstarted(tx, c));
      return { res: provider === "openrouter" ? error(503, "no_upstream_key", "no OpenRouter key is set for this install") : error(503, "no_provider", `this kernel serves no ${provider} calls`) };
    }
    // ZDR is written last, so nothing in the body can unset it; the run's learned upstreams are ignored beside it.
    const ignored = [...new Set([...(AVOIDED.get(avoidKey)?.upstreams ?? []), ...avoid])];
    const sent = provider === "openrouter" ? { ...body, provider: { ...ZDR_ROUTING, ...(ignored.length ? { ignore: ignored } : {}) } } : body;
    const t0 = Date.now();
    let firstAt: number | undefined;
    const rec = (outcome: string, status?: number): CallRecord => ({ latencyMs: Date.now() - t0, ...(firstAt === undefined ? {} : { firstTokenMs: firstAt - t0 }), outcome, ...(status === undefined ? {} : { httpStatus: status }), provider });
    const note = (r: CallRecord) => d.store.tx((tx) => noteCall(tx, c.ws, c.id, r));
    // A fallback's refusal is the retry's, not the run's: it is billed and replayed over, never remembered for the account.
    const terminal = async (kind: ModelErrorKind, message: string, extra: Record<string, unknown> = {}): Promise<Response> => (quiet ? typed(kind, message, extra) : refuse(kind, message, extra));

    // A call refused only for its output bound, when the gateway wrote that bound itself: lowered to what the credit still
    // buys, for the call to be made again. Each bound is smaller than the last, so this ends.
    const lowerBound = (r: Classified): boolean => {
      if (quiet || r.kind !== "request" || !outputBudget || r.affordable === undefined || r.affordable >= outputBudget.max) return false;
      body[OUTPUT_FIELD[route]] = outputBudget.max = r.affordable;
      usd = outputBudget.fixedUsd + r.affordable * outputBudget.perTokenUsd;
      return true;
    };

    // A refusal for the provider's plan limit or a lost sign-in, recorded for the run (its kind, words and reset).
    const pausedBy = async (status: number, text: string): Promise<Pause | undefined> => {
      const r = call.paused ? read(status, text) : undefined;
      if (!call.paused || !r || (r.kind !== "quota" && r.kind !== "auth")) return undefined;
      const p: Pause = { kind: r.kind, message: r.message.slice(0, 300), ...(r.resetAt ? { resetAt: r.resetAt } : {}) };
      await call.paused(p);
      return p;
    };
    const headers: Record<string, string> = { "content-type": "application/json", accept: sse ? "text/event-stream" : "application/json", authorization: `Bearer ${key ?? ""}` };
    // Not for OpenRouter's router models (a session would pin the model one task picked) or a body naming its own session.
    if (call.affinity && !model.startsWith("openrouter/") && sent["session_id"] === undefined) headers["x-session-id"] = `aidenhq:${call.affinity}`.slice(0, 256);
    if (route === "messages") {
      const version = req.headers.get("anthropic-version");
      if (version) headers["anthropic-version"] = version;
      const betas = (req.headers.get("anthropic-beta") ?? "").split(",").map((b) => b.trim()).filter((b) => ANTHROPIC_BETAS.has(b));
      if (betas.length) headers["anthropic-beta"] = betas.join(",");
    }
    // The upstream call has its own abort, never the box's: a box that hangs up leaves the answer read to its end and billed.
    const cut = new AbortController();
    const limit = deadlines({ firstMs, idleMs: d.idleMs ?? STREAM_IDLE_MS, cut: () => cut.abort(new Error("the model's stream went quiet")) });
    let generation: string | undefined;
    const stamp = async (id: string) => {
      if (generation) return;
      generation = id;
      await d.store.tx((tx) => stampGeneration(tx, c, id));
    };

    limit.start();
    let res: Response;
    try {
      // The plan's provider signs the call with its own login and shapes the body for its backend (always streamed).
      res = plan ? await plan.send(sent, { signal: cut.signal, affinity: env.id }) : await fetch(`${d.upstream ?? OPENROUTER}/${route}`, { method: "POST", headers, body: JSON.stringify(sent), signal: cut.signal });
    } catch (e) {
      limit.clear();
      // Only a refused connection proves nothing reached the vendor, so only it is made again.
      if (e instanceof Error && "code" in e && typeof e.code === "string" && UNCONNECTED.has(e.code)) {
        await d.store.tx((tx) => releaseUnstarted(tx, c, rec("transient")));
        return { retry: {} };
      }
      // Sent, and no answer: the vendor may be running it. Never replayed; its hold stays for the reconciler.
      await note(rec("ambiguous"));
      return { res: await terminal("ambiguous", `${LABEL[provider]} did not answer a call that was sent, so it is not made again`) };
    }
    const header = res.headers.get("x-generation-id") ?? "";
    if (GENERATION.test(header)) await stamp(header);

    if (!res.ok || !res.body) {
      let whole = true;
      const text = await res.text().catch(() => ((whole = false), ""));
      limit.clear();
      const tap = usageTap(false, stamp);
      await tap.feed(new TextEncoder().encode(text));
      await tap.end();
      const status = res.ok ? 502 : res.status;
      const r = read(status, text);
      const kind = whole && !res.ok ? judged(r.kind, status, generation !== undefined) : "ambiguous";
      // A shape our own request carried, corrected once and remembered: not a failure, so the try records no outcome (it is no model
      // call in the ledger, as telemetry counts them) and the call goes on below.
      const pausing = call.paused !== undefined && !res.ok && !quiet && (r.kind === "quota" || r.kind === "auth");
      const deferralRefused = !pausing && res.status === 403 && body["deferred_tools"] !== undefined && DEFERRAL_REFUSED.test(text);
      const modelRefusesDeferral = !pausing && res.status === 400 && body["deferred_tools"] !== undefined && MODEL_REFUSES_DEFERRAL.test(text);
      const lowered = ranNothing(status, generation !== undefined) && lowerBound(r);
      const record = deferralRefused || modelRefusesDeferral || lowered ? undefined : rec(kind, status);
      // Only a whole error answer naming no generation, or a whole refusal (a 4xx other than a timeout) whatever it named,
      // proves nothing ran; any other is over but unpriced, left for the reconciler.
      if (whole && status >= 400 && ranNothing(status, generation !== undefined)) await d.store.tx((tx) => releaseUnstarted(tx, c, record));
      else await leaveUnpriced(d.store, c, record);
      const why = res.ok || quiet ? undefined : await pausedBy(status, text);
      if (why) return { res: error(400, why.kind === "quota" ? "provider_paused" : "provider_signed_out", `model calls are paused: ${why.message}`) };
      if (deferralRefused) {
        memory.set(scope("deferral"), "*", "the account refuses the deferred-tool protocol");
        delete body["deferred_tools"];
        return { reask: true };
      }
      if (modelRefusesDeferral) {
        memory.set(scope("deferral"), model, "no endpoint takes deferred tools for this model");
        delete body["deferred_tools"];
        return { reask: true };
      }
      if (lowered) return { reask: true };
      if (kind === "transient") return { retry: { afterMs: retryAfterMs(res.headers.get("retry-after")) } };
      // A no-route answer may be this run's own learned exclusion's doing (the only other upstream is down): forget the
      // learned upstreams and ask once more without them, rather than ending the run on a route it could still take.
      if (kind === "model_unavailable" && !quiet && ignored.length) {
        forgetAvoided(avoidKey);
        return { reask: true };
      }
      // Our own exclusion may be the only reason a route is gone: that is not the model's account-wide availability.
      if (kind === "model_unavailable" && !quiet && !ignored.length) memory.set(scope("unavailable"), model, r.message);
      return { res: await terminal(kind, r.message, { upstream_status: status }) };
    }

    // The plan always streams, whatever the harness asked.
    const streamed = sse || (plan !== undefined && (res.headers.get("content-type") ?? "").includes("text/event-stream"));
    // A failure inside the stream (a 200) pauses the run as a refusal does; the event itself goes on, ending the turn.
    let failure: string | undefined;
    const tap = usageTap(
      streamed,
      stamp,
      async (data) => {
        failure = data;
        if (!quiet) await pausedBy(200, data);
      },
      needs,
      (data) => read(200, data).refused === true,
    );
    const reader = res.body.getReader();
    // How the call came to, whatever settled its cost: a stream that failed after output, or after billing, is not `ok`.
    const outcomeOf = (usage: boolean): string => {
      if (failure === undefined) return usage ? "ok" : "ambiguous";
      const kind = read(200, failure).kind;
      return kind === "transient" && (tap.output() || usage || generation !== undefined) ? "ambiguous" : kind;
    };
    const settleOutcome = (): string => outcomeOf(false);
    const finish = async () => {
      const { usage, unbilled } = await tap.end();
      // A fallback's answer counts once it is the one the box gets.
      if (key && !quiet && generation && tap.called()) remember(CALLED, avoidKey, generation);
      if (tap.lost().length) void recordLostArguments(d.store, env.ws, { affinity: call.affinity, model, tools: tap.lost(), offered: functionCount(body["tools"]) });
      if (usage) {
        const p = d.price(model, provider);
        const cost = usage.cost ?? (typeof p === "string" ? undefined : (usage.input * p.in + usage.cached * p.cachedIn + usage.output * p.out) / 1e6);
        await d.store.tx((tx) => settleRow(tx, c, { ...(cost === undefined ? {} : { costUsd: cost }), ...(generation ? { generationId: generation } : {}), tokens: { input: usage.input, cached: usage.cached, output: usage.output }, call: rec(outcomeOf(true), res.status) }));
        return;
      }
      // The vendor refusing in the stream before any output (an upstream's rate limit) ran nothing: it cost nothing, though a
      // generation id was already named.
      if (unbilled) return void (await d.store.tx((tx) => releaseUnstarted(tx, c, rec(settleOutcome(), res.status))));
      // Cut off before its usage: the call is over, so it stops holding its worst case before the box sees the end; OpenRouter's
      // record of the generation, when it already has one, then says what it cost (else `settleEstimates` asks later).
      await leaveUnpriced(d.store, c, rec(settleOutcome(), res.status));
      log("warn", "sandbox gateway", `a ${model} call ended without usage (${generation ?? "no generation"}): ${failure?.slice(0, 300) ?? "its stream just stopped"}`);
      if (generation && d.trueUp) {
        const gen = generation;
        void d.trueUp(gen).then(
          (cost) => (cost === undefined ? undefined : d.store.tx((tx) => settleRow(tx, c, { costUsd: cost, generationId: gen, tokens: {} }))),
          () => undefined,
        ).catch((e) => log("error", "sandbox gateway", "pricing a cut-off call failed", e));
      }
    };
    let settled: Promise<void> | undefined;
    const settle = () => (settled ??= (limit.clear(), finish().catch((e) => log("error", "sandbox gateway", "settling a harness call failed", e))));

    // What was read before any of it went on: a streamed answer is read until its first output, so a call that fails before
    // any (and named no generation) is made again with the box none the wiser. Nothing after the first output is held.
    const queue: Uint8Array[] = [];
    let ended = false;
    let broke: unknown;
    if (streamed) {
      try {
        for (;;) {
          limit.waiting();
          const r = await reader.read();
          limit.settled();
          if (r.done) {
            ended = true;
            break;
          }
          queue.push(r.value);
          if (await tap.feed(r.value)) limit.progress();
          if (tap.token()) {
            firstAt ??= Date.now();
            limit.output();
          }
          if (tap.output() || tap.reported() || failure !== undefined) break;
        }
      } catch (e) {
        broke = e;
      }
      limit.settled();
      const answered = tap.output() || tap.usage() !== undefined;
      if (!answered) {
        const unbilled = tap.unbilled();
        const named = generation !== undefined || tap.started() > 0;
        // A deadline passed with the call sent: it may be running or billed.
        if (cut.signal.aborted) {
          limit.clear();
          await settle();
          return { res: await terminal("ambiguous", `${LABEL[provider]} gave no output in time: the call may have run, so it is not made again`) };
        }
        // A failure that came after billed usage (a Messages stream's input) settles that usage, never a release.
        if (failure !== undefined && !tap.billed() && (unbilled || !named)) {
          const r = read(200, failure);
          await reader.cancel().catch(() => undefined);
          limit.clear();
          if (r.kind === "transient") {
            await d.store.tx((tx) => releaseUnstarted(tx, c, rec("transient", res.status)));
            return { retry: { afterMs: retryAfterMs(res.headers.get("retry-after")) } };
          }
          // A no-route failure in the stream may be this run's own learned exclusion's doing: ask once more without them.
          if (r.kind === "model_unavailable" && !quiet && ignored.length) {
            await d.store.tx((tx) => releaseUnstarted(tx, c, rec(r.kind, res.status)));
            forgetAvoided(avoidKey);
            return { reask: true };
          }
          if (lowerBound(r)) {
            await d.store.tx((tx) => releaseUnstarted(tx, c));
            return { reask: true };
          }
          // Quota, a lost sign-in or a refusal: its failure event goes on to the box, which ends the turn.
          if (!(r.kind === "quota" || r.kind === "auth")) {
            if (r.kind === "model_unavailable" && !quiet && !ignored.length) memory.set(scope("unavailable"), model, r.message);
            await d.store.tx((tx) => releaseUnstarted(tx, c, rec(r.kind, res.status)));
            return { res: await terminal(r.kind, r.message) };
          }
        } else if (failure === undefined && !named && broke === undefined) {
          // Ended or cut before any event, output or generation: nothing started.
          await reader.cancel().catch(() => undefined);
          limit.clear();
          await d.store.tx((tx) => releaseUnstarted(tx, c, rec("transient", res.status)));
          return { retry: {} };
        } else if (failure === undefined) {
          // A generation was named (or an event came, or the connection broke) and the stream ended with no output and no usage: it may have run.
          limit.clear();
          await settle();
          return { res: await terminal("ambiguous", `${LABEL[provider]} ended a call it had started without any output: it may have run, so it is not made again`) };
        }
      }
    }
    if (route === "responses" && provider === "openrouter" && functionCount(body["tools"]) >= TOOL_SEARCH_LIMIT) void reportAtLimit(d.store, env.ws, call.affinity, functionCount(body["tools"]));
    // One upstream read: the deadlines, the tap (the generation is stamped before the chunk that named it goes on), and
    // the settlement once the answer ends or breaks, exactly once.
    // The idle deadline runs only while an upstream read is pending, never while the box is slow to take what was read.
    const next = async (): Promise<Uint8Array | undefined> => {
      try {
        const held = queue.shift();
        if (held) {
          // The chunk that carries final usage goes on only once it is settled.
          if (!queue.length && streamed && tap.reported()) await settle();
          return held;
        }
        if (broke !== undefined) throw broke;
        if (ended) {
          await settle();
          return undefined;
        }
        limit.waiting();
        const { done, value } = await reader.read();
        limit.settled();
        // A call is settled (or, with no usage, closed unpriced) before the box sees its end, so its next call is judged on
        // what the ledger holds now, never on the finished call's reservation.
        if (done) {
          await settle();
          return undefined;
        }
        if (await tap.feed(value)) limit.progress();
        if (streamed && tap.token()) {
          firstAt ??= Date.now();
          limit.output();
        }
        if (streamed && tap.reported()) await settle();
        return value;
      } catch (e) {
        await settle();
        throw e;
      }
    };
    // Read at the box's pace while it is there; once it hangs up, the rest of the answer is read on to its end and billed.
    let pulling: Promise<unknown> = Promise.resolve();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const read = next();
        pulling = read.catch(() => undefined);
        try {
          const chunk = await read;
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        } catch (e) {
          controller.error(e);
        }
      },
      cancel() {
        void (async () => {
          try {
            // The read in flight goes through the tap first, so no event is skipped.
            await pulling;
            while (await next());
          } catch {
            // the stream broke: settle() has already run
          }
        })();
      },
    });
    // A non-streamed answer has no first output: its one deadline is for the whole body, and `settle` ends it.
    return {
      res: new Response(stream, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? (streamed ? "text/event-stream" : "application/json"), "cache-control": "no-cache" } }),
      inspect: () => ({ generation, lost: tap.lost(), called: tap.called(), failure }),
    };
  }
}

// Kept per run, keyed by its envelope; the run heard from longest ago is forgotten past the cap.
const RUNS_MAX = 1000;
function remember<T>(runs: Map<string, T>, key: string, now: T): void {
  runs.delete(key);
  runs.set(key, now);
  if (runs.size > RUNS_MAX) runs.delete(runs.keys().next().value ?? "");
}
// The generation that last called one of the kernel's tools: the one a repeated call came from.
const CALLED = new Map<string, string>();
// The upstreams a run avoids, learned from its own lost-argument answers and repeated calls (`repeat`: the last one acted on).
const AVOIDED = new Map<string, { upstreams: string[]; repeat?: string | undefined }>();
// Merged with what the run learned meanwhile (another call may have retried at the same time).
const rememberAvoided = (key: string, upstream: string, repeat = AVOIDED.get(key)?.repeat): void =>
  remember(AVOIDED, key, { upstreams: [...new Set([...(AVOIDED.get(key)?.upstreams ?? []), upstream])], repeat });
const forgetAvoided = (key: string): void => remember(AVOIDED, key, { upstreams: [], repeat: AVOIDED.get(key)?.repeat });

// Text the model writes for a reader ends the hold at once (its harness shows it live): that answer goes on unjudged.
const VISIBLE_TEXT = "response.output_text.delta";
type Held = { chunks: Uint8Array[]; whole: boolean; why?: "visible" | "timeout" | "size"; reader: ReadableStreamDefaultReader<Uint8Array>; pending?: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> | undefined; failed?: unknown };
// An answer read ahead before any of it goes on: `whole` when it ended inside the bound, else what is left to read (`pending`:
// the read in flight when the time ran out; `why`: the intentional release on visible text, the hold bound, or the size bound;
// `failed`: the stream broke).
async function hold(body: ReadableStream<Uint8Array>, ms: number): Promise<Held> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + ms;
  const dec = new TextDecoder();
  let visible = false;
  const parser = createParser({ onEvent: (e) => void (visible ||= e.event === VISIBLE_TEXT || e.data.includes(`"type":"${VISIBLE_TEXT}"`)) });
  let size = 0;
  let pending: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> | undefined;
  try {
    while (size < JSON_MAX) {
      pending ??= reader.read();
      const left = deadline - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = left > 0 ? await Promise.race([pending, new Promise<undefined>((ok) => (timer = setTimeout(() => ok(undefined), left)))]) : undefined;
      clearTimeout(timer);
      if (!r) return { chunks, whole: false, why: "timeout", reader, pending };
      pending = undefined;
      if (r.done) return { chunks, whole: true, reader };
      chunks.push(r.value);
      size += r.value.byteLength;
      parser.feed(dec.decode(r.value, { stream: true }));
      if (visible) return { chunks, whole: false, why: "visible", reader };
    }
    return { chunks, whole: false, why: "size", reader };
  } catch (failed) {
    return { chunks, whole: false, reader, failed };
  }
}

// A held answer as the box gets it: what was read ahead, then the rest as it comes. A box that hangs up cancels the
// reader, which reads the answer to its end and bills it.
function replay(res: Response, h: Held): Response {
  const queue = [...h.chunks];
  let pending = h.pending;
  const stream = new ReadableStream<Uint8Array>({
    async pull(c) {
      const next = queue.shift();
      if (next) return c.enqueue(next);
      if (h.failed !== undefined) return c.error(h.failed);
      if (h.whole) return c.close();
      try {
        const r = await (pending ?? h.reader.read());
        pending = undefined;
        if (r.done) c.close();
        else c.enqueue(r.value);
      } catch (e) {
        c.error(e);
      }
    },
    cancel: (why) => h.reader.cancel(why),
  });
  return new Response(stream, { status: res.status, headers: res.headers });
}

// The tools a request offers whose schema requires arguments, as `<namespace>/<name>` (Codex groups MCP tools in a namespace).
function needsArguments(tools: unknown): Set<string> {
  const out = new Set<string>();
  const add = (t: unknown, ns: string) => {
    if (!isMap(t)) return;
    if (t["type"] === "namespace" && Array.isArray(t["tools"])) {
      for (const m of t["tools"]) add(m, typeof t["name"] === "string" ? t["name"] : "");
      return;
    }
    const p = t["parameters"];
    if (t["type"] === "function" && typeof t["name"] === "string" && isMap(p) && Array.isArray(p["required"]) && p["required"].length > 0) out.add(`${ns}/${t["name"]}`);
  };
  if (Array.isArray(tools)) for (const t of tools) add(t, "");
  return out;
}

const noArguments = (a: unknown): boolean => {
  if (typeof a !== "string") return false;
  if (!a.trim()) return true;
  try {
    const v: unknown = JSON.parse(a);
    return isMap(v) && Object.keys(v).length === 0;
  } catch {
    return false;
  }
};

// `GET /api/v1/models` for a harness sizing its context: the session's own models, as the loaded list prices them.
export function modelList(models: readonly string[], price: GatewayDeps["price"], provider: BoxProvider = "openrouter"): Response {
  return Response.json({
    object: "list",
    data: models.map((id) => {
      const p = price(id, provider);
      return { id, object: "model", ...(typeof p === "string" ? {} : { max_completion_tokens: p.output }) };
    }),
  });
}
