import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { AttemptId } from "../../src/kinds/index.ts";
import { OPENROUTER_WEB_SEARCH_TOKENS, OPENROUTER_WEB_SEARCH_USD, ZDR_ROUTING } from "../../src/models/index.ts";
import { taskSpentUsd } from "../../src/policy/index.ts";
import { agentRuns, launcherClient } from "../../src/sandbox/index.ts";
import { answer, fnCall, type Reply } from "../fake-openrouter.ts";
import { until } from "../until.ts";
import { cleanup, closeAll, limits, MODEL, PRICE, sse, world, type World, type WorldOpts } from "../gateway-world.ts";

// The model half of the sandbox listener: what a box's model call sends upstream, what each upstream answer becomes for the
// box, and what it costs. Every upstream fixture is kept as the vendor sends it.

afterEach(closeAll);

// A scripted upstream for what the fake server cannot do: comments, raw sockets, counting what arrives.
function upstream(handler: (n: number, req: Request) => Response | Promise<Response>) {
  const state = { n: 0 };
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (req) => handler(++state.n, req) });
  cleanup.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, count: () => state.n };
}
const enc = new TextEncoder();
const frame = (e: Record<string, unknown>) => enc.encode(`data: ${JSON.stringify(e)}\n\n`);
const okStream = (gen = "gen-ok") => new Response(new ReadableStream({ start: (c) => (c.enqueue(frame({ type: "response.created", response: { id: gen } })), c.enqueue(frame({ type: "response.output_text.delta", delta: "hi" })), c.enqueue(frame({ type: "response.completed", response: { id: gen, usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } })), c.close()) }), { headers: { "content-type": "text/event-stream" } });

const runState = async (w: World) => (await w.db.store.pool.query("select run_state from core.sandboxes where id = $1", [w.sbx])).rows[0]?.run_state;

// One box call: the fake OpenRouter's next answer when it names one, its body (a streamed Responses call by default) and what the box must see. A function step acts between calls.
type Ask = { reply?: Reply; path?: string; body?: Record<string, unknown>; status?: number; error?: Record<string, unknown>; has?: string; lacks?: string; abortMs?: number; withinMs?: number; atLeastMs?: number; /** The gateway cuts this stream: its read may fail. */ cut?: true };
type Spend = { now?: true; want: Record<string, unknown>[] };
type Row = {
  title: string;
  world?: WorldOpts;
  /** The fake OpenRouter's answers, in order. */
  replies?: Reply[];
  /** A scripted upstream instead, for what the fake cannot send. */
  serve?: (n: number) => Response | Promise<Response>;
  asks: (Ask | ((w: World) => Promise<unknown>))[];
  /** Waited before counting, so a call made late would be counted. */
  quietMs?: number;
  /** How many requests reached the upstream. */
  upstream?: number;
  /** The call's spend rows (`records`: every try; `children`: cost and generation): read at once (`now`) or once they match. */
  records?: Spend;
  children?: Spend;
  runState?: Record<string, unknown>;
  then?: (w: World, upstreamCount: () => number) => Promise<void>;
  timeout?: number;
};

async function ask(w: World, a: Ask) {
  if (a.reply) w.or.reply(a.reply);
  const signal = a.abortMs === undefined ? undefined : AbortSignal.timeout(a.abortMs);
  const t0 = Date.now();
  if (signal) return void (await w.post(a.path ?? "/api/v1/responses", a.body ?? { model: MODEL, input: "a", stream: true }, w.headers(), signal).catch(() => undefined));
  const r = await w.post(a.path ?? "/api/v1/responses", a.body ?? { model: MODEL, input: "a", stream: true });
  if (a.status !== undefined) expect(r.status).toBe(a.status);
  if (a.error) expect(((await r.json()) as { error: unknown }).error).toMatchObject(a.error);
  else {
    const text = a.cut ? await r.text().catch(() => "") : await r.text();
    if (a.has !== undefined) expect(text).toContain(a.has);
    if (a.lacks !== undefined) expect(text).not.toContain(a.lacks);
  }
  if (a.withinMs !== undefined) expect(Date.now() - t0).toBeLessThan(a.withinMs);
  if (a.atLeastMs !== undefined) expect(Date.now() - t0).toBeGreaterThanOrEqual(a.atLeastMs);
}

// On a copy: a passing toMatchObject writes the asymmetric matchers into what it received.
const matches = (rows: unknown[], want: unknown[]) => {
  try {
    expect(rows).toHaveLength(want.length);
    expect(structuredClone(rows)).toMatchObject(want);
    return true;
  } catch {
    return false;
  }
};
async function spend(read: () => Promise<unknown[]>, s: Spend) {
  const rows = s.now ? await read() : await until("the spend rows match", async () => ((r) => (matches(r, s.want) ? r : undefined))(await read()));
  expect(rows).toHaveLength(s.want.length);
  expect(rows).toMatchObject(s.want);
}

const credits = { error: { code: 402, message: "Insufficient credits" } };
// OpenRouter's 402 for an output bound the key's remaining credit can't buy.
const cannotAfford = (tokens: number): Reply => ({ status: 402, body: JSON.stringify({ error: { code: 402, message: `This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford ${tokens}.` } }) });
const zdrRefusal = { error: { code: 404, message: "No endpoints found matching your data policy (Zero data retention). Configure: https://openrouter.ai/settings/privacy" } };
const deferralRefusal = { error: { code: 400, message: "No endpoint supports deferred tools for this model." } };

