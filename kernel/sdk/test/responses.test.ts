// The Responses reader against a fake gateway: the whole history goes up each turn, and a plan's limit is a typed error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ModelError, respond, respondLoop } from "../src/responses.ts";

const sse = (...events: object[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const completed = (output: object[]) => ({ type: "response.completed", response: { model: "m-1", output, usage: { input_tokens: 10, output_tokens: 3, input_tokens_details: { cached_tokens: 4 } } } });

test("respondLoop carries reasoning items", async () => {
  const bodies: Record<string, unknown>[] = [];
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque", summary: [] };
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: '{"q":"x"}' };
  const fetchFn = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return bodies.length === 1
      ? sse({ type: "response.output_item.done", item: reasoning }, { type: "response.output_item.done", item: call }, completed([reasoning, call]))
      : sse({ type: "response.output_text.delta", delta: "done" }, completed([{ type: "message", content: [{ type: "output_text", text: "done" }] }]));
  }) as typeof fetch;
  const r = await respondLoop({ url: "http://gw/api/v1", headers: {}, model: "role:default", input: [{ role: "user", content: "hi" }], tools: [{ name: "lookup", description: "d", parameters: { type: "object" }, run: (a) => `found ${a.q}` }], fetchFn, maxTurns: 4 });
  assert.equal(r.text, "done");
  assert.equal(r.turns, 2);
  assert.deepEqual(r.usage, { input: 12, cached: 8, output: 6, model: "m-1" });
  assert.equal(bodies[0]!.store, false);
  assert.equal(bodies[0]!.stream, true);
  assert.deepEqual(bodies[0]!.include, ["reasoning.encrypted_content"]);
  assert.deepEqual(bodies[1]!.input, [{ role: "user", content: "hi" }, reasoning, call, { type: "function_call_output", call_id: "call_1", output: "found x" }]);
  assert.equal(bodies[1]!.previous_response_id, undefined);
});

test("a cut-off answer is marked incomplete, never returned as one", async () => {
  const incomplete = (output: object[]) => ({ type: "response.incomplete", response: { model: "m-1", output, usage: { input_tokens: 4, output_tokens: 2 }, incomplete_details: { reason: "max_output_tokens" } } });
  const fetchFn = (async () => sse({ type: "response.output_text.delta", delta: "half an ans" }, incomplete([{ type: "message", content: [{ type: "output_text", text: "half an ans" }] }]))) as unknown as typeof fetch;
  const r = await respond({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], fetchFn });
  assert.equal(r.text, "half an ans");
  assert.equal(r.incomplete, "max_output_tokens", "callers can label or retry the partial text");
  // A `completed` event whose response reports `status: "incomplete"` is cut off too.
  const mislabelled = (async () => sse({ type: "response.output_text.delta", delta: "half" }, { type: "response.completed", response: { model: "m-1", status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [], usage: { input_tokens: 1, output_tokens: 1 } } })) as unknown as typeof fetch;
  assert.equal((await respond({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], fetchFn: mislabelled })).incomplete, "content_filter");
  // A completed answer carries no incomplete flag.
  const done = (async () => sse(completed([{ type: "message", content: [{ type: "output_text", text: "all of it" }] }]))) as unknown as typeof fetch;
  assert.equal((await respond({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], fetchFn: done })).incomplete, undefined);
  // The loop ends on it: no tool round is run on a truncated call list.
  const withCall = (async () => sse({ type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" } }, incomplete([{ type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" }]))) as unknown as typeof fetch;
  const loop = await respondLoop({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], tools: [{ name: "lookup", description: "d", parameters: { type: "object" }, run: () => "ran" }], fetchFn: withCall, maxTurns: 3 });
  assert.equal(loop.incomplete, "max_output_tokens");
  assert.equal(loop.turns, 1);
});

test("a streamed transient failure is retried when retry is set, a definite error is not", async () => {
  let n = 0;
  const fetchFn = (async () => { n++; return n === 1 ? sse({ type: "error", error: { type: "server_error", message: "overloaded" } }) : sse({ type: "response.output_text.delta", delta: "ok" }, completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }])); }) as unknown as typeof fetch;
  const r = await respond({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], fetchFn, retry: true });
  assert.equal(r.text, "ok");
  assert.equal(n, 2, "a 200 stream carrying server_error is tried again");
  // A definite streamed error (a bad request) is the model's answer: no retry.
  let m = 0;
  const bad = (async () => { m++; return sse({ type: "error", error: { code: "invalid_request_error", message: "bad image" } }); }) as unknown as typeof fetch;
  await assert.rejects(respond({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], fetchFn: bad, retry: true }), (e: unknown) => e instanceof ModelError && e.kind === "other");
  assert.equal(m, 1);
});

test("quota error is typed", async () => {
  let n = 0;
  const fetchFn = (async () => { n++; return sse({ type: "error", code: "subscription_sharing_usage_limit_exceeded", message: "limit reached" }); }) as unknown as typeof fetch;
  await assert.rejects(respond({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], fetchFn, retry: true }), (e: unknown) => e instanceof ModelError && e.kind === "quota");
  assert.equal(n, 1, "a quota error is never retried");
  // The gateway's own refusal of a paused provider reads the same.
  const paused = (async () => new Response(JSON.stringify({ error: { code: 429, type: "quota", message: "paused" } }), { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(respond({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], fetchFn: paused }), (e: unknown) => e instanceof ModelError && e.kind === "quota" && e.status === 429);
});
