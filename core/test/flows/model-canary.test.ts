import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { startHttp } from "../../src/http/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { createOpenRouter, type CatalogModel } from "../../src/models/index.ts";
import { configuredModels, mountBusy, mountCanary, mountDrain } from "../../src/runtime/index.ts";
import { runCanary } from "../../src/code/index.ts";
import type { GatewayDeps } from "../../src/sandbox/index.ts";
import { createHealth, fileStore } from "../../src/updater/index.ts";
import { fakeServer } from "../fake-openrouter.ts";
import { withDb } from "../harness.ts";
import { memFs } from "../updater/world.ts";

const GOOD = "vendor/good";
const BROKEN = "vendor/broken";
const FLAKY = "vendor/flaky";
const BUSY = "vendor/busy";
const MESSAGES_BROKEN = "vendor/messages-broken";
const MESSAGES_EARLY = "vendor/messages-early";
const MESSAGES_REFUSED = "vendor/messages-refused";
const MESSAGES_STARTED = "vendor/messages-started";
const PRICE = (id: string): CatalogModel => ({ id, in: 1, cachedIn: 0.1, out: 2, output: 8192 });
const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 50 };

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
// One database for the file; each test has its own workspace.
let db: Awaited<ReturnType<typeof withDb>>;
beforeAll(async () => void (db = await withDb()), 120_000);
afterAll(async () => void (await db?.drop()), 60_000);
const on = (model: string, provider: "openrouter" | "chatgpt" = "openrouter") => ({ model, provider });

async function world(o: { dayUsd?: number; priceIn?: number; classify?: GatewayDeps["classify"] } = {}) {
  const ws = WorkspaceId.parse(crypto.randomUUID());
  await db.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  // One model's endpoint refuses what the others take; another is rate limited; a third refuses only its first probe.
  let flaky = 0;
  const or = fakeServer({
    route: (_h, body, path) => {
      if (body["model"] === FLAKY && flaky++ === 0) return { status: 404, body: JSON.stringify({ error: { code: 404, message: "No endpoints found matching your data policy (Zero data retention)" } }) };
      if (body["model"] === MESSAGES_BROKEN) return path === "/messages" ? { status: 400, body: JSON.stringify({ error: { code: 400, message: "Provider returned error: messages not supported for this model" } }) } : undefined;
      if (body["model"] === MESSAGES_EARLY && path === "/messages") return { events: [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "response.failed", response: { status: "failed", error: { code: 400, message: "stream refused" } } }] };
      if (body["model"] === MESSAGES_REFUSED && path === "/messages") return { events: [{ type: "error", error: { type: "invalid_request_error", error_type: "invalid_request", message: "stream refused: messages not supported" } }] };
      if (body["model"] === MESSAGES_STARTED && path === "/messages") return { events: [{ type: "message_start", message: { id: "msg_started", usage: { input_tokens: 12, output_tokens: 0 } } }, { type: "error", error: { type: "invalid_request_error", error_type: "invalid_request", message: "stream refused after start" } }] };
      if (body["model"] === BROKEN) return { status: 400, body: JSON.stringify({ error: { code: 400, message: "Provider returned error: tool format not supported for this model" } }) };
      // A stream that fails: before any output it is the vendor refusing the call; after output the model ran.
      const failed = { type: "response.failed", response: { status: "failed", error: { code: 400, message: "stream refused" } } };
      if (body["model"] === "vendor/early") return { events: [failed] };
      if (body["model"] === "vendor/late") return { events: [{ type: "response.output_text.delta", delta: "o" }, failed] };
      if (body["model"] === BUSY) return { status: 429, body: JSON.stringify({ error: { code: 429, message: "rate limited upstream" } }) };
      return undefined;
    },
  });
  cleanup.push(() => or.stop());
  const gateway: GatewayDeps = {
    store: db.store,
    limits: () => ({ ...limits, ...(o.dayUsd === undefined ? {} : { dayUsd: o.dayUsd }) }),
    price: (m) => (m.startsWith("vendor/") ? { ...PRICE(m), ...(o.priceIn === undefined ? {} : { in: o.priceIn, out: o.priceIn }) } : "unlisted"),
    openrouterKey: () => "or-key",
    upstream: or.url,
    classify: o.classify ?? ((_p, status, text) => createOpenRouter({ secret: { secret: () => "k" } }).classify(status, text)),
  };
  const logs: string[] = [];
  const deps = { store: db.store, ws, gateway, release: "core-2026.12.20", log: (m: string) => void logs.push(m) };
  return { db, ws, or, deps, logs };
}