// What a box sees, and what is recorded, for each answer an upstream gives.
const rows: Row[] = [
  {
    title: "gateway takes a role a review combo names as the model it resolves to",
    replies: [sse({ type: "response.created", response: { id: "gen-r2" } }, { type: "response.completed", response: { id: "gen-r2", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } } })],
    asks: [{ body: { model: "role:checker", input: "hi", stream: true }, status: 200 }],
    then: async (w) => expect(w.or.requests[0]?.body["model"]).toBe(MODEL),
  },
  {
    title: "a run with only the kernel's tools offers its model nothing its own computer would run",
    world: { spec: { toolless: true } },
    asks: [
      ...[{ type: "function", name: "exec_command" }, { type: "custom", name: "apply_patch" }, { type: "web_search" }, { type: "namespace", name: "mcp__other", tools: [] }].map((tool) => ({ body: { model: MODEL, input: "a", stream: true, tools: [{ type: "namespace", name: "mcp__aidenhq", tools: [] }, tool] }, status: 400, error: { type: "request" } })),
      { body: { model: MODEL, input: "a", stream: true, tools: [{ type: "namespace", name: "mcp__aidenhq", tools: [] }, { type: "function", name: "request_user_input" }] }, status: 200 },
    ],
    upstream: 1,
  },
  {
    title: "an error answer is typed: a refusal costs nothing and a 5xx that named a generation may have run, so it is never replayed",
    asks: [
      { reply: { status: 400, body: JSON.stringify({ error: { message: "bad request" } }) }, body: { model: MODEL, input: "a" }, status: 400, error: { type: "request" } },
      // A refusal that named a generation ran nothing either: the gateway asks again, and the box sees only the answer.
      { reply: { status: 429, headers: { "x-generation-id": "gen-429", "retry-after": "0" }, body: JSON.stringify({ error: { message: "temporarily rate-limited upstream", code: 429 } }) }, body: { model: MODEL, input: "b", stream: true }, status: 200 },
      // A 5xx that named one is over but unpriced, and not replayed.
      { reply: { status: 503, headers: { "x-generation-id": "gen-503" }, body: JSON.stringify({ error: { message: "overloaded", code: 503 } }) }, body: { model: MODEL, input: "c" }, status: 400, error: { type: "ambiguous" } },
    ],
    upstream: 4,
    records: {
      now: true,
      want: [
        { status: "settled", outcome: "request", http_status: 400, generation_id: null },
        { status: "settled", outcome: "transient", http_status: 429, generation_id: "gen-429" },
        { status: "settled", outcome: "ok", http_status: 200, generation_id: null },
        { status: "estimated", outcome: "ambiguous", http_status: 503, generation_id: "gen-503" },
      ],
    },
  },
  // A run does not wait out a retryable outcome itself; the gateway is the one place it is waited out.
  {
    title: "a run's model call rides out rate limits and transient errors with no attempt cap, and ends only on a non-retryable error",
    replies: [
      { status: 429, headers: { "retry-after": "0" }, body: JSON.stringify({ error: { message: "temporarily rate-limited upstream", code: 429 } }) },
      { status: 503, body: JSON.stringify({ error: { message: "upstream unavailable", code: 503 } }) },
      sse({ type: "response.created", response: { id: "gen-ok" } }, { type: "response.completed", response: { id: "gen-ok", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } } }),
    ],
    asks: [
      { body: { model: MODEL, input: "review", stream: true }, status: 200 },
      async (w) => expect(w.or.requests).toHaveLength(3),
      // A sign-in or request error is final: one upstream call, answered typed, never waited on.
      { reply: { status: 401, body: JSON.stringify({ error: { message: "refused", code: 401 } }) }, body: { model: MODEL, input: "review" }, status: 400, error: { type: "provider_signed_out" } },
      { reply: { status: 400, body: JSON.stringify({ error: { message: "refused", code: 400 } }) }, body: { model: MODEL, input: "review" }, status: 400, error: { type: "request" } },
    ],
    upstream: 5,
    timeout: 60_000,
  },
  {
    title: "a 402 costs nothing in every shape the vendor sends it: an answer, a typed stream failure, a chat-shaped error chunk",
    asks: [
      { reply: { status: 402, headers: { "x-generation-id": "gen-402a" }, body: JSON.stringify(credits) }, body: { model: MODEL, input: "a" }, status: 400, error: { type: "provider_paused" } },
      { reply: sse({ type: "response.created", response: { id: "gen-402b" } }, { type: "response.failed", response: { id: "gen-402b", status: "failed", error: { code: 402, message: "Insufficient credits" } } }), body: { model: MODEL, input: "b", stream: true }, has: "response.failed" },
      // OpenRouter's mid-stream failure carries no event type: the id, a finish reason and a top-level error.
      { reply: sse({ id: "gen-402c", choices: [{ delta: { role: "assistant", content: "" } }] }, { id: "gen-402c", choices: [{ finish_reason: "error", delta: { content: "" } }], error: credits.error }), body: { model: MODEL, input: "c", stream: true }, has: "Insufficient credits" },
    ],
    children: {
      want: [
        { status: "settled", cost: 0, generation_id: "gen-402a" },
        { status: "settled", cost: 0, generation_id: "gen-402b" },
        { status: "settled", cost: 0, generation_id: "gen-402c" },
      ],
    },
    // The vendor's quota 402 is never the install's own spend refusal.
    then: async (w) => expect((await runState(w))?.spendLimit).toBeUndefined(),
  },
  {
    title: "the install's own spend refusal is 402 spend_limit, stamped on the run state, and cleared by a later admitted call",
    replies: [sse({ type: "response.created", response: { id: "gen-limit-ok" } }, { type: "response.output_text.delta", delta: "hi" }, { type: "response.completed", response: { id: "gen-limit-ok", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } } })],
    asks: [
      async (w) => {
        await w.db.owner.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, cost_usd, component) values ($1, 'limit', 'limit', 1, 'settled', 0, 100, 'sandbox')", [w.ws]));
      },
      { body: { model: MODEL, input: "a", stream: true }, status: 402, error: { code: 402, type: "spend_limit", message: expect.stringContaining("spend limit") } },
      async (w) => {
        expect(await runState(w)).toMatchObject({ spendLimit: { message: expect.stringContaining("spend limit") } });
        await w.db.owner.tx((tx) => tx.query("update core.spend set cost_usd = 0 where workspace_id = $1 and effect_key = 'limit'", [w.ws]));
      },
      { body: { model: MODEL, input: "b", stream: true }, status: 200, has: "hi" },
    ],
    upstream: 1,
    then: async (w) => expect((await runState(w))?.spendLimit).toBeUndefined(),
  },
  {
    title: "a later non-spend admission refusal clears an earlier spend-limit marker",
    asks: [
      async (w) => {
        await w.db.owner.tx((tx) => tx.query("insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, cost_usd, component) values ($1, 'limit', 'limit', 1, 'settled', 0, 100, 'sandbox')", [w.ws]));
      },
      { body: { model: MODEL, input: "a", stream: true }, status: 402, error: { code: 402, type: "spend_limit" } },
      async (w) => {
        expect(await runState(w)).toMatchObject({ spendLimit: { id: expect.any(String) } });
        // The install has room again, but the task's own cap is exceeded: the next refusal is task_limit, not spend_limit.
        await w.db.owner.tx(async (tx) => {
          await tx.query("update core.spend set cost_usd = 0 where workspace_id = $1 and effect_key = 'limit'", [w.ws]);
          await tx.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, component) values ($1, $2, 'cap', 'cap', 1, 'settled', 0, 60, 'sandbox')", [w.ws, w.ref.attempt]);
        });
      },
      { body: { model: MODEL, input: "b", stream: true }, status: 402, error: { code: 402, type: "task_limit" } },
    ],
    then: async (w) => expect((await runState(w))?.spendLimit).toBeUndefined(),
  },
  {
    title: "a 502 and a 503 that name no generation are asked again by the gateway, honouring Retry-After; each try is its own recorded row",
    serve: (n) => (n === 1 ? new Response(JSON.stringify({ error: { message: "Bad Gateway: Unknown error" } }), { status: 502 }) : n === 2 ? new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503, headers: { "retry-after": "1" } }) : okStream()),
    asks: [{ status: 200, has: "hi", atLeastMs: 1_000 }],
    upstream: 3,
    records: {
      want: [
        { status: "settled", outcome: "transient", http_status: 502 },
        { status: "settled", outcome: "transient", http_status: 503 },
        { status: "settled", outcome: "ok", http_status: 200, latency_ms: expect.any(Number), first_token_ms: expect.any(Number) },
      ],
    },
  },
  {
    title: "a model with no zero-data-retention route fails fast as model_unavailable, is remembered, and is asked again once the memory clears",
    serve: (n) => (n === 1 ? new Response(JSON.stringify(zdrRefusal), { status: 404 }) : okStream()),
    asks: [
      { status: 400, error: { type: "model_unavailable", message: expect.stringContaining("data policy") } },
      { body: { model: MODEL, input: "b", stream: true }, error: { type: "model_unavailable" } },
    ],
    upstream: 1,
    records: { now: true, want: [{ status: "settled", outcome: "model_unavailable" }] },
    // A price refresh (or the entry's age) forgets it: the model is tried again.
    then: async (w, count) => {
      w.memory.clear();
      expect((await w.post("/api/v1/responses", { model: MODEL, input: "c", stream: true })).status).toBe(200);
      expect(count()).toBe(2);
    },
  },
  {
    title: "a stream that sent an event and then ended with no output is ambiguous even when it named no generation of ours",
    serve: (n) => (n === 1 ? new Response(new ReadableStream({ start: (c) => (c.enqueue(frame({ type: "response.created", response: { id: "resp_plan1" } })), c.close()) }), { headers: { "content-type": "text/event-stream" } }) : okStream()),
    asks: [{ error: { type: "ambiguous" } }],
    upstream: 1,
  },
  {
    title: "a stream that sent nothing is asked again",
    serve: (n) => (n === 1 ? new Response(new ReadableStream({ start: (c) => c.close() }), { headers: { "content-type": "text/event-stream" } }) : okStream()),
    asks: [{ status: 200 }],
    upstream: 2,
    records: { now: true, want: [{ outcome: "transient" }, { outcome: "ok" }] },
  },
  {
    title: "an announced empty item is not the first token: the first-output deadline keeps running",
    world: { gw: { firstTokenMs: 5_000, idleMs: 300 } },
    serve: () => new Response(new ReadableStream({ async start(c) {
      c.enqueue(frame({ type: "response.created", response: { id: "gen-slow" } }));
      c.enqueue(frame({ type: "response.output_item.added", item: { type: "message", role: "assistant", content: [] } }));
      await Bun.sleep(900); // sleep: a slow vendor, past the idle deadline before its first output
      c.enqueue(frame({ type: "response.output_text.delta", delta: "late" }));
      c.enqueue(frame({ type: "response.completed", response: { id: "gen-slow", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } }));
      c.close();
    } }), { headers: { "content-type": "text/event-stream" } }),
    asks: [{ status: 200, has: "late" }],
  },
  {
    title: "an agent run's terminal provider answer is kept in its run state as the typed outcome",
    world: { agent: {} },
    serve: () => new Response(JSON.stringify({ error: { code: 404, message: "No endpoints found matching your data policy (Zero data retention)." } }), { status: 404 }),
    asks: [{ status: 400 }],
    runState: { provider: { kind: "model_unavailable", message: expect.stringContaining("data policy") } },
  },
  {
    title: "a call that was sent and got no answer is ambiguous: asked once, never replayed, its hold stays",
    world: { gw: { firstTokenMs: 300 } },
    serve: () => new Promise<Response>(() => undefined),
    asks: [{ status: 400, error: { type: "ambiguous" } }],
    quietMs: 300,
    upstream: 1,
    records: { now: true, want: [{ status: "reserved", outcome: "ambiguous" }] },
  },
  // Only comments, forever: the first-token deadline passes.
  {
    title: "keep-alive comments never defeat the first-token deadline",
    world: { gw: { firstTokenMs: 400, idleMs: 400 } },
    serve: () => new Response(new ReadableStream({ start: (c) => void setInterval(() => { try { c.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n")); } catch { /* closed */ } }, 30) }), { headers: { "content-type": "text/event-stream" } }),
    asks: [{ error: { type: "ambiguous" }, withinMs: 5_000 }],
    upstream: 1,
  },
  // Output, then only comments: the stream is cut at the idle deadline, not kept alive.
  {
    title: "keep-alive comments never defeat the idle deadline",
    world: { gw: { firstTokenMs: 400, idleMs: 400 } },
    serve: () => new Response(new ReadableStream({ start: (c) => { c.enqueue(frame({ type: "response.created", response: { id: "gen-q" } })); c.enqueue(frame({ type: "response.output_text.delta", delta: "hi" })); setInterval(() => { try { c.enqueue(enc.encode(": ping\n\n")); } catch { /* closed */ } }, 30); } }), { headers: { "content-type": "text/event-stream" } }),
    asks: [{ withinMs: 5_000, cut: true }],
    then: async (w) => expect(await until("the cut call is closed", async () => (await w.records()).find((c) => c.status !== "reserved"))).toMatchObject({ outcome: "ambiguous", first_token_ms: expect.any(Number) }),
  },
  {
    title: "a ChatGPT 403 is the request's, never a lost sign-in: no pause is recorded for the run",
    world: { agent: {}, provider: "chatgpt", chatgpt: () => new Response(JSON.stringify({ error: { message: "Forbidden" } }), { status: 403 }) },
    asks: [{ status: 400, error: { type: "request" } }],
    runState: { provider: { kind: "request" } },
    then: async (w) => expect((await runState(w))?.paused).toBeUndefined(),
  },
  {
    title: "a ChatGPT 401 is a lost sign-in",
    world: { agent: {}, provider: "chatgpt", chatgpt: () => new Response(JSON.stringify({ error: { message: "expired" } }), { status: 401 }) },
    asks: [{ error: { type: "provider_signed_out" } }],
  },
  {
    title: "a provider's plan limit pauses an agent run: the box is told not to retry and its run state says when it resets",
    world: { agent: {}, provider: "chatgpt", chatgpt: () => new Response(JSON.stringify({ error: { code: "usage_limit_reached", resets_at: 2_000_000_000 } }), { status: 429, headers: { "content-type": "application/json" } }) },
    asks: [{ status: 400, error: { type: "provider_paused" } }],
    runState: { paused: { kind: "quota", message: expect.any(String) } },
  },
  {
    title: "a plan limit reported inside a 200 stream pauses the run too, and the event itself goes on and ends the turn",
    world: { agent: {}, provider: "chatgpt", chatgpt: () => new Response(`data: ${JSON.stringify({ type: "response.failed", response: { id: "resp_f", error: { code: "usage_limit_reached", message: "limit" } } })}\n\n`, { headers: { "content-type": "text/event-stream" } }) },
    asks: [{ has: "response.failed" }],
    runState: { paused: { kind: "quota" } },
  },
  {
    title: "a call refused for its output bound alone is asked again at what the credit buys, and nothing pauses",
    world: { agent: {} },
    replies: [cannotAfford(2000)],
    asks: [{ status: 200 }],
    then: async (w) => {
      expect(w.or.requests.map((r) => r.body["max_output_tokens"])).toEqual([expect.any(Number), 2000]);
      expect((await runState(w))?.paused).toBeUndefined();
    },
  },
  {
    title: "the same refusal inside the stream, before any output, is asked again at what the credit buys",
    replies: [{ events: [{ type: "response.created" }, { type: "error", code: 402, message: "This request requires more credits, or fewer max_tokens. You can only afford 2000." }] }],
    asks: [{ status: 200, lacks: "can only afford" }],
    then: async (w) => expect(w.or.requests.map((r) => r.body["max_output_tokens"])).toEqual([expect.any(Number), 2000]),
  },
  {
    title: "a harness's own output bound is never lowered: the call is the request's refusal",
    world: { agent: {} },
    replies: [cannotAfford(2000)],
    asks: [{ body: { model: MODEL, input: "a", stream: true, max_output_tokens: 3000 }, status: 400, error: { type: "request" } }],
    then: async (w) => expect(w.or.requests).toHaveLength(1),
  },
  {
    title: "credit that buys less than the least output bound is out of credit: the run pauses, and calls go through again after a top-up",
    world: { agent: {} },
    asks: [{ reply: cannotAfford(300), status: 400, error: { type: "provider_paused" } }, async (w) => expect((await runState(w))?.paused).toMatchObject({ kind: "quota" }), { status: 200 }],
  },
  {
    title: "a box that goes away while an upstream answers with a deferral refusal gets no corrected second call",
    // sleep: a slow vendor, answering after the box went away
    serve: async () => (await Bun.sleep(500), new Response(JSON.stringify(deferralRefusal), { status: 400 })),
    asks: [{ body: { model: MODEL, input: "a", stream: true, tools: [{ type: "function", name: "exec_command" }] }, abortMs: 150 }],
    quietMs: 1_000,
    upstream: 1,
  },
  {
    title: "a box that goes away while the gateway waits out a Retry-After causes no further call or child row",
    serve: () => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "retry-after": "5" } }),
    asks: [{ abortMs: 400 }],
    quietMs: 1_200,
    upstream: 1,
    records: { now: true, want: [{}] },
  },
  {
    title: "a call for a provider whose list never loaded fails loudly as transient, with no upstream call and no wait",
    world: { spec: { models: [MODEL, "openai/gpt-late"] }, price: (m) => (m === MODEL ? PRICE : m === "openai/gpt-late" ? "cold" : "unlisted") },
    asks: [{ body: { model: "openai/gpt-late", input: "a", stream: true }, status: 400, error: { type: "transient", cold: true, message: expect.stringContaining("no model list") }, withinMs: 2_000 }],
    upstream: 0,
    children: { now: true, want: [] },
  },
  {
    title: "a model no upstream serves with the deferral protocol is asked again without it, and never asked again",
    world: { spec: { models: [MODEL, "openai/gpt-nodefer"] }, price: (m) => (m === MODEL || m === "openai/gpt-nodefer" ? PRICE : "unlisted") },
    replies: [{ status: 400, body: JSON.stringify(deferralRefusal) }, { events: answer("fine") }, { events: answer("ok") }, { events: answer("ok") }],
    asks: [
      { body: { model: "openai/gpt-nodefer", input: "a", stream: true, tools: [{ type: "function", name: "exec_command" }] }, has: "fine" },
      { body: { model: "openai/gpt-nodefer", input: "b", stream: true, tools: [{ type: "function", name: "exec_command" }] } },
      // Another model still asks.
      { body: { model: MODEL, input: "c", stream: true, tools: [{ type: "function", name: "exec_command" }] } },
    ],
    then: async (w) => {
      expect(w.or.requests.map((r) => r.body["deferred_tools"] !== undefined)).toEqual([true, false, false, true]);
      // The refused try was our own shape, corrected: no call outcome is recorded for it (it is no model failure).
      const { rows } = await w.db.owner.tx((tx) => tx.query("select outcome, http_status from core.spend where workspace_id = $1 and outcome is not null", [w.ws]));
      expect(rows.some((r) => r.outcome === "request")).toBe(false);
    },
  },
  {
    title: "a revoked web.search grant turns an agent box's hosted search off on its next call",
    world: { agent: {} },
    replies: [{ status: 200, body: JSON.stringify({ id: "gen-w2", object: "response", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } }), headers: { "content-type": "application/json" } }],
    asks: [
      { body: { model: MODEL, input: "a", tools: [{ type: "web_search" }] }, status: 200 },
      (w) => w.db.owner.tx((tx) => tx.query("delete from core.grants where connection = 'web'")),
      { body: { model: MODEL, input: "a", tools: [{ type: "web_search" }] }, status: 200 },
    ],
    then: async (w) => expect(w.or.requests.at(-1)?.body["tools"]).toEqual([]),
  },
];

for (const row of rows) {
  test(row.title, async () => {
    const up = row.serve ? upstream(row.serve) : undefined;
    const w = await world({ ...row.world, ...(up ? { upstream: up.url } : {}) });
    if (row.replies) w.or.reply(...row.replies);
    const count = () => up?.count() ?? w.or.requests.length;
    for (const a of row.asks) await (typeof a === "function" ? a(w) : ask(w, a));
    if (row.quietMs) await Bun.sleep(row.quietMs); // sleep: a call that must not come has its window to arrive
    if (row.upstream !== undefined) expect(count()).toBe(row.upstream);
    if (row.records) await spend(w.records, row.records);
    if (row.children) await spend(w.children, row.children);
    if (row.runState) expect(await runState(w)).toMatchObject(row.runState);
    await row.then?.(w, count);
  }, row.timeout);
}

// A request that began before a spend refusal must not clear that refusal's marker when another call admits it later:
// otherwise the harness exit on the refusal is read as a generic harness failure and the run neither resumes nor pages.
test("an admitted call that began before a spend refusal leaves the newer marker in place", async () => {
  const w = await world();
  w.or.reply(sse({ type: "response.created", response: { id: "gen-late" } }, { type: "response.completed", response: { id: "gen-late", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } } }));
  await w.db.owner.pool.query("update core.sandboxes set run_state = jsonb_build_object('spendLimit', jsonb_build_object('message', 'earlier refusal', 'id', 'old')) where id = $1", [w.sbx]);
  const holder = await w.db.owner.pool.connect();
  try {
    await holder.query("begin");
    await holder.query("select 1 from core.sandboxes where workspace_id = $1 and id = $2 for update", [w.ws, w.sbx]);
    // The request reads the old marker and reaches admission, where its clear waits on the row.
    const response = w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
    await until("the request waits to clear its old marker", async () => (await holder.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()")).rowCount === 1);
    // Another call's refusal writes a fresh marker before the first request's clear runs.
    await holder.query("update core.sandboxes set run_state = jsonb_build_object('spendLimit', jsonb_build_object('message', 'new refusal', 'id', 'new')) where workspace_id = $1 and id = $2", [w.ws, w.sbx]);
    await holder.query("commit");
    const r = await response;
    expect(r.status).toBe(200);
    await r.text();
    expect((await runState(w))?.spendLimit).toMatchObject({ id: "new" });
  } finally {
    holder.release();
  }
});

// A non-spend refusal from a request that began before a spend refusal must not erase that newer marker either.
test("an older task-limit refusal leaves a newer spend marker in place", async () => {
  const w = await world();
  await w.db.owner.pool.query("update core.sandboxes set run_state = jsonb_build_object('spendLimit', jsonb_build_object('message', 'earlier refusal', 'id', 'old')) where id = $1", [w.sbx]);
  // The task is over its cap while the install still has room, so admission refuses with task_limit.
  await w.db.owner.pool.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, component) values ($1, $2, 'cap', 'cap', 1, 'settled', 0, 60, 'sandbox')", [w.ws, w.ref.attempt]);
  const holder = await w.db.owner.pool.connect();
  try {
    await holder.query("begin");
    await holder.query("select 1 from core.sandboxes where workspace_id = $1 and id = $2 for update", [w.ws, w.sbx]);
    const response = w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
    await until("the refusal waits to clear its old marker", async () => (await holder.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()")).rowCount === 1);
    await holder.query("update core.sandboxes set run_state = jsonb_build_object('spendLimit', jsonb_build_object('message', 'new refusal', 'id', 'new')) where workspace_id = $1 and id = $2", [w.ws, w.sbx]);
    await holder.query("commit");
    const r = await response;
    expect(r.status).toBe(402);
    expect(((await r.json()) as { error: { type: string } }).error.type).toBe("task_limit");
    expect((await runState(w))?.spendLimit).toMatchObject({ id: "new" });
  } finally {
    holder.release();
  }
});


test("gateway forces ZDR and the model list", async () => {
  const w = await world();
  // The body tries to unset ZDR, add a fallback model and buy a plugin.
  w.or.reply(sse({ type: "response.created", response: { id: "gen-r1" } }, { type: "response.completed", response: { id: "gen-r1", usage: { input_tokens: 10, output_tokens: 5, cost: 0.01 } } }));
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "hi", stream: true, provider: { allow_fallbacks: true, data_collection: "allow" }, models: ["openai/gpt-x"], plugins: [{ id: "web" }] });
  expect(r.status).toBe(200);
  expect(await r.text()).toContain("response.completed");
  const sent = w.or.requests[0];
  expect(sent?.path).toBe("/responses");
  expect(sent?.body["provider"]).toEqual({ ...ZDR_ROUTING });
  expect(sent?.body["store"]).toBe(false);
  expect(sent?.body["models"]).toBeUndefined();
  expect(sent?.body["plugins"]).toBeUndefined();
  expect(sent?.headers.get("authorization")).toBe("Bearer or-key");

  // A model outside the session's list: refused, and nothing goes upstream.
  const no = await w.post("/api/v1/chat/completions", { model: "openai/gpt-sol", messages: [] });
  expect(no.status).toBe(400);
  expect(((await no.json()) as { error: { type: string } }).error.type).toBe("model_not_allowed");
  expect(w.or.requests).toHaveLength(1);

  // Chat and Messages shapes pass with their streams intact.
  w.or.reply(sse({ id: "gen-c1", choices: [{ delta: { content: "hey" } }] }, { id: "gen-c1", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, cost: 0.002 } }));
  const chat = await w.post("/api/v1/chat/completions", { model: MODEL, messages: [{ role: "user", content: "hi" }], stream: true, modalities: ["text", "image"] });
  expect(await chat.text()).toContain('"content":"hey"');
  w.or.reply(
    sse(
      { type: "message_start", message: { id: "gen-m1", usage: { input_tokens: 4, cache_read_input_tokens: 1 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "yo" } },
      { type: "message_delta", usage: { input_tokens: null, cache_read_input_tokens: null, output_tokens: 3 } },
      { type: "message_stop" },
    ),
  );
  const msg = await fetch(`${w.http.url}/sandbox/api/v1/messages?beta=true`, {
    method: "POST",
    headers: { ...w.headers(), "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219,some-paid-beta" },
    body: JSON.stringify({ model: MODEL, messages: [], max_tokens: 100, stream: true, speed: "fast", provider: { zdr: false } }),
  });
  expect(await msg.text()).toContain('"text":"yo"');
  const m = w.or.requests[2];
  expect(m?.path).toBe("/messages");
  expect(m?.body["speed"]).toBeUndefined();
  expect(w.or.requests[1]?.body["modalities"]).toBeUndefined();
  expect(m?.body["provider"]).toEqual({ ...ZDR_ROUTING });
  expect(m?.headers.get("anthropic-beta")).toBe("claude-code-20250219");
  // A server tool is billed outside the reservation: dropped, and the call still goes up.
  w.or.reply(sse({ type: "message_start", message: { id: "gen-m2", usage: { input_tokens: 2 } } }, { type: "message_delta", usage: { output_tokens: 1 } }, { type: "message_stop" }));
  const tool = await w.post("/api/v1/messages", { model: MODEL, messages: [], max_tokens: 10, stream: true, tools: [{ type: "web_search_20250305", name: "web_search" }] });
  expect(tool.status).toBe(200);
  await tool.text();
  expect(w.or.requests[3]?.body["tools"]).toEqual([]);
  const kids = await until("four calls settled", async () => {
    const k = await w.children();
    return k.filter((c) => c.status === "settled").length === 4 ? k : undefined;
  });
  // The Messages call is priced from its kept input counts (4 uncached, 1 cache read, 3 output), never output alone.
  expect(kids[2]?.cost).toBeCloseTo((4 * PRICE.in + 1 * PRICE.cachedIn + 3 * PRICE.out) / 1e6, 12);
});

test("argument loss: the deferral is asked off, an empty call passes through as it came, and the loss is recorded", async () => {
  const w = await world();
  const tools = [{ type: "function", name: "slack_read", parameters: { type: "object", properties: { ch: { type: "string" } }, required: ["ch"] } }];
  w.or.reply({ events: answer("", { items: [fnCall("c1", "slack_read", "{}")] }), headers: { "x-generation-id": "gen-lost1" } });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools });
  // The root cause fix: the request carries the no-deferral ask below the tool limit.
  expect((w.or.requests[0]?.body["deferred_tools"] as { min_deferred_tools?: number } | undefined)?.min_deferred_tools).toBe(100);
  // The empty call reaches the box as it came.
  expect(await r.text()).toContain('"arguments":"{}"');
  // The one request: no second upstream call is made around the loss.
  expect(w.or.requests).toHaveLength(1);
  const lost = await until("the lost call is recorded", async () => {
    const q = (await w.db.store.pool.query("select body from events.log where workspace_id = $1 and kind = 'tool.args_lost'", [w.ws])).rows;
    return q.length ? q : undefined;
  });
  expect(lost.map((q) => q.body)).toEqual([{ agent: "a", model: MODEL, tool: "slack_read", offered: 1 }]);
}, 30_000);

