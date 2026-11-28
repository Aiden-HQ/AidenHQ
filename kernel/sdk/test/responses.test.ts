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

test("quota error is typed", async () => {
  let n = 0;
  const fetchFn = (async () => { n++; return sse({ type: "error", code: "subscription_sharing_usage_limit_exceeded", message: "limit reached" }); }) as unknown as typeof fetch;
  await assert.rejects(respond({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], fetchFn, retry: true }), (e: unknown) => e instanceof ModelError && e.kind === "quota");
  assert.equal(n, 1, "a quota error is never retried");
  // The gateway's own refusal of a paused provider reads the same.
  const paused = (async () => new Response(JSON.stringify({ error: { code: 429, type: "quota", message: "paused" } }), { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(respond({ url: "http://gw/api/v1", headers: {}, model: "m", input: [], fetchFn: paused }), (e: unknown) => e instanceof ModelError && e.kind === "quota" && e.status === 429);
});