test("a model whose endpoint refuses the request is unhealthy and named; a rate limit is not", async () => {
  const w = await world();
  const report = await runCanary(w.deps, [on(GOOD), on(BROKEN), on(BUSY), on(GOOD)]);
  expect(report.release).toBe("core-2026.12.20");
  expect(report.problems).toEqual([{ model: BROKEN, route: "responses", status: 400, error: "Provider returned error: tool format not supported for this model" }]);
  // One request per distinct model, a second only for the refused one, each as an agent's call: a Responses stream with one small tool, ZDR on.
  expect(w.or.requests).toHaveLength(4);
  expect(w.or.requests.filter((r) => r.body["model"] === BROKEN)).toHaveLength(2);
  for (const r of w.or.requests) {
    expect(r.path).toBe("/responses");
    expect(r.body["stream"]).toBe(true);
    expect(r.body["provider"]).toEqual({ zdr: true });
    expect(Array.isArray(r.body["tools"]) && r.body["tools"].length).toBe(1);
  }
  // A few tokens, booked: the canary's envelope is closed and its calls are spend.
  expect(report.costUsd).toBeGreaterThan(0);
  expect(report.costUsd).toBeLessThan(0.1);
  const open = await w.db.owner.tx((tx) => tx.query("select 1 from core.spend where workspace_id = $1 and status = 'reserved'", [w.ws]));
  expect(open.rows).toHaveLength(0);

  // The updater's health loop turns the report into one alert naming the model and its error, once.
  const store = fileStore("/var/lib/aidenhq/updater", memFs([]));
  const clock = { t: 1_000_000 };
  const health = createHealth({ store, now: () => clock.t, disk: async () => ({ free: 100e9, reserve: 15e9 }), prune: async () => undefined, live: async () => true, ready: async () => true, deadman: async () => null, ping: async () => undefined, canary: async () => report });
  await health.tick();
  clock.t += 60_000;
  await health.tick();
  const alerts = await store.alerts();
  expect(alerts).toHaveLength(1);
  expect(alerts[0]?.id).toBe(`model:core-2026.12.20:responses:${BROKEN}`);
  expect(alerts[0]?.text).toContain(BROKEN);
  expect(alerts[0]?.text).toContain("tool format not supported for this model");
});

test("a probe refused once is asked again: a transient routing 404 that clears is not a problem and raises no alert", async () => {
  const w = await world();
  const report = await runCanary(w.deps, [on(FLAKY)]);
  expect(report.problems).toEqual([]);
  // The first probe was refused, the second took the request.
  expect(w.or.requests.map((r) => r.body["model"])).toEqual([FLAKY, FLAKY]);
  // Both calls sit in the one closed envelope and settle as spend.
  expect(report.costUsd).toBeGreaterThan(0);
  const open = await w.db.owner.tx((tx) => tx.query("select 1 from core.spend where workspace_id = $1 and status = 'reserved'", [w.ws]));
  expect(open.rows).toHaveLength(0);

  // No problem in the report means the updater's health loop raises nothing.
  const store = fileStore("/var/lib/aidenhq/updater", memFs([]));
  const clock = { t: 1_000_000 };
  const health = createHealth({ store, now: () => clock.t, disk: async () => ({ free: 100e9, reserve: 15e9 }), prune: async () => undefined, live: async () => true, ready: async () => true, deadman: async () => null, ping: async () => undefined, canary: async () => report });
  await health.tick();
  clock.t += 60_000;
  await health.tick();
  expect(await store.alerts()).toHaveLength(0);
});

test("a stream that fails before any output is a refusal, one that fails after output is not", async () => {
  const w = await world();
  const report = await runCanary(w.deps, [on("vendor/early"), on("vendor/late")]);
  expect(report.problems).toEqual([{ model: "vendor/early", route: "responses", status: 200, error: "stream refused" }]);
});

test("a code-review target is probed on its engine's route: a Messages-only refusal is named and the same model's Responses call stays quiet", async () => {
  const w = await world();
  const report = await runCanary(w.deps, [
    { model: MESSAGES_BROKEN, provider: "openrouter", engine: "claude-code", route: "messages" },
    { model: MESSAGES_BROKEN, provider: "openrouter", engine: "claude-code", route: "messages" },
    { model: MESSAGES_BROKEN, provider: "openrouter", engine: "codex", route: "responses" },
    { model: GOOD, provider: "openrouter", engine: "claude-code", route: "messages" },
  ]);
  expect(report.problems).toEqual([{ model: MESSAGES_BROKEN, route: "messages", status: 400, error: "Provider returned error: messages not supported for this model" }]);
  // The duplicate is one probe, asked again after its refusal; the same model on the other engine's route is its own.
  expect(w.or.requests.map((r) => r.path).sort()).toEqual(["/messages", "/messages", "/messages", "/responses"]);
  for (const r of w.or.requests.filter((x) => x.path === "/messages")) {
    expect(r.body).toMatchObject({ messages: [{ role: "user", content: "Reply with the single word: ok." }], max_tokens: 256, stream: true });
    expect(r.body["input"]).toBeUndefined();
    expect(r.body["tools"]).toMatchObject([{ name: "canary" }]);
  }
});