test("every call is bounded by what it reserved", async () => {
  const w = await world();
  // No bound asked: the model's ceiling is written into the body. Chat's two spellings become one.
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-j1", object: "response", usage: { input_tokens: 2, output_tokens: 1, cost: 0.001 } }), headers: { "content-type": "application/json" } });
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a" })).text();
  expect(w.or.requests[0]?.body["max_output_tokens"]).toBe(PRICE.output);
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-j2", object: "chat.completion", usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.002 } }) });
  await (await w.post("/api/v1/chat/completions", { model: MODEL, messages: [], max_completion_tokens: 100, max_output_tokens: 5 })).text();
  expect(w.or.requests[1]?.body["max_tokens"]).toBe(100);
  expect(w.or.requests[1]?.body["max_completion_tokens"]).toBeUndefined();
  // A whole Messages answer is settled from its own usage.
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-j3", type: "message", usage: { input_tokens: 2, output_tokens: 1, cost: 0.003 } }) });
  await (await w.post("/api/v1/messages", { model: MODEL, messages: [], max_tokens: 99999 })).text();
  expect(w.or.requests[2]?.body["max_tokens"]).toBe(PRICE.output);
  // A bound the upstream would refuse is refused here, before anything is reserved.
  expect((await w.post("/api/v1/messages", { model: MODEL, messages: [], max_tokens: 0 })).status).toBe(400);
  // Codex's namespace of client-run functions passes; an entry the gateway cannot run is dropped, never the whole call.
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "namespace", name: "mcp", tools: [{ type: "function", name: "f" }] }] })).text();
  expect(w.or.requests[3]?.body["tools"]).toEqual([{ type: "namespace", name: "mcp", tools: [{ type: "function", name: "f" }] }]);
  // A mixed request keeps the tool the harness runs and drops the vendor's, with a warn line bounded to its type and name.
  const said: string[] = [];
  const record = (...args: unknown[]) => void said.push(args.map(String).join(" "));
  const warn = spyOn(console, "warn").mockImplementation(record);
  try {
    const mixed = { model: MODEL, input: "a", tools: [{ type: "function", name: "f" }, { type: "namespace", name: "mcp", tools: [{ type: "web_search" }] }] };
    const r = await w.post("/api/v1/responses", mixed);
    expect(r.status).toBe(200);
    await r.text();
    expect(w.or.requests[4]?.body["tools"]).toEqual([{ type: "function", name: "f" }]);
    expect(said.filter((line) => line.includes("dropping a tool"))).toEqual([expect.stringContaining("type namespace name mcp")]);
    // The reservation is taken from the request as sent, not from what survives the filter.
    const held = (await w.db.store.pool.query("select reserved_usd::float8 as r from core.spend where workspace_id = $1 and parent_id is not null order by at desc, try desc limit 1", [w.ws])).rows[0]?.r;
    expect(held).toBeCloseTo((Math.ceil(Buffer.byteLength(JSON.stringify(mixed)) / 3) * PRICE.in + PRICE.output * PRICE.out) / 1e6, 9);
  } finally {
    warn.mockRestore();
  }
  for (const [route, tool] of [["responses", { type: "web_search" }], ["chat/completions", { type: "web_search" }]] as const) {
    expect((await w.post(`/api/v1/${route}`, { model: MODEL, input: "a", messages: [], tools: [tool] })).status).toBe(200);
    expect(w.or.requests.at(-1)?.body["tools"]).toEqual([]);
  }
  expect((await w.post("/api/v1/chat/completions", { model: MODEL, messages: [], web_search_options: {} })).status).toBe(200);
  expect(w.or.requests.at(-1)?.body["web_search_options"]).toBeUndefined();
  const kids = await until("the whole answers settled", async () => {
    const k = await w.children();
    return k.slice(0, 3).every((c) => c.status === "settled") && k.length >= 3 ? k : undefined;
  });
  expect(kids.slice(0, 3).map((k) => k.cost)).toEqual([0.001, 0.002, 0.003]);
});

