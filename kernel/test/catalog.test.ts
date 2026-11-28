// The model picker's catalog rows from OpenRouter's list entries (models-openrouter prices.ts catalogOf).
import { test } from "node:test";
import assert from "node:assert/strict";
import { catalogOf } from "../../modules/models-openrouter/src/prices.ts";

test("catalogOf: a priced text model with its capabilities; images, routers and unnamed entries are left out", () => {
  const text = { id: "~openai/gpt-sol-latest", name: "OpenAI: GPT Sol", created: 1760000000, context_length: 400000, pricing: { prompt: "0.000002", completion: "0.00001" }, architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] }, supported_parameters: ["tools", "reasoning", "max_tokens"] };
  assert.deepEqual(catalogOf(text), { id: "~openai/gpt-sol-latest", name: "OpenAI: GPT Sol", provider: "openai", created: 1760000000, context: 400000, output: 400000, in: 2, cached_in: null, out: 10, tools: true, reasoning: true });
  assert.equal(catalogOf({ ...text, pricing: { ...text.pricing, input_cache_read: "0.0000005" } })?.cached_in, 0.5);
  assert.equal(catalogOf({ ...text, top_provider: { max_completion_tokens: 64000 } })?.output, 64000);
  assert.equal(catalogOf({ ...text, architecture: { input_modalities: ["text"], output_modalities: ["image"] } }), undefined);
  assert.equal(catalogOf({ ...text, pricing: { prompt: "-1", completion: "-1" } }), undefined);
  assert.equal(catalogOf({ ...text, id: undefined }), undefined);
  assert.equal(catalogOf({ ...text, id: "anthropic/claude-haiku-5.5:batch" }), undefined);
  assert.equal(catalogOf({ ...text, supported_parameters: undefined })?.tools, false);
});

test("priceOf: an explicit zero cache-read price is kept, only a missing one falls back to the prompt price", async () => {
  const { priceOf } = await import("../../modules/models-openrouter/src/prices.ts");
  const entry = (input_cache_read) => ({ id: "acme/m", pricing: { prompt: "0.000002", completion: "0.00001", ...(input_cache_read === undefined ? {} : { input_cache_read }) } });
  assert.equal(priceOf(entry("0"))?.cached_in, 0, "a listed 0 is a price (free cached reads), not a missing one");
  assert.equal(priceOf(entry(undefined))?.cached_in, 2, "no listed price: the prompt price, as before");
  assert.equal(priceOf(entry("0.0000005"))?.cached_in, 0.5);
});

test("signin.begin: no matching origin falls back to the paste-key flow instead of throwing", async () => {
  const { createSignin } = await import("../../modules/models-openrouter/src/signin.ts");
  const x = createSignin({ secret: () => "", saveSecret: () => {}, exists: () => false, fits: () => true, env: (_n, f) => f, log: () => {}, now: Date.now, boxSpawn: () => { throw new Error("no box"); }, probe: async () => true });
  // admin.ts passes "" when the page's Host matched none of the listener's origins.
  assert.deepEqual(await x.begin("me", ""), { url: "", paste: "key" });
  assert.deepEqual(await x.begin("me", "http://aiden.example.org:3120"), { url: "", paste: "key" }); // plain http off localhost: paste only
  assert.match((await x.begin("me", "https://aiden.example.org")).url, /^https:\/\/openrouter\.ai\/auth\?/); // https: a Connect URL
  assert.match((await x.begin("me", "http://localhost:3120")).url, /^https:\/\/openrouter\.ai\/auth\?/); // localhost: a Connect URL too, no throw
});