test("a Chat Completions engine is probed on its own route with an OpenAI-completions body", async () => {
  const w = await world();
  const report = await runCanary(w.deps, [{ model: GOOD, provider: "openrouter", engine: "codegenie", route: "chat/completions" }]);
  expect(report.problems).toEqual([]);
  expect(w.or.requests).toHaveLength(1);
  expect(w.or.requests[0]!.path).toBe("/chat/completions");
  expect(w.or.requests[0]!.body).toMatchObject({ messages: [{ role: "user", content: "Reply with the single word: ok." }], tools: [{ type: "function", function: { name: "canary" } }], max_tokens: 256, stream: true });
});

test("an empty Messages block before a stream failure is not output", async () => {
  const w = await world();
  const report = await runCanary(w.deps, [{ model: MESSAGES_EARLY, provider: "openrouter", engine: "claude-code", route: "messages" }]);
  expect(report.problems).toEqual([{ model: MESSAGES_EARLY, route: "messages", status: 200, error: "stream refused" }]);
});

test("a Messages stream refusal carrying the Anthropic error type is named", async () => {
  const w = await world();
  const report = await runCanary(w.deps, [{ model: MESSAGES_REFUSED, provider: "openrouter", engine: "claude-code", route: "messages" }]);
  expect(report.problems).toEqual([{ model: MESSAGES_REFUSED, route: "messages", status: 200, error: "stream refused: messages not supported" }]);
  // A refusal is probed once more.
  expect(w.or.requests.map((r) => r.path)).toEqual(["/messages", "/messages"]);
  // The vendor ran nothing, so neither probe's reservation is spend.
  expect(report.costUsd).toBe(0);
});

test("a Messages refusal after message_start keeps the input it reported", async () => {
  const w = await world();
  const report = await runCanary(w.deps, [{ model: MESSAGES_STARTED, provider: "openrouter", engine: "claude-code", route: "messages" }]);
  expect(report.problems).toEqual([{ model: MESSAGES_STARTED, route: "messages", status: 200, error: "stream refused after start" }]);
  // The call started and reported its input: the refusal does not erase what it spent.
  expect(report.costUsd).toBeGreaterThan(0);
});

test("the gateway's own spend refusal is never the model's, even for a provider that reads a 402 as a refusal", async () => {
  // A model priced so its call cannot fit under the day limit: the gateway answers 402 without contacting the vendor.
  const w = await world({ dayUsd: 0.05, priceIn: 1e6, classify: (_p, _s, text) => ({ kind: "refused", message: text }) });
  const report = await runCanary(w.deps, [on(GOOD)]);
  expect(w.or.requests).toHaveLength(0);
  expect(report.problems).toEqual([]);
});

test("a canary that no model refuses raises nothing, and one over the spend limit is skipped, not unhealthy", async () => {
  const healthy = await world();
  const ok = await runCanary(healthy.deps, [on(GOOD)]);
  expect(ok.problems).toEqual([]);
  expect(ok.checked).toBe(1);
  // A healthy probe is not retried.
  expect(healthy.or.requests).toHaveLength(1);

  const spent = await world({ dayUsd: 0 });
  const skipped = await runCanary(spent.deps, [on(BROKEN)]);
  expect(skipped).toMatchObject({ problems: [], checked: 0 });
  expect(spent.or.requests).toHaveLength(0);
});