test("a model's catalog ceiling is advertised by /models and written as the output bound, while a lower harness cap still wins", async () => {
  const w = await world({ price: (m) => (m === MODEL ? { ...PRICE, output: 131_072 } : "unlisted") });
  const reply = () => w.or.reply({ status: 200, body: JSON.stringify({ id: `gen-${crypto.randomUUID()}`, object: "response", usage: { input_tokens: 2, output_tokens: 1, cost: 0.001 } }), headers: { "content-type": "application/json" } });
  const list = await (await fetch(`${w.http.url}/sandbox/api/v1/models`, { headers: w.headers() })).json();
  expect(list).toEqual({ object: "list", data: [{ id: MODEL, object: "model", max_completion_tokens: 131_072 }] });
  reply();
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a" })).text();
  expect(w.or.requests[0]?.body["max_output_tokens"]).toBe(131_072);
  const held = (await w.db.store.pool.query("select reserved_usd::float8 as usd from core.spend where parent_id = $1 order by at limit 1", [w.env])).rows[0]?.usd;
  expect(held).toBeCloseTo((Math.ceil(Buffer.byteLength(JSON.stringify({ model: MODEL, input: "a" })) / 3) * PRICE.in + 131_072 * PRICE.out) / 1e6, 9);
  reply();
  await (await w.post("/api/v1/responses", { model: MODEL, input: "b", max_output_tokens: 4096 })).text();
  expect(w.or.requests[1]?.body["max_output_tokens"]).toBe(4096);
});