test("the configured models are the roles' picks, agents' own and declared models, and code review's, each once", async () => {
  const w = await world();
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.agents (workspace_id, key, name, model, models) values ($1, 'a', 'A', 'role:advisor', $2), ($1, 'b', 'B', 'vendor/declared', '{}'), ($1, 'c', 'C', 'role:default', $3)", [w.ws, "{}", JSON.stringify({ openrouter: { model: "vendor/own", effort: "high" } })]);
    await tx.query("insert into core.agents (workspace_id, key, name, model, enabled) values ($1, 'off', 'Off', 'vendor/disabled', false)", [w.ws]);
  });
  const roles: Record<string, string> = { "role:default": "vendor/d", "role:checker": "vendor/c", "role:advisor": "vendor/a", "role:chat": "vendor/d" };
  // The catalog lists these; a declared id it no longer lists is left out, as the loop runs its role's model instead.
  const listedIds = new Set(["vendor/own", "vendor/declared"]);
  const models = {
    provider: () => "openrouter" as const,
    resolve: (id: string) => ({ model: roles[id] ?? "", effort: "" }),
    resolveAgent: (m: { openrouter?: { model: string } }) => {
      const id = m.openrouter?.model;
      if (id && !listedIds.has(id)) throw new Error("unlisted");
      return { model: id ?? "vendor/d", effort: "" };
    },
  };
  await w.db.owner.tx((tx) => tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'gone', 'Gone', 'vendor/delisted')", [w.ws]));
  const list = await configuredModels({ store: w.db.store, ws: w.ws, models, review: async () => [{ engine: "codex", model: "vendor/c", route: "responses" }, { engine: "codex", model: "vendor/review", route: "responses" }] });
  const keys = [...new Set(list.map((t) => `${t.provider}:${t.model}`))].sort();
  expect(keys).toEqual(["openrouter:vendor/a", "openrouter:vendor/c", "openrouter:vendor/d", "openrouter:vendor/declared", "openrouter:vendor/own", "openrouter:vendor/review"]);
  // Agents' models follow the provider in use; code review's stay OpenRouter's.
  const onPlan = await configuredModels({ store: w.db.store, ws: w.ws, models: { ...models, provider: () => "chatgpt" as const }, review: async () => [{ engine: "codex", model: "vendor/review", route: "responses" }] });
  expect(onPlan.filter((t) => t.model === "vendor/review")).toEqual([{ model: "vendor/review", provider: "openrouter", engine: "codex", route: "responses" }]);
  expect(onPlan.filter((t) => t.model === "vendor/declared")).toEqual([]);
  const claude = await configuredModels({ store: w.db.store, ws: w.ws, models: { ...models, provider: () => "claude" as const }, review: async () => [{ engine: "codex", model: "vendor/review", route: "responses" }] });
  expect(claude).toEqual([{ model: "vendor/review", provider: "openrouter", engine: "codex", route: "responses" }]);
});

test("configured models carry each code-review target's engine and its engine's route", async () => {
  const w = await world();
  const models = { provider: () => "openrouter" as const, resolve: (id: string) => ({ model: id, effort: "" }), resolveAgent: () => ({ model: "vendor/d", effort: "" }) };
  const list = await configuredModels({
    store: w.db.store,
    ws: w.ws,
    models,
    review: async () => [
      { engine: "claude-code", model: "vendor/claude", route: "messages" },
      { engine: "skill:acme", model: "vendor/skill", harness: "claude-code", route: "messages" },
      { engine: "codegenie", model: "vendor/genie", route: "chat/completions" },
      { engine: "codex", model: "vendor/claude", route: "responses" },
    ],
  });
  expect(list).toContainEqual({ model: "vendor/claude", provider: "openrouter", engine: "claude-code", route: "messages" });
  expect(list).toContainEqual({ model: "vendor/claude", provider: "openrouter", route: "responses" });
  expect(list).toContainEqual({ model: "vendor/skill", provider: "openrouter", engine: "skill:acme", route: "messages" });
  expect(list).toContainEqual({ model: "vendor/skill", provider: "openrouter", route: "responses" });
  expect(list).toContainEqual({ model: "vendor/genie", provider: "openrouter", engine: "codegenie", route: "chat/completions" });
  expect(list).toContainEqual({ model: "vendor/genie", provider: "openrouter", route: "responses" });
  expect(list).toContainEqual({ model: "vendor/claude", provider: "openrouter", engine: "codex", route: "responses" });
});

test("the report is served to the updater alone, once the canary has run", async () => {
  const key = "k".repeat(40);
  const http = startHttp({ port: 0 });
  cleanup.push(() => http.stop());
  let report: { release: string; problems: []; checked: number; costUsd: number } | undefined;
  mountCanary(http, { probeKey: key, report: () => report });
  const get = (headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${http.port}/v1/canary`, { headers });
  expect((await get({ "x-aidenhq-probe": key })).status).toBe(404);
  report = { release: "core-2026.12.20", problems: [], checked: 2, costUsd: 0.001 };
  expect((await get()).status).toBe(404);
  const res = await get({ "x-aidenhq-probe": key });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(report);
});


test("the busy count and the drain are the updater's alone: nothing running reads 0, and a drain pauses the kernel", async () => {
  const key = "k".repeat(40);
  const http = startHttp({ port: 0 });
  cleanup.push(() => http.stop());
  const ws = WorkspaceId.parse(crypto.randomUUID());
  let paused = 0;
  mountBusy(http, { probeKey: key, store: db.store, ws });
  mountDrain(http, { probeKey: key, pause: () => void paused++ });
  const call = (path: string, method: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${http.port}${path}`, { method, headers });
  expect((await call("/v1/busy", "GET")).status).toBe(404);
  expect((await call("/v1/drain", "POST")).status).toBe(404);
  expect(paused).toBe(0);
  const busy = await call("/v1/busy", "GET", { "x-aidenhq-probe": key });
  expect(await busy.json()).toEqual({ busy: 0, attempts: 0, sandboxes: 0 });
  expect((await call("/v1/drain", "POST", { "x-aidenhq-probe": key })).status).toBe(200);
  expect(paused).toBe(1);
});