test("an uncapped output fits the task's remaining budget while explicit caps still refuse or pass unchanged", async () => {
  const w = await world({ price: (model) => model === MODEL ? { ...PRICE, output: 131_072 } : "unlisted" });
  await w.db.owner.tx(async (tx) => {
    await tx.query("update core.spend set reserved_usd = 0.1 where workspace_id = $1 and id = $2", [w.ws, w.env]);
    await tx.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, component) values ($1, $2, 'spent', 'spent', 1, 'settled', 0, 49.8, 'sandbox')", [w.ws, w.ref.attempt]);
  });
  const request = { model: MODEL, input: "a" };
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-fit", object: "response", usage: { input_tokens: 2, output_tokens: 1, cost: 0.001 } }), headers: { "content-type": "application/json" } });
  const first = await w.post("/api/v1/responses", request);
  expect(first.status).toBe(200);
  await first.text();
  const bound = w.or.requests[0]?.body["max_output_tokens"];
  expect(bound).toBe(65_536);
  const reservation = (await w.db.store.pool.query("select reserved_usd::float8 as usd from core.spend where parent_id = $1 order by at limit 1", [w.env])).rows[0]?.usd;
  expect(reservation).toBeCloseTo((Math.ceil(Buffer.byteLength(JSON.stringify(request)) / 3) * PRICE.in + 65_536 * PRICE.out) / 1e6, 9);
  expect((await w.post("/api/v1/responses", { ...request, max_output_tokens: 131_072 })).status).toBe(402);
  expect(w.or.requests).toHaveLength(1);
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-cap", object: "response", usage: { input_tokens: 2, output_tokens: 1, cost: 0.001 } }), headers: { "content-type": "application/json" } });
  const lower = await w.post("/api/v1/responses", { ...request, max_output_tokens: 4096 });
  expect(lower.status).toBe(200);
  await lower.text();
  expect(w.or.requests[1]?.body["max_output_tokens"]).toBe(4096);
});

test("concurrent uncapped calls fit their combined reservations under the task cap", async () => {
  const w = await world({ price: (model) => model === MODEL ? { ...PRICE, output: 131_072 } : "unlisted" });
  await w.db.owner.tx(async (tx) => {
    await tx.query("update core.spend set reserved_usd = 0.1 where workspace_id = $1 and id = $2", [w.ws, w.env]);
    await tx.query("insert into core.spend (workspace_id, attempt_id, effect_key, step, try, status, reserved_usd, cost_usd, component) values ($1, $2, 'spent', 'spent', 1, 'settled', 0, 49.8, 'sandbox')", [w.ws, w.ref.attempt]);
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reply = { status: 200, body: JSON.stringify({ object: "response", usage: { input_tokens: 2, output_tokens: 1, cost: 0.001 } }), headersGate: gate };
  w.or.reply(reply, reply);
  const calls = [w.post("/api/v1/responses", { model: MODEL, input: "a" }), w.post("/api/v1/responses", { model: MODEL, input: "b" })];
  try {
    await until("both calls reach the upstream", async () => w.or.requests.length === 2 || undefined);
    expect(w.or.requests.map((request) => request.body["max_output_tokens"]).sort()).toEqual([32_768, 65_536]);
    const reserved = (await w.db.store.pool.query("select sum(reserved_usd)::float8 as usd from core.spend where parent_id = $1", [w.env])).rows[0]?.usd;
    expect(reserved).toBeLessThanOrEqual(0.2);
  } finally {
    release();
    await Promise.all(calls.map(async (call) => (await call).text()));
  }
});

test("dropped tools: the choice follows the surviving tools and the warnings stay bounded", async () => {
  const w = await world();
  const reply = () => w.or.reply({ status: 200, body: JSON.stringify({ id: `gen-${crypto.randomUUID()}`, object: "response", usage: { input_tokens: 2, output_tokens: 1, cost: 0.001 } }) });

  // An explicit choice that filtering makes unsatisfiable is refused, never silently relaxed into a different call.
  const required = await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "web_search" }], tool_choice: "required" });
  expect(required.status).toBe(400);
  expect(await required.json()).toMatchObject({ error: { type: "bad_request" } });
  const typed = await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "web_search" }], tool_choice: { type: "web_search" } });
  expect(typed.status).toBe(400);
  const messages = await w.post("/api/v1/messages", { model: MODEL, messages: [], max_tokens: 10, tools: [{ type: "web_search_20250305", name: "web_search" }], tool_choice: { type: "tool", name: "web_search" } });
  expect(messages.status).toBe(400);
  expect(w.or.requests).toHaveLength(0);

  // A choice naming a tool that survives is left as the harness wrote it.
  reply();
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "function", name: "f" }, { type: "web_search" }], tool_choice: { type: "function", name: "f" } })).text();
  expect(w.or.requests.at(-1)?.body["tools"]).toEqual([{ type: "function", name: "f" }]);
  expect(w.or.requests.at(-1)?.body["tool_choice"]).toEqual({ type: "function", name: "f" });

  // So is `required` when a tool survives to call.
  reply();
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "function", name: "f" }, { type: "web_search" }], tool_choice: "required" })).text();
  expect(w.or.requests.at(-1)?.body["tool_choice"]).toBe("required");
  expect(w.or.requests.at(-1)?.body["tools"]).toEqual([{ type: "function", name: "f" }]);

  // Chat Completions nests a tool's name under `function`: a choice naming an absent or dropped function is refused,
  // never satisfied by any other surviving function.
  const absent = { model: MODEL, messages: [], tools: [{ type: "function", function: { name: "keep" } }, { type: "web_search" }], tool_choice: { type: "function", function: { name: "gone" } } };
  expect((await w.post("/api/v1/chat/completions", absent)).status).toBe(400);
  // A choice naming the function that survives is left as written.
  reply();
  await (await w.post("/api/v1/chat/completions", { ...absent, tool_choice: { type: "function", function: { name: "keep" } } })).text();
  expect(w.or.requests.at(-1)?.body["tools"]).toEqual([{ type: "function", function: { name: "keep" } }]);
  expect(w.or.requests.at(-1)?.body["tool_choice"]).toEqual({ type: "function", function: { name: "keep" } });

  // A large array of dropped entries writes a bounded number of warnings and one aggregate line.
  const said: string[] = [];
  const record = (...args: unknown[]) => void said.push(args.map(String).join(" "));
  const warn = spyOn(console, "warn").mockImplementation(record);
  try {
    reply();
    const many = Array.from({ length: 40 }, (_, i) => ({ type: "web_search", name: `w${i}` }));
    const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: many });
    expect(r.status).toBe(200);
    await r.text();
    expect(w.or.requests.at(-1)?.body["tools"]).toEqual([]);
  } finally {
    warn.mockRestore();
  }
  expect(said.filter((line) => line.includes("dropping a tool the harness does not run"))).toHaveLength(5);
  expect(said.filter((line) => line.includes("dropping 40 tools the harness does not run"))).toHaveLength(1);
}, 30_000);

test("an agent box searches the web as its agent may: its search goes up as legacy sent it, estimated in the reservation", async () => {
  const w = await world({ agent: {} });
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-w1", object: "response", usage: { input_tokens: 2, output_tokens: 1, cost: 0.01 } }), headers: { "content-type": "application/json" } });
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "function", name: "f" }, { type: "web_search" }] })).text();
  expect(w.or.requests[0]?.body["tools"]).toEqual([{ type: "function", name: "f" }, { type: "web_search" }]);
  // Its reservation held the searches' most cost beside the model's.
  const plain = (Math.ceil(Buffer.byteLength(JSON.stringify({ model: MODEL, input: "a", tools: [{ type: "function", name: "f" }, { type: "web_search" }] })) / 3) * PRICE.in + PRICE.output * PRICE.out) / 1e6;
  const held = await w.db.store.pool.query("select reserved_usd::float8 as r from core.spend where workspace_id = $1 and parent_id is not null order by at limit 1", [w.ws]);
  expect(held.rows[0]?.r).toBeCloseTo(plain + OPENROUTER_WEB_SEARCH_USD + (OPENROUTER_WEB_SEARCH_TOKENS * PRICE.in) / 1e6, 9);
  // On an untrusted task, or for an agent without the web, the vendor's search is dropped and the call still goes up.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "web_search" }] })).status).toBe(200);
  expect(w.or.requests.at(-1)?.body["tools"]).toEqual([]);
  const off = await world({ agent: { web: false } });
  const mixed = { model: MODEL, input: "a", tools: [{ type: "function", name: "f" }, { type: "web_search" }] };
  const r = await off.post("/api/v1/responses", mixed);
  expect(r.status).toBe(200);
  await r.text();
  expect(off.or.requests[0]?.body["tools"]).toEqual([{ type: "function", name: "f" }]);
  // No search is reserved beside the model's own bound.
  const offHeld = (await off.db.store.pool.query("select reserved_usd::float8 as r from core.spend where workspace_id = $1 and parent_id is not null order by at limit 1", [off.ws])).rows[0]?.r;
  expect(offHeld).toBeCloseTo((Math.ceil(Buffer.byteLength(JSON.stringify(mixed)) / 3) * PRICE.in + PRICE.output * PRICE.out) / 1e6, 9);
});

test("harness spend is charged to the parent's envelope", async () => {
  const w = await world();
  for (const n of [1, 2]) {
    w.or.reply({ ...sse({ type: "response.created", response: { id: `gen-s${n}` } }, { type: "response.completed", response: { id: `gen-s${n}`, usage: { input_tokens: 10, output_tokens: 5, cost: 0.04 } } }), firstEventMs: 0 });
  }
  // The first call: read its first event, then look at the child before the stream ends.
  const r1 = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  const reader = r1.body?.getReader();
  await reader?.read();
  const stampedMidStream = (await w.children())[0]?.generation_id ?? null;
  while (!(await reader?.read())?.done);
  await (await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true })).text();
  expect(stampedMidStream).toBe("gen-s1");
  const kids = await until("both children settled", async () => {
    const k = await w.children();
    return k.length === 2 && k.every((c) => c.status === "settled") ? k : undefined;
  });
  expect(kids.map((k) => [k.cost, k.generation_id])).toEqual([
    [0.04, "gen-s1"],
    [0.04, "gen-s2"],
  ]);
  // The ledger counts each child once; the envelope holds only what its children left unused.
  const ledger = Number((await w.db.store.pool.query("select sum(usd)::float8 as usd from core.ledger")).rows[0].usd);
  expect(ledger).toBeCloseTo(5, 6);
});

test("a box hang-up still settles", async () => {
  // An upstream that sends its first event, then holds the rest until the test releases it.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const enc = new TextEncoder();
  const up = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "response.created", response: { id: "gen-h1" } })}\n\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`));
            await held;
            c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "response.completed", response: { id: "gen-h1", usage: { input_tokens: 1, output_tokens: 1, cost: 0.07 } } })}\n\n`));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  cleanup.push(() => up.stop(true));
  const w = await world({ upstream: `http://127.0.0.1:${up.port}` });
  const ac = new AbortController();
  const r = await fetch(`${w.http.url}/sandbox/api/v1/responses`, { method: "POST", headers: { ...w.headers(), "content-type": "application/json" }, body: JSON.stringify({ model: MODEL, input: "a", stream: true }), signal: ac.signal });
  await r.body?.getReader().read();
  ac.abort();
  await Bun.sleep(100); // sleep: the hang-up reaches the gateway, and the held call must still be reserved
  expect((await w.children())[0]).toMatchObject({ status: "reserved", generation_id: "gen-h1" });
  release();
  const kid = await until("the cut call settled", async () => (await w.children()).find((c) => c.status === "settled"));
  expect(kid.cost).toBeCloseTo(0.07, 6);
});

test("a stream that fails before any output costs nothing; one that fails after output is trued up, and one the vendor cannot price yet stops holding its worst case", async () => {
  const w = await world({ trueUp: async (g) => (g === "gen-lag" ? undefined : 0.25) });
  const spent = () => w.db.store.tx((tx) => taskSpentUsd(tx, w.ws, w.ref.task));
  const before = await spent();
  // An upstream's rate limit, reported in the stream after the generation was named: nothing ran, so nothing is owed, and the
  // gateway asks again before the box sees a byte.
  w.or.reply(sse({ type: "response.created", response: { id: "gen-rl" } }, { type: "response.failed", response: { id: "gen-rl", status: "failed", error: { code: 429, message: "temporarily rate-limited upstream" } } }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true })).text()).not.toContain("response.failed");
  // The same refusal after some output, and a 5xx before any: either may follow billed work, so the provider's record says
  // what it cost (the test's true-up answers 0.25).
  w.or.reply(sse({ type: "response.created", response: { id: "gen-mid" } }, { type: "response.output_text.delta", delta: "half" }, { type: "response.failed", response: { id: "gen-mid", status: "failed", error: { code: 429, message: "rate-limited" } } }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true })).text()).toContain("response.failed");
  w.or.reply(sse({ type: "response.created", response: { id: "gen-5xx" } }, { type: "error", code: 502, message: "upstream went away" }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "c", stream: true })).text()).toContain("went away");
  // The vendor's record is not there yet: the ended call is closed at its estimate, which no limit counts, before the box sees its end.
  w.or.reply(sse({ type: "response.created", response: { id: "gen-lag" } }, { type: "error", code: 502, message: "upstream went away" }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "d", stream: true })).text()).toContain("went away");
  expect((await w.children())[4]).toMatchObject({ status: "estimated", generation_id: "gen-lag" });
  expect(await until("all closed", async () => {
    const k = await w.children();
    return k.every((c) => c.status !== "reserved") && k.length === 5 ? k : undefined;
  })).toMatchObject([
    { status: "settled", cost: 0, generation_id: "gen-rl" },
    { status: "settled", generation_id: null },
    { status: "settled", cost: 0.25, generation_id: "gen-mid" },
    { status: "settled", cost: 0.25, generation_id: "gen-5xx" },
    { status: "estimated", cost: expect.any(Number), generation_id: "gen-lag" },
  ]);
  // Its estimate counts nowhere: the envelope's room shrank by it, and nothing else grew.
  expect(await spent()).toBeCloseTo(before - ((await w.children())[4]?.cost ?? 0), 6);
});

test("the box's own token never reaches the model, wherever it shows up in the call", async () => {
  const w = await world({ agent: {} });
  w.or.reply(sse({ type: "response.created", response: { id: "gen-t1" } }, { type: "response.completed", response: { id: "gen-t1", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } } }));
  // A command that printed the environment, as its output comes back to the model.
  const printed = `AIDENHQ_RUN_TOKEN=${w.token}\nOPENROUTER_API_KEY=${w.token}`;
  // Spelt with JSON's \u escapes, as any serializer may: masked all the same.
  const spelt = JSON.stringify({ model: MODEL, stream: true, input: [{ type: "function_call_output", call_id: "c1", output: printed }] }).replaceAll("ahqs_", "\\u0061hqs_");
  const r = await fetch(`${w.http.url}/sandbox/api/v1/responses`, { method: "POST", headers: { "content-type": "application/json", ...w.headers() }, body: spelt });
  expect(r.status).toBe(200);
  await r.text();
  const sent = JSON.stringify(w.or.requests[0]?.body);
  expect(sent).not.toContain(w.token);
  expect(sent).toContain("AIDENHQ_RUN_TOKEN=[this computer's AidenHQ token]");
});

test("an agent run on the ChatGPT plan calls the Codex backend through the gateway, priced on the plan's list and billed to its envelope", async () => {
  const sent: Record<string, unknown>[] = [];
  const done = { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 10, output_tokens: 2 } } };
  const w = await world({
    agent: {},
    provider: "chatgpt",
    chatgpt: (body) => (sent.push(body), new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\ndata: ${JSON.stringify(done)}\n\n`, { headers: { "content-type": "text/event-stream" } })),
  });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, provider: { order: ["x"] }, tools: [{ type: "web_search" }], max_output_tokens: 10 });
  expect(r.status).toBe(200);
  expect(await r.text()).toContain("response.completed");
  // The plan's provider gets the call: no OpenRouter routing or ZDR field, the search as Codex sent it; OpenRouter gets nothing.
  expect(sent).toHaveLength(1);
  expect(sent[0]?.["provider"]).toBeUndefined();
  expect(sent[0]?.["tools"]).toEqual([{ type: "web_search" }]);
  // The backend takes no output bound, so the call holds the model's whole ceiling whatever the harness asked.
  expect(sent[0]?.["max_output_tokens"]).toBe(PRICE.output);
  expect(w.or.requests).toHaveLength(0);
  // Settled from its usage at the plan's estimate.
  await until("settled", async () => (await w.children())[0]?.status === "settled");
  expect((await w.children())[0]?.cost).toBeCloseTo((10 * 3 + 2 * PRICE.out) / 1e6, 9);
  // The plan serves the Responses API only, and a model it doesn't list is refused.
  expect((await w.post("/api/v1/chat/completions", { model: MODEL, messages: [] })).status).toBe(400);
  expect((await w.post("/api/v1/responses", { model: "other/model", input: "a" })).status).toBe(400);
});

// The gateway serves a plan's box calls through the plan's adapter: an agent's Claude Code run calls Anthropic itself, and
// its box tools (self-review) call the review models on the plan.
test("an agent run on the Claude plan calls its box tools' models on the plan, billed to its envelope", async () => {
  const sent: Record<string, unknown>[] = [];
  const done = { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 10, output_tokens: 2 } } };
  const w = await world({ agent: {}, provider: "claude", claude: (body) => (sent.push(body), new Response(`data: ${JSON.stringify(done)}\n\n`, { headers: { "content-type": "text/event-stream" } })) });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(r.status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.["provider"]).toBeUndefined();
  expect(w.or.requests).toHaveLength(0);
  await until("settled", async () => (await w.children())[0]?.status === "settled");
  expect((await w.children())[0]?.cost).toBeCloseTo((10 * 2 + 2 * PRICE.out) / 1e6, 9);
  // A review model the plan doesn't list (an OpenRouter id) goes to OpenRouter, under the same envelope.
  const mixed = await world({ agent: {}, provider: "claude", price: (m) => (m === "other/model" ? PRICE : "unlisted"), claude: () => new Response("{}") });
  await mixed.db.owner.tx((tx) => tx.query("update core.sandboxes set spec = jsonb_set(spec, '{models}', $1::jsonb)", [JSON.stringify([MODEL, "other/model"])]));
  mixed.or.reply({ status: 200, body: JSON.stringify({ id: "gen-c1", object: "response", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } }), headers: { "content-type": "application/json" } });
  expect((await mixed.post("/api/v1/responses", { model: "other/model", input: "a" })).status).toBe(200);
  expect(mixed.or.requests).toHaveLength(1);
  // A task that now holds outside code makes no more calls on the plan.
  await mixed.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) select workspace_id, task_id, 'fork' from core.sandboxes"));
  expect((await mixed.post("/api/v1/responses", { model: MODEL, input: "a" })).status).toBe(403);
});

// An Engineer's self-review runs the gate's models in its box: the run launched through agentRuns is allowed them beside its own,
// billed to its own envelope; a model in neither list is still refused.
test("an agent box's gateway allows the code-review models the module names, billed to the run", async () => {
  const SOL = "openai/gpt-6.2-sol";
  const w = await world({ agent: {}, price: (m) => (m === SOL ? { ...PRICE, id: SOL } : "unlisted") });
  const at = { ws: w.ws, agent: w.agent, task: w.task, attempt: w.ref.attempt, fence: 1, item: "w1", authority: "owner" as const, origKey: "o" } as never;
  const ask = { prompt: "p", fullPrompt: "p", handbook: "", model: MODEL, effort: "high", skills: [], repos: ["acme/app"], notes: [], tools: [], catalog: { all: [], core: [] }, web: false, agentName: "A", provider: "openrouter" as const };
  const runs = agentRuns({ store: w.db.store, limits: async () => limits, launcher: launcherClient({ url: "http://10.0.0.1:8200", key: () => "launcher-key" }), boxUrl: "http://10.0.0.1:8200", now: () => new Date(), reviewModels: async () => [SOL] });
  const launched = await runs.launch(at, ask, "codex:1");
  if ("kind" in launched) throw new Error(launched.why);
  const spec = (await w.db.store.pool.query("select spec, envelope from core.sandboxes where workspace_id = $1 and id = $2", [w.ws, launched.id])).rows[0];
  expect(spec.spec.models).toEqual([MODEL, SOL]);
  // A run that names no repository has no self-review: its list is its own model alone.
  const bare = await runs.launch(at, { ...ask, repos: [] }, "codex:2");
  if ("kind" in bare) throw new Error(bare.why);
  expect((await w.db.store.pool.query("select spec from core.sandboxes where id = $1", [bare.id])).rows[0].spec.models).toEqual([MODEL]);

  const token = w.id.mintSandboxToken(launched.id, 1);
  w.or.reply(sse({ type: "response.created", response: { id: "gen-s1" } }, { type: "response.completed", response: { id: "gen-s1", usage: { input_tokens: 10, output_tokens: 5, cost: 0.01 } } }));
  const ok = await w.post("/api/v1/responses", { model: SOL, input: "review", stream: true }, w.headers(token));
  expect(ok.status).toBe(200);
  expect(await ok.text()).toContain("response.completed");
  expect(w.or.requests[0]?.body["model"]).toBe(SOL);
  const charged = (await w.db.store.pool.query("select count(*)::int as n from core.spend where parent_id = $1 and model = $2", [spec.envelope, SOL])).rows[0];
  expect(charged.n).toBe(1);
  const no = await w.post("/api/v1/responses", { model: "openai/gpt-other", input: "x" }, w.headers(token));
  expect(((await no.json()) as { error: { type: string } }).error.type).toBe("model_not_allowed");
  expect(w.or.requests).toHaveLength(1);
}, 60_000);

test("healthy output is never held, and an empty tool call is still recorded as lost arguments once the answer ends", async () => {
  let finish = () => {};
  const gate = new Promise<void>((r) => (finish = r));
  const up = upstream(() => new Response(new ReadableStream({ async start(c) {
    c.enqueue(frame({ type: "response.created", response: { id: "gen-nb" } }));
    c.enqueue(frame({ type: "response.output_item.done", item: fnCall("c1", "slack_read", "{}") }));
    await gate;
    c.enqueue(frame({ type: "response.completed", response: { id: "gen-nb", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } }));
    c.close();
  } }), { headers: { "content-type": "text/event-stream" } }));
  const w = await world({ upstream: up.url });
  const tools = [{ type: "function", name: "slack_read", parameters: { type: "object", properties: { ch: { type: "string" } }, required: ["ch"] } }];
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools });
  // The box has the call while the upstream is still open.
  // sleep: the bound on a held answer
  const first = await Promise.race([r.body?.getReader().read(), Bun.sleep(5_000).then(() => "held" as const)]);
  expect(first).not.toBe("held");
  finish();
  const lost = await until("the lost call is recorded", async () => {
    const q = (await w.db.store.pool.query("select body from events.log where workspace_id = $1 and kind = 'tool.args_lost'", [w.ws])).rows;
    return q.length ? q : undefined;
  });
  expect(lost.map((q) => q.body)).toEqual([{ agent: "a", model: MODEL, tool: "slack_read", offered: 1 }]);
  expect(up.count()).toBe(1);
});

test("an upstream that drops a required tool argument is asked around once, and the run avoids it", async () => {
  const w = await world({ gw: { holdMs: 2_000 } });
  const ns = (n: number) => ({ type: "namespace", name: "mcp__aidenhq", tools: Array.from({ length: n }, (_, i) => ({ type: "function", name: `t${i}`, parameters: { type: "object", properties: {} } })) });
  const exec = { type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } };
  const lost = sse(
    { type: "response.created", response: { id: "gen-lost1" } },
    { type: "response.output_item.done", item: fnCall("c1", "exec_command", "{}") },
    { type: "response.completed", response: { id: "gen-lost1", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } },
  );
  const fixed = sse(
    { type: "response.created", response: { id: "gen-good" } },
    { type: "response.output_item.done", item: fnCall("c2", "exec_command", JSON.stringify({ cmd: "ls" })) },
    { type: "response.completed", response: { id: "gen-good", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } },
  );
  w.or.served("gen-lost1", "BadHost", "badhost");
  w.or.reply({ ...lost, headers: { "x-generation-id": "gen-lost1" } }, fixed, { events: answer("later") });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools: [exec, ns(99)] });
  const text = await r.text();
  // The box never sees the call with its arguments gone; it gets the retry's call instead.
  expect(text).not.toContain("c1");
  expect(text).not.toContain('"arguments":"{}"');
  expect(text).toContain("c2");
  // The retry asks OpenRouter for another upstream and bills as its own child.
  expect(w.or.requests).toHaveLength(2);
  expect(w.or.requests[1]?.body["provider"]).toEqual({ ...ZDR_ROUTING, ignore: ["badhost"] });
  const kids = await until("both attempts settle as their own child rows", async () => {
    const k = await w.children();
    return k.length === 2 && k.every((c) => c.status === "settled") ? k : undefined;
  });
  expect(kids.map((k) => k.generation_id)).toEqual(["gen-lost1", "gen-good"]);
  // The lost call is still recorded for telemetry.
  const recorded = await until("the lost call is recorded", async () => {
    const q = (await w.db.store.pool.query("select body from events.log where workspace_id = $1 and kind = 'tool.args_lost'", [w.ws])).rows;
    return q.length ? q : undefined;
  });
  expect(recorded.map((q) => q.body)).toEqual([{ agent: "a", model: MODEL, tool: "exec_command", offered: 100 }]);
  // Later calls in the same run avoid the learned upstream too, whatever they carry.
  await (await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true })).text();
  expect(w.or.requests[2]?.body["provider"]).toEqual({ ...ZDR_ROUTING, ignore: ["badhost"] });
});

test("a re-ask no upstream can serve replays the first answer and leaves the model available", async () => {
  const w = await world({ gw: { holdMs: 2_000 } });
  const ns = (n: number) => ({ type: "namespace", name: "mcp__aidenhq", tools: Array.from({ length: n }, (_, i) => ({ type: "function", name: `t${i}`, parameters: { type: "object", properties: {} } })) });
  const exec = { type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } };
  const lost = sse(
    { type: "response.created", response: { id: "gen-only" } },
    { type: "response.output_item.done", item: fnCall("c1", "exec_command", "{}") },
    { type: "response.completed", response: { id: "gen-only", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } },
  );
  w.or.served("gen-only", "OnlyHost", "onlyhost");
  w.or.reply(
    { ...lost, headers: { "x-generation-id": "gen-only" } },
    { status: 404, headers: { "x-generation-id": "gen-retry" }, body: JSON.stringify({ error: { code: 404, message: "No allowed providers" } }) },
    { events: answer("still fine") },
  );
  const first = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools: [exec, ns(99)] });
  expect(await first.text()).toContain('"arguments":"{}"');
  expect(w.or.requests[1]?.body["provider"]).toEqual({ ...ZDR_ROUTING, ignore: ["onlyhost"] });
  // The fallback's no-route answer belongs to the retry, not to the account: the next call still reaches an upstream.
  const later = await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true });
  expect(later.status).toBe(200);
  expect(await later.text()).toContain("still fine");
  expect(w.or.requests).toHaveLength(3);
});

test("a re-ask that stalls past the hold replays the first answer and learns nothing", async () => {
  const w = await world({ gw: { holdMs: 800, idleMs: 2_000 } });
  const ns = (n: number) => ({ type: "namespace", name: "mcp__aidenhq", tools: Array.from({ length: n }, (_, i) => ({ type: "function", name: `t${i}`, parameters: { type: "object", properties: {} } })) });
  const exec = { type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } };
  const lost = sse(
    { type: "response.created", response: { id: "gen-lost2" } },
    { type: "response.output_item.done", item: fnCall("c1", "exec_command", "{}") },
    { type: "response.completed", response: { id: "gen-lost2", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } },
  );
  w.or.served("gen-lost2", "SlowHost", "slowhost");
  w.or.reply(
    { ...lost, headers: { "x-generation-id": "gen-lost2" } },
    // The fallback opens with a tool call and then stalls: its answer is judged only when the hold ends, and the hold times out
    // before the stream's own idle cut.
    // Three events scripted, two sent: the third never comes, so the stream stays open past the hold.
    { events: [{ type: "response.created", response: { status: "in_progress" } }, { type: "response.output_item.done", item: fnCall("c9", "exec_command", "{}") }, { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } }], hangAfter: 2 },
    { events: answer("later") },
  );
  const first = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools: [exec, ns(99)] });
  const text = await first.text();
  // The stalled fallback never reached the box; the completed first answer did.
  expect(text).toContain("c1");
  expect(text).not.toContain("gen-stall");
  expect(w.or.requests).toHaveLength(2);
  // A timeout is not a release on visible text: the run learned no upstream to avoid.
  await (await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true })).text();
  expect(w.or.requests[2]?.body["provider"]).toEqual({ ...ZDR_ROUTING });
});

test("a run whose learned exclusion leaves no route asks again without it", async () => {
  const w = await world({ gw: { holdMs: 2_000 } });
  const ns = (n: number) => ({ type: "namespace", name: "mcp__aidenhq", tools: Array.from({ length: n }, (_, i) => ({ type: "function", name: `t${i}`, parameters: { type: "object", properties: {} } })) });
  const exec = { type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } };
  const lost = sse(
    { type: "response.created", response: { id: "gen-lost3" } },
    { type: "response.output_item.done", item: fnCall("c1", "exec_command", "{}") },
    { type: "response.completed", response: { id: "gen-lost3", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } },
  );
  const fixed = sse(
    { type: "response.created", response: { id: "gen-good3" } },
    { type: "response.output_item.done", item: fnCall("c2", "exec_command", JSON.stringify({ cmd: "ls" })) },
    { type: "response.completed", response: { id: "gen-good3", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } },
  );
  w.or.served("gen-lost3", "BadHost", "badhost");
  w.or.reply(
    { ...lost, headers: { "x-generation-id": "gen-lost3" } },
    fixed,
    // The remembered exclusion has left only an upstream that is down: no route.
    { status: 404, body: JSON.stringify({ error: { code: 404, message: "No allowed providers" } }) },
    { events: answer("recovered") },
    { events: answer("still fine") },
  );
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools: [exec, ns(99)] })).text();
  expect(w.or.requests[1]?.body["provider"]).toEqual({ ...ZDR_ROUTING, ignore: ["badhost"] });
  // The next call carries the learned exclusion, and its no-route answer is asked again without it.
  const later = await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true });
  expect(later.status).toBe(200);
  expect(await later.text()).toContain("recovered");
  expect(w.or.requests[2]?.body["provider"]).toEqual({ ...ZDR_ROUTING, ignore: ["badhost"] });
  expect(w.or.requests[3]?.body["provider"]).toEqual({ ...ZDR_ROUTING });
  // The no-route was the run's own exclusion, not the model's account-wide availability: later calls still run.
  const after = await w.post("/api/v1/responses", { model: MODEL, input: "c", stream: true });
  expect(after.status).toBe(200);
  expect(await after.text()).toContain("still fine");
});

// Last in the file: an account that refuses the protocol is remembered for the process.
test("OpenRouter is asked to defer none of a run's tools, unless there are too many or its account refuses the ask", async () => {
  const w = await world();
  const ns = (n: number) => ({ type: "namespace", name: "mcp__aidenhq", tools: Array.from({ length: n }, (_, i) => ({ type: "function", name: `t${i}`, parameters: { type: "object", properties: {} } })) });
  const ask = { profile: "universal", protocol: "v1", search: { type: "bm25", max_results: 5 }, validation: "runtime", min_deferred_tools: 100 };
  w.or.reply({ events: answer("ok") }, { events: answer("ok") }, { events: answer("ok") });
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools: [{ type: "function", name: "exec_command" }, ns(60)] })).text();
  // At its limit the protocol would defer every tool: the request goes up as it came.
  await (await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true, tools: [{ type: "function", name: "exec_command" }, ns(99)] })).text();
  await (await w.post("/api/v1/responses", { model: MODEL, input: "c", stream: true })).text();
  expect(w.or.requests.map((r) => r.body["deferred_tools"])).toEqual([ask, undefined, undefined]);
  // The agent at the limit is recorded once as an event (never an owner notice), and its request still went up whole.
  const told = await until("the agent at the limit is reported", async () => {
    const r = await w.db.owner.tx((tx) => tx.query("select body->>'offered' as offered from events.log where workspace_id = $1 and kind = 'tool.over_limit'", [w.ws]));
    return r.rows.length ? r.rows : undefined;
  });
  expect(told.length).toBe(1);
  expect(told[0]?.offered).toBe("100");
  expect((await w.db.owner.tx((tx) => tx.query("select 1 from events.log where workspace_id = $1 and source = 'tool-limit'", [w.ws]))).rows).toEqual([]);
  // An account the protocol is not open to: asked again without it, and never asked again.
  w.or.reply({ status: 403, body: JSON.stringify({ error: { code: 403, message: "Deferred-tool protocol is unavailable for this workspace." } }) }, { events: answer("fine") }, { events: answer("ok") });
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "d", stream: true, tools: [ns(3)] })).text()).toContain("fine");
  await (await w.post("/api/v1/responses", { model: MODEL, input: "e", stream: true, tools: [ns(3)] })).text();
  expect(w.or.requests.slice(3).map((r) => r.body["deferred_tools"])).toEqual([ask, undefined, undefined]);
});
