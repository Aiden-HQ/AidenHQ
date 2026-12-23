import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { startHttp } from "../../src/http/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { runCanary } from "../../src/code/index.ts";
import { providerReadiness } from "../../src/board/index.ts";
import { markSignedOut, reportStatus } from "../../src/modhost/index.ts";
import {
  ModelError,
  ROLES,
  Turn,
  activeFromSettings,
  createChatGPT,
  createModels,
  createOpenRouter,
  disposition,
  modelCall,
  type CatalogModel,
  type Models,
  type Provider,
  type TurnRequest,
} from "../../src/models/index.ts";
import { billedCall, modelStep, noteCall, reconcileSpend, releaseUnstarted, stampGeneration } from "../../src/policy/index.ts";
import { configuredModels, mountBusy, mountDrain } from "../../src/runtime/index.ts";
import type { GatewayDeps } from "../../src/sandbox/index.ts";
import type { Change } from "../../src/settings/index.ts";
import { modelAttempt } from "../attempt-world.ts";
import { OPENROUTER_PICKS, answer, endpoint, fakeServer, listed, usage, type Reply } from "../fake-openrouter.ts";
import { withDb } from "../harness.ts";
import { settingsWorld } from "../settings-fixture.ts";
import { until } from "../until.ts";

// The model gateway at its seam: the OpenRouter wire, what each outcome of a call comes to in core.spend, the chosen
// provider, the owner's picks, and the canary that probes a route before an agent needs it.
const stop: (() => unknown)[] = [];
afterEach(async () => {
  for (const s of stop.splice(0).reverse()) await s();
});
// One database for the file; each test has its own workspace.
let db: Awaited<ReturnType<typeof withDb>>;
beforeAll(async () => void (db = await withDb()), 120_000);
afterAll(async () => void (await db?.drop()), 60_000);

const MODELS = { data: ["~deepseek/deepseek-flash-latest", "~openai/gpt-luna-latest", "~openai/gpt-terra-latest", "amazon/ergo-1.0", "~moonshotai/kimi-pro-latest", "~z-ai/glm-flash-latest", "openrouter/auto", "~anthropic/claude-x"].map((id) => listed(id)) };
const DEEPSEEK = "~deepseek/deepseek-flash-latest";

function setup(o: { models?: unknown; modelsMs?: number; streamIdleMs?: number; picks?: Partial<ReturnType<Provider["picks"]>>; zdr?: () => unknown[]; zdrFails?: { status: number } } = {}) {
  const or = fakeServer({
    models: o.models ?? MODELS,
    ...(o.modelsMs ? { modelsMs: o.modelsMs } : {}),
    ...(o.zdr ? { zdr: o.zdr } : {}),
    ...(o.zdrFails ? { zdrFails: o.zdrFails } : {}),
  });
  const models = createModels({
    providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: or.url })],
    active: () => (o.picks ? { provider: "openrouter", picks: o.picks } : undefined),
    log: () => undefined,
    ...(o.streamIdleMs ? { streamIdleMs: o.streamIdleMs, firstTokenMs: o.streamIdleMs } : {}),
  });
  stop.push(async () => {
    models.close();
    await or.stop();
  });
  return { or, models };
}

const req = (model: string, o: Partial<TurnRequest> = {}): TurnRequest => ({
  model,
  effort: "high",
  instructions: "be brief",
  input: [{ role: "user", content: "hi" }],
  tools: [],
  affinity: "a1",
  maxOutput: 4096,
  ...o,
});

function ports() {
  const log: string[] = [];
  return {
    log,
    x: {
      signal: new AbortController().signal,
      effectKey: "k",
      stamp: async (g: string) => void log.push(`stamp:${g}`),
      release: async () => void log.push("release"),
      onText: (d: string) => void log.push(`text:${d}`),
    },
  };
}

const errorOf = async (m: Models, r: TurnRequest, x: ReturnType<typeof ports>["x"]) => {
  try {
    await m.turn(r, x);
  } catch (e) {
    return e;
  }
  return undefined;
};
const kindOf = (e: unknown) => (e instanceof ModelError ? e.kind : "none");

describe("the OpenRouter wire", () => {
  test("the checker pick is terra at medium and resolves by role", () => {
    const { models } = setup();
    expect(OPENROUTER_PICKS.checker).toEqual({ model: "~openai/gpt-terra-latest", effort: "medium" });
    expect(models.resolve("role:checker")).toEqual(OPENROUTER_PICKS.checker);
  });

  test("every OpenRouter request carries ZDR and the ignore list", async () => {
    const { or, models } = setup();
    for (const role of ROLES) {
      const pick = models.resolve(`role:${role}`);
      await models.turn(req(pick.model, { effort: pick.effort }), ports().x);
    }
    expect(or.requests).toHaveLength(ROLES.length);
    for (const r of or.requests) {
      expect(r.body["provider"]).toEqual({ zdr: true });
      expect(r.body["store"]).toBe(false);
    }
  });

  for (const [role, pick, reasoning] of [
    ["advisor", { model: "amazon/ergo-1.0", effort: "medium" }, { effort: "medium" }],
    ["vision", { model: "~moonshotai/kimi-pro-latest", effort: "high" }, { effort: "high" }],
  ] as const) {
    test(`the ${role} role is ${pick.model} at ${pick.effort} effort, sent as reasoning.effort`, async () => {
      const { or, models } = setup();
      expect(models.resolve(`role:${role}`)).toEqual(pick);
      await models.turn(req(pick.model, { effort: pick.effort }), ports().x);
      expect(or.requests.at(-1)?.body["model"]).toBe(pick.model);
      expect(or.requests.at(-1)?.body["reasoning"]).toEqual(reasoning);
    });
  }

  test("an alias's output ceiling comes from its target's zero-data-retention endpoints, capped at MAX_OUTPUT", async () => {
    const target = "deepseek/deepseek-v4.1-flash-1214";
    const { models } = setup({
      models: { data: [listed(DEEPSEEK, { ceiling: 4096, alias: target })] },
      zdr: () => [endpoint(target, 943_718), endpoint(target, 262_144)],
    });
    await models.refresh();
    const c = models.catalog("openrouter");
    expect(c === "cold" ? c : c.models[0]).toMatchObject({ id: DEEPSEEK, output: 131_072 });
  });

  test("a model's ceiling is the max over its zero-data-retention endpoints, ignoring safety-retention ones", async () => {
    const { models } = setup({
      models: { data: [listed("acme/plain", { ceiling: 4096 })] },
      zdr: () => [endpoint("acme/plain", 40_000), endpoint("acme/plain", 943_718, { safetyRetention: true }), endpoint("acme/plain", 70_000), endpoint("acme/plain", 20_000)],
    });
    await models.refresh();
    const c = models.catalog("openrouter");
    expect(c === "cold" ? c : c.models[0]).toMatchObject({ id: "acme/plain", output: 70_000 });
  });

  test("a model absent from the zero-data-retention endpoints keeps its top_provider ceiling", async () => {
    const { models } = setup({
      models: { data: [listed("acme/plain", { ceiling: 32_000 })] },
      zdr: () => [endpoint("other/model", 943_718)],
    });
    await models.refresh();
    const c = models.catalog("openrouter");
    expect(c === "cold" ? c : c.models[0]).toMatchObject({ id: "acme/plain", output: 32_000 });
  });

  test("an unreadable zero-data-retention list does not fail the price refresh", async () => {
    const target = "deepseek/deepseek-v4.1-flash-1214";
    const { models } = setup({
      models: { data: [listed(DEEPSEEK, { ceiling: 4096, alias: target })] },
      zdrFails: { status: 503 },
    });
    await models.refresh();
    const c = models.catalog("openrouter");
    expect(c === "cold" ? c : c.models[0]).toMatchObject({ id: DEEPSEEK, output: 4096 });
  });

  test("the catalog carries whether a model refuses a disabled reasoning and the efforts it takes", async () => {
    const gemini = { ...listed("google/gemini-4-neon"), supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: true, supported_efforts: ["low", "medium", "high"] } };
    const { models } = setup({ models: { data: [gemini] } });
    await models.refresh();
    const c = models.catalog("openrouter");
    expect(c === "cold" ? c : c.models[0]).toMatchObject({ id: "google/gemini-4-neon", reasoning: true, reasoningMandatory: true, reasoningEfforts: ["low", "medium", "high"] });
  });

  test("session affinity header is per agent", async () => {
    const { or, models } = setup();
    await models.turn(req(DEEPSEEK), ports().x);
    await models.turn(req(DEEPSEEK), ports().x);
    await models.turn(req("openrouter/auto"), ports().x);
    expect(or.requests.map((r) => r.headers.get("x-session-id"))).toEqual(["aidenhq:a1", "aidenhq:a1", null]);
  });

  test("anthropic models get one cache breakpoint", async () => {
    const { or, models } = setup();
    await models.turn(req("~anthropic/claude-x"), ports().x);
    const own = [{ role: "user", content: [{ type: "input_text", text: "hi", cache_control: { type: "ephemeral" } }] }];
    await models.turn(req("~anthropic/claude-x", { input: own }), ports().x);
    expect(or.requests[0]?.body["cache_control"]).toEqual({ type: "ephemeral" });
    expect(or.requests[1]?.body["cache_control"]).toBeUndefined();
  });

  test("receipt comes from usage.cost and the generation id is stamped on headers", async () => {
    const { or, models } = setup();
    or.reply({ headers: { "x-generation-id": "gen-123" }, events: answer("hello", { cost: 0.0042 }) });
    const p = ports();
    const r = await models.turn(req(DEEPSEEK), p.x);
    expect(p.log).toEqual(["stamp:gen-123", "text:hello"]);
    expect(r.receipt).toMatchObject({ generationId: "gen-123", costUsd: 0.0042, model: "served-model", tokens: { input: 100, cached: 0, output: 10 }, call: { outcome: "ok", httpStatus: 200 } });
    expect(r.value).toMatchObject({ kind: "final", text: "hello" });
  });

  test("malformed output returns, never throws", async () => {
    const { or, models } = setup();
    or.reply({ events: answer('<tool_call>{"name":"x"}', { cost: 0.001 }) });
    const r = await models.turn(req(DEEPSEEK), ports().x);
    expect(r.value).toMatchObject({ kind: "final", text: '<tool_call>{"name":"x"}' });
    expect(r.receipt.costUsd).toBe(0.001);
  });

  test("a generation id seen only in the stream is stamped before its text, and missing usage is no cost", async () => {
    const { or, models } = setup();
    or.reply({ events: [{ type: "response.created", response: { id: "gen-55" } }, { type: "response.output_text.delta", delta: "hi" }, { type: "response.completed", response: { status: "completed" } }] });
    const p = ports();
    const r = await models.turn(req(DEEPSEEK), p.x);
    expect(p.log).toEqual(["stamp:gen-55", "text:hi"]);
    expect(r.receipt.generationId).toBe("gen-55");
    expect(r.receipt.costUsd).toBeUndefined();
  });

  test("a price list that never loaded fails the call loudly as transient and never fetches on the call path", async () => {
    const { models } = setup({ modelsMs: 5000 });
    const t = performance.now();
    const e = (() => {
      try {
        return models.estimateUsd(req(DEEPSEEK), 1);
      } catch (err) {
        return err;
      }
    })();
    expect(performance.now() - t).toBeLessThan(100);
    expect(e instanceof ModelError && [e.kind, disposition(e.kind)]).toEqual(["transient", "resume"]);
  });
});

// What a failed call comes to: its class, and whether the reservation is released (the vendor ran nothing) or kept for the
// true-up (it may have). A generation named anywhere is stamped first, on the reservation, whatever follows.
const apiError = (status: number, message: string, headers?: Record<string, string>): Reply => ({ status, body: JSON.stringify({ error: { message, code: status } }), ...(headers ? { headers } : {}) });
const inBand = (gen: string, ...events: Record<string, unknown>[]): Reply => ({ headers: { "x-generation-id": gen }, events: [{ type: "response.created" }, ...events] });
const FAILS: [string, Reply, string, string[]][] = [
  ["a 402 for credits", apiError(402, "Insufficient credits"), "quota", ["release"]],
  ["a 401", apiError(401, "No auth credentials found"), "auth", ["release"]],
  ["a 503 with no generation", apiError(503, "upstream overloaded"), "transient", ["release"]],
  ["a 402 asking for fewer max_tokens", apiError(402, "This request requires more credits, or fewer max_tokens"), "request", ["release"]],
  ["a 402 whose credit buys less than the least output bound", apiError(402, "This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 300"), "quota", ["release"]],
  ["a 503 naming a generation: it may have run", apiError(503, "after it began", { "x-generation-id": "gen-9" }), "ambiguous", ["stamp:gen-9"]],
  ["a 429 naming a generation", apiError(429, "temporarily rate-limited upstream", { "x-generation-id": "gen-10" }), "transient", ["stamp:gen-10", "release"]],
  ["an error body naming its generation", { status: 500, body: JSON.stringify({ response: { id: "gen-e1" }, error: { message: "upstream failed", code: 500 } }) }, "ambiguous", ["stamp:gen-e1"]],
  ["a vendor refusal in the stream before any output", inBand("gen-7", { type: "error", code: 402, message: "Insufficient credits" }), "quota", ["stamp:gen-7", "release"]],
  ["a 5xx in the stream before any output", inBand("gen-8", { type: "error", code: 502, message: "upstream went away" }), "ambiguous", ["stamp:gen-8"]],
  ["a refusal in the stream after some output", inBand("gen-9", { type: "response.output_text.delta", delta: "hal" }, { type: "error", code: 429, message: "rate-limited" }), "ambiguous", ["stamp:gen-9"]],
];
describe("a failed call's class and what happens to its reservation", () => {
  for (const [name, reply, kind, log] of FAILS) {
    test(name, async () => {
      const { or, models } = setup();
      or.reply(reply);
      const p = ports();
      expect(kindOf(await errorOf(models, req(DEEPSEEK), p.x))).toBe(kind);
      expect(p.log.filter((l) => !l.startsWith("text:"))).toEqual(log);
    });
  }

  test("an error answer cut off while its body is read is ambiguous and keeps its hold", async () => {
    const enc = new TextEncoder();
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(enc.encode('{"error":{"message":"up'));
              setTimeout(() => c.error(new Error("connection reset")), 10);
            },
          }),
          { status: 500, headers: { "content-type": "application/json", "content-length": "100" } },
        ),
    });
    stop.push(async () => void (await server.stop(true)));
    const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: `http://127.0.0.1:${server.port}` })], active: () => undefined, log: () => undefined });
    stop.push(async () => models.close());
    const held: string[] = [];
    const x = { ...ports().x, release: async () => void held.push("release"), note: async () => void held.push("note") };
    const e = await errorOf(models, req(DEEPSEEK), x);
    expect(e instanceof ModelError && [e.kind, disposition(e.kind), e.status, e.message]).toEqual(["ambiguous", "resume", 500, "the model's error answer went quiet"]);
    expect(held).toEqual(["note"]);
  });

  test("a silent stream is cut as ambiguous, since it was sent; one that ended with nothing at all ran nothing and is transient", async () => {
    const { or, models } = setup({ streamIdleMs: 300 });
    or.reply({ events: [{ type: "response.created" }, { type: "response.output_text.delta", delta: "par" }, { type: "response.completed" }], hangAfter: 2 }, { events: [{ type: "response.created" }], hangAfter: 1 }, { events: [] });
    for (const kind of ["ambiguous", "ambiguous", "transient"]) {
      const p = ports();
      const t = performance.now();
      expect(kindOf(await errorOf(models, req(DEEPSEEK), p.x))).toBe(kind);
      expect(performance.now() - t).toBeLessThan(2000);
      // Sent: the reservation stays for the true-up. Ended with nothing: it is released.
      expect(p.log.includes("release")).toBe(kind === "transient");
    }
  });
});

// ---- what each try leaves in core.spend

const limits = () => ({ dayUsd: 10, monthUsd: 100 });
const dbReq = (model: string) => req(model, { effort: "", instructions: "" });
const dbPorts = (ws: WorkspaceId, store = db.store) => ({
  stamp: (id: string, gen: string) => store.tx((tx) => stampGeneration(tx, { ws, id }, gen)),
  release: (id: string, call?: Parameters<typeof releaseUnstarted>[2]) => store.tx((tx) => releaseUnstarted(tx, { ws, id }, call)),
  note: (id: string, call: Parameters<typeof noteCall>[3], spent?: Parameters<typeof noteCall>[4]) => store.tx((tx) => noteCall(tx, ws, id, call, spent)),
});
const spend = async (ws: string, store = db.store) =>
  (await store.tx((tx) => tx.query("select step, try, status, outcome, http_status, generation_id, cost_usd::float8 as cost from core.spend where workspace_id = $1 order by step, try", [ws]))).rows;
const outcomes = async (ws: string) => (await spend(ws)).map((r) => [r.status, r.outcome, r.http_status]);
const catalog = (id = "m") => async () => [{ id, in: 1, cachedIn: 1, out: 1, output: 1000 }];
// A gateway on the fake vendor, one model `m` listed, and an attempt whose steps run through `modelStep`. The day's limit is the
// install's, so a test that fits a call to it takes a database of its own.
async function spendWorld(o: { ownDb?: boolean } = {}) {
  const own = o.ownDb ? await withDb() : undefined;
  if (own) stop.push(() => own.drop());
  const store = own?.store ?? db.store;
  const or = fakeServer({ models: { data: [listed("m")] } });
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: or.url })], active: () => undefined, log: () => undefined });
  stop.push(async () => {
    models.close();
    await or.stop();
  });
  await models.refresh();
  const a = await modelAttempt(store);
  const step = (lim: typeof limits = limits) => modelStep(store, a, { limits: lim });
  const run = (name: string, o: { estimateUsd?: number; signal?: AbortSignal; lim?: typeof limits } = {}) =>
    step(o.lim)(name, { schema: Turn, estimateUsd: o.estimateUsd ?? 0.1, ...(o.signal ? { signal: o.signal } : {}), call: modelCall(models, dbReq("m"), dbPorts(a.ref.ws, store)) }).catch((e: unknown) => e);
  return { or, models, a, ws: a.ref.ws, run, store, spend: () => spend(a.ref.ws, store) };
}

test("a ChatGPT 403 is the request's, not a lost sign-in: nothing is marked signed out", async () => {
  const chatgpt = createChatGPT({ store: { secret: () => undefined, saveSecret: () => undefined }, log: () => undefined, now: Date.now });
  const base = createOpenRouter({ secret: { secret: () => "k" } });
  const provider = (status: number, message: string): Provider => ({ ...base, id: "chatgpt", classify: chatgpt.classify, prices: catalog(), send: async () => new Response(JSON.stringify({ error: { message } }), { status }) });
  const a = await modelAttempt(db.store);
  const signedOut: string[] = [];
  const attempt = async (n: string, p: Provider) => {
    const models = createModels({ providers: [p], active: () => ({ provider: "chatgpt" }), authFailed: async (id) => void signedOut.push(id), log: () => undefined });
    stop.push(async () => models.close());
    await models.refresh();
    return modelStep(db.store, a, { limits })(n, { schema: Turn, estimateUsd: 0.1, call: modelCall(models, dbReq("m"), dbPorts(a.ref.ws)) }).catch((e: unknown) => e);
  };
  const err = await attempt("m#1", provider(403, "Forbidden"));
  expect(kindOf(err)).toBe("request");
  expect(signedOut).toEqual([]);
  // A 401 still is one.
  await attempt("m#2", provider(401, "expired"));
  expect(signedOut).toEqual(["chatgpt"]);
});

test("a restart prices from the saved list while the vendor is offline; a first start fails loudly; a corrupt copy is said and ignored", async () => {
  const saved = new Map<string, unknown>();
  const catalogs: NonNullable<Parameters<typeof createModels>[0]["catalogs"]> = { load: async (p, a) => saved.get(`${p}/${a}`), save: async (p, a, m) => void saved.set(`${p}/${a}`, JSON.parse(JSON.stringify(m))) };
  const logs: string[] = [];
  const log = (m: string) => void logs.push(m);
  const or = fakeServer({ models: { data: [listed("m")] } });
  stop.push(() => or.stop());
  const online = createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: or.url })], active: () => undefined, log, catalogs });
  stop.push(async () => online.close());
  await online.refresh();
  expect(saved.size).toBe(1);
  // The same install, restarted with the vendor unreachable.
  const down = createOpenRouter({ secret: { secret: () => "k" }, upstream: "http://127.0.0.1:9" });
  const restarted = createModels({ providers: [down], active: () => undefined, log, catalogs });
  stop.push(async () => restarted.close());
  await restarted.hydrate();
  await restarted.refresh();
  expect(restarted.catalog()).not.toBe("cold");
  expect(restarted.estimateUsd(req("m"), 10).usd).toBeGreaterThan(0);
  // Another key is another account: its list is not this one's.
  const other = createModels({ providers: [createOpenRouter({ secret: { secret: () => "other-key" }, upstream: "http://127.0.0.1:9" })], active: () => undefined, log, catalogs });
  stop.push(async () => other.close());
  await other.hydrate();
  await other.refresh();
  expect(other.catalog()).toBe("cold");
  const cold = (() => {
    try {
      return other.estimateUsd(req("m"), 10);
    } catch (e) {
      return e;
    }
  })();
  expect(cold instanceof ModelError && [cold.kind, disposition(cold.kind)]).toEqual(["transient", "resume"]);
  expect(String((cold as Error).message)).toContain("no model list");
  // A copy that does not parse is said and counts as none.
  saved.set(`openrouter/${[...saved.keys()][0]?.split("/")[1]}`, [{ id: 5 }]);
  const corrupt = createModels({ providers: [down], active: () => undefined, log, catalogs });
  stop.push(async () => corrupt.close());
  await corrupt.hydrate();
  await corrupt.refresh();
  expect(corrupt.catalog()).toBe("cold");
  expect(logs.some((l) => l.includes("unreadable"))).toBe(true);
});

test("a call that fails on the network keeps the failure as its cause", async () => {
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: "http://127.0.0.1:9" })], active: () => undefined, log: () => undefined });
  stop.push(async () => models.close());
  const e = await models.embed(["x"], { effectKey: "k" }).catch((x: unknown) => x);
  expect((e as { cause?: { code?: string } }).cause?.code).toBeDefined();
});

test("a try's outcome is typed and recorded: 503 with no generation is transient, with one ambiguous, a ZDR 404 is remembered", async () => {
  const w = await spendWorld();
  w.or.reply(
    { status: 503, headers: { "retry-after": "2" }, body: JSON.stringify({ error: { message: "down" } }) },
    { status: 502, headers: { "x-generation-id": "gen-x" }, body: JSON.stringify({ error: { message: "bad" } }) },
    { status: 404, body: JSON.stringify({ error: { code: 404, message: "No endpoints found matching your data policy (Zero data retention)." } }) },
  );
  const t = await w.run("s#1");
  expect(t instanceof ModelError && [t.kind, t.retryAfterMs, disposition(t.kind)]).toEqual(["transient", 2000, "resume"]);
  const amb = await w.run("s#2");
  expect(amb instanceof ModelError && [amb.kind, disposition(amb.kind)]).toEqual(["ambiguous", "resume"]);
  expect(kindOf(await w.run("s#3"))).toBe("model_unavailable");
  const before = w.or.requests.length;
  expect(kindOf(await w.run("s#4"))).toBe("model_unavailable");
  expect(w.or.requests.length).toBe(before);
  expect(await outcomes(w.ws)).toEqual([
    ["settled", "transient", 503],
    ["reserved", "ambiguous", 502],
    ["settled", "model_unavailable", 404],
    ["settled", "model_unavailable", null],
  ]);
  w.models.memory.clear();
  w.or.reply({ events: answer("ok", { cost: 0.01 }) });
  expect(await w.run("s#5")).toMatchObject({ kind: "final" });
});

test("a call that ends with no generation, no usage and no output is a transient pre-output failure, and an error answer that goes quiet is recorded ambiguous", async () => {
  const base = createOpenRouter({ secret: { secret: () => "k" } });
  const events = (...e: object[]) => new Response(e.map((x) => `data: ${JSON.stringify(x)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  const quiet = new Response(new ReadableStream({ start: (c) => c.error(new Error("reset")) }), { status: 500 });
  const sends = [events({ type: "response.completed", response: {} }), quiet];
  const provider: Provider = { ...base, prices: catalog(), send: async () => sends.shift()! };
  const models = createModels({ providers: [provider], active: () => undefined, log: () => undefined });
  stop.push(async () => models.close());
  await models.refresh();
  const a = await modelAttempt(db.store);
  const run = (n: string) => modelStep(db.store, a, { limits })(n, { schema: Turn, estimateUsd: 0.1, call: modelCall(models, dbReq("m"), dbPorts(a.ref.ws)) }).catch((e: unknown) => e);
  const empty = await run("e#1");
  expect(empty instanceof ModelError && [empty.kind, disposition(empty.kind)]).toEqual(["transient", "resume"]);
  expect(kindOf(await run("e#2"))).toBe("ambiguous");
  expect(await outcomes(a.ref.ws)).toEqual([
    ["settled", "transient", 200],
    ["reserved", "ambiguous", 500],
  ]);
});

test("an abort settles the reservation: released when it never started, closed by the reconciler once its attempt stops when it did", async () => {
  const w = await spendWorld();
  // Stopped before the request left: nothing ran.
  const early = new AbortController();
  early.abort(new Error("stopped"));
  await w.run("s#1", { signal: early.signal });
  expect((await w.spend())[0]).toMatchObject({ status: "settled", outcome: "transient" });
  // Stopped while the vendor is working on it: the hold stays until the attempt is no longer running, then closes.
  const live = new AbortController();
  w.or.reply({ headersGate: new Promise(() => undefined), headers: { "x-generation-id": "gen-hang" }, events: answer("never") });
  const running = w.run("s#2", { signal: live.signal });
  await until("the request to reach the vendor", async () => w.or.requests.length >= 1);
  live.abort(new Error("stopped"));
  await running;
  expect((await w.spend())[1]).toMatchObject({ status: "reserved" });
  await db.store.tx((tx) => tx.query("update core.attempts set state = 'failed' where workspace_id = $1 and id = $2", [w.ws, w.a.ref.attempt]));
  await reconcileSpend(db.store);
  expect((await w.spend())[1]?.status).not.toBe("reserved");
});

test("late stamp after reclaim touches nothing", async () => {
  const w = await spendWorld();
  // Try 1's headers come late; try 2 (the engine's retry) closes try 1's reservation and answers first, with no generation id.
  let lateHeaders = () => {};
  const gate = new Promise<void>((r) => (lateHeaders = r));
  w.or.reply({ headersGate: gate, headers: { "x-generation-id": "gen-late" }, events: answer("one", { cost: 0.01 }) }, { events: answer("two", { cost: 0.02 }) });
  const first = w.run("model#1", { estimateUsd: 0.5 });
  // Try 1 has reserved and reached the server (which hands it the gated reply) before try 2 starts.
  await until("try 1's request", async () => w.or.requests.length === 1);
  expect(await w.run("model#1", { estimateUsd: 0.5 })).toMatchObject({ kind: "final", text: "two" });
  const got = async () => (await w.spend()).map((r) => ({ try: r.try, status: r.status, cost: r.cost, generation_id: r.generation_id }));
  expect(await got()).toEqual([
    { try: 1, status: "estimated", cost: 0.5, generation_id: null },
    { try: 2, status: "settled", cost: 0.02, generation_id: null },
  ]);
  // The late headers stamp nothing: the reservation they named was already closed.
  lateHeaders();
  expect(await first).toMatchObject({ kind: "final", text: "two" });
  expect((await got())[1]).toEqual({ try: 2, status: "settled", cost: 0.02, generation_id: null });
});

test("a plan call settles at its estimate, priced on the tokens it used", async () => {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const access = `${b64({})}.${b64({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })}.s`;
  const tokens = { client_id: "app_EMoamEEZ73f0CkXaXp7hrann", access_token: access, refresh_token: "r", id_token: "", expires_at: Date.now() + 3_600_000, account_id: "acct", user: "u1", saved_at: "" };
  const codex = fakeServer({ prefix: "/backend-api/codex", models: { models: [{ slug: "gpt-6-luna" }] } });
  const store = { secret: (n: string) => (n === "chatgpt_tokens" ? JSON.stringify(tokens) : undefined), saveSecret: () => undefined };
  const models = createModels({ providers: [createChatGPT({ store, log: () => undefined, now: Date.now, apiBase: codex.url })], active: () => ({ provider: "chatgpt" }), log: () => undefined });
  stop.push(async () => {
    models.close();
    await codex.stop();
  });
  await models.refresh();
  const a = await modelAttempt(db.store);
  await modelStep(db.store, a, { limits })("model#1", { schema: Turn, estimateUsd: 1, call: modelCall(models, dbReq("gpt-6-luna"), dbPorts(a.ref.ws)) });
  // 100 input and 10 output tokens at the luna estimate ($0.50 and $4 per million).
  expect((await spend(a.ref.ws)).map((r) => [r.try, r.status, r.cost])).toEqual([[1, "settled", (100 * 0.5 + 10 * 4) / 1e6]]);
});

test("a call refused before any generation consumes no budget", async () => {
  const w = await spendWorld({ ownDb: true });
  // The whole day's limit fits this one estimate only if the refused try released its hold.
  const lim = () => ({ dayUsd: 0.6, monthUsd: 100 });
  w.or.reply({ status: 402, body: JSON.stringify({ error: { message: "insufficient credits" } }) }, { events: answer("ok", { cost: 0.01 }) });
  expect(await w.run("model#1", { estimateUsd: 0.5, lim })).toBeInstanceOf(Error);
  expect(await w.run("model#1", { estimateUsd: 0.5, lim })).toMatchObject({ kind: "final", text: "ok" });
  expect((await w.spend()).map((r) => [r.try, r.status, r.cost])).toEqual([
    [1, "settled", 0],
    [2, "settled", 0.01],
  ]);
});

test("a stream that fails before any output costs nothing; one that fails after output keeps its hold", async () => {
  const w = await spendWorld();
  // An upstream's rate limit, reported in the stream after the generation was named (the advisor's 7 phantom $1.92 rows).
  const failed = (id: string, code: number, message: string) => ({ type: "response.failed", response: { id, status: "failed", error: { code, message } } });
  w.or.reply(
    { events: [{ type: "response.created", response: { id: "gen-rl" } }, failed("gen-rl", 429, "temporarily rate-limited upstream")] },
    { events: [{ type: "response.created", response: { id: "gen-mid" } }, { type: "response.output_text.delta", delta: "half an ans" }, failed("gen-mid", 502, "upstream went away")] },
  );
  expect(await w.run("advice", { estimateUsd: 1.92 })).toMatchObject({ message: expect.stringMatching(/rate-limited/) });
  expect(await w.run("other", { estimateUsd: 0.5 })).toMatchObject({ message: expect.stringMatching(/went away/) });
  expect((await w.spend()).map((r) => [r.step, r.status, r.cost, r.generation_id])).toEqual([
    ["advice", "settled", 0, "gen-rl"],
    ["other", "reserved", null, "gen-mid"],
  ]);
});

test("a failure event that reports usage was billed: it settles at that and is never made again; one with none is free to retry", async () => {
  const w = await spendWorld();
  const failed = (spent?: Record<string, unknown>) => ({ type: "response.failed", response: { status: "failed", error: { code: 429, message: "rate-limited upstream" }, ...(spent ? { usage: spent } : {}) } });
  w.or.reply(
    { events: [failed(usage({ input: 100, output: 0, cost: 0.2 }))] },
    { events: [failed({ input_tokens: 100, output_tokens: 0, cost: null })] },
    { events: [failed()] },
    { events: [failed({ input_tokens: 0, output_tokens: 0, cost: 0 })] },
  );
  expect(await w.run("billed", { estimateUsd: 1 })).toMatchObject({ kind: "ambiguous" });
  expect(await w.run("billed-unpriced", { estimateUsd: 1 })).toMatchObject({ kind: "ambiguous" });
  expect(await w.run("free", { estimateUsd: 1 })).toMatchObject({ kind: "transient" });
  expect(await w.run("free-zeros", { estimateUsd: 1 })).toMatchObject({ kind: "transient" });
  expect((await w.spend()).map((r) => [r.step, r.status, r.cost])).toEqual([
    ["billed", "settled", 0.2],
    // No cost reported: its tokens at the model's listed price.
    ["billed-unpriced", "settled", expect.any(Number)],
    ["free", "settled", 0],
    ["free-zeros", "settled", 0],
  ]);
});

// ---- the chosen provider

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = `${b64({ alg: "none" })}.${b64({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct-1", chatgpt_plan_type: "plus" } })}.sig`;
const TOKENS = JSON.stringify({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann", access_token: jwt, refresh_token: "rt-1", id_token: "", expires_at: Date.now() + 3_600_000, account_id: "acct-1", user: "u1", saved_at: new Date().toISOString(), generation: "g1" });
const setting = (key: string, value: unknown, base: number): Change => ({ subject: { kind: "setting", key }, value, base });

// The kernel's wiring: the live settings view picks the provider, the connection row says whether it can take a call.
async function providerWorld() {
  const w = await settingsWorld();
  const or = fakeServer({ models: { data: [listed(DEEPSEEK), listed("custom/or-pick")] } });
  const codex = fakeServer({ prefix: "/backend-api/codex", tokenFails: { status: 400, body: { error: "invalid_grant" } }, models: { models: [{ slug: "gpt-6-luna", priority: 1 }, { slug: "gpt-6.2-sol", priority: 2 }] } });
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'models', 'official', 'd', 'loaded')", [w.ws]);
    for (const p of ["openrouter", "chatgpt", "claude"]) await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, 'models', '{\"kind\":\"http\"}', 'needs_connect')", [w.ws, p]);
  });
  const vault = new Map([["chatgpt_tokens", TOKENS]]);
  const chatgpt = createChatGPT({ store: { secret: (n) => vault.get(n), saveSecret: (n, v) => void vault.set(n, v) }, log: () => undefined, now: Date.now, apiBase: codex.url, issuer: codex.url });
  const readiness = () => providerReadiness(w.core.store, w.ws, { id: "chatgpt", label: "ChatGPT" });
  const models: Models = createModels({
    providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: or.url }), chatgpt],
    active: activeFromSettings((k) => w.core.view.get(w.ws, k)),
    ready: (id) => (id === "openrouter" ? Promise.resolve(undefined) : readiness()),
    authFailed: (id, startedAt) => w.core.store.tx((tx) => markSignedOut(tx, w.ws, id, startedAt)),
    log: () => undefined,
  });
  stop.push(async () => {
    models.close();
    await or.stop();
    await codex.stop();
    await w.close();
  });
  const connect = (status: "connected" | "needs_connect") => w.core.store.tx((tx) => reportStatus(tx, w.ws, "chatgpt", { status, ...(status === "connected" ? { account: "me@x.test" } : {}) }));
  const save = async (key: string, value: unknown) => {
    const base = Number((await w.s.read(w.ws, [{ kind: "setting", key }]))[0]?.rev ?? 0);
    const r = await w.s.ownerSave(w.ws, w.ownerId, [setting(key, value, base)], "board");
    if ("kind" in r) throw new Error(r.why);
  };
  const turn = (model: string, effort = "high") => models.turn(req(model, { effort }), { signal: new AbortController().signal, effectKey: "k", stamp: async () => undefined, release: async () => undefined });
  // The view follows a save through its change notice: wait for it before the next call.
  const follow = (key: string, value: unknown) => until(`the view to read ${key}`, async () => w.core.view.get(w.ws, key) === value);
  // ChatGPT chosen and connected, its list loaded.
  const useChatGPT = async () => {
    await connect("connected");
    await save("model_provider", "chatgpt");
    await follow("model_provider", "chatgpt");
    await models.refresh();
  };
  return { w, or, codex, models, connect, save, turn, follow, readiness, useChatGPT };
}
const NOT_READY = "ChatGPT isn't ready: needs reconnecting. The sign-in stopped working.";

test("model calls follow the chosen provider through settings changes, with no restart", async () => {
  const x = await providerWorld();
  await x.connect("connected");
  await x.models.refresh();
  // Nothing chosen: today's default, OpenRouter.
  expect(x.models.resolve("role:default").model).toBe(DEEPSEEK);
  await x.turn(DEEPSEEK);
  expect(x.or.requests.filter((r) => r.path === "/responses" || r.path === "/chat/completions").length).toBeGreaterThan(0);
  const orSent = x.or.requests.length;

  await x.save("model_provider", "chatgpt");
  await x.follow("model_provider", "chatgpt");
  await x.models.refresh();
  const pick = x.models.resolve("role:default");
  expect(pick.model).toBe("gpt-6-luna");
  await x.turn(pick.model, pick.effort);
  expect(x.codex.requests.filter((r) => r.path === "/responses")).toHaveLength(1);
  expect(x.or.requests).toHaveLength(orSent);

  // Back to OpenRouter, with a per-role pick of the owner's.
  await x.save("model_provider", "openrouter");
  await x.save("model_picks", { openrouter: { checker: { model: "custom/or-pick", effort: "low" } } });
  await x.follow("model_provider", "openrouter");
  await until("the checker pick to apply", async () => x.models.resolve("role:checker").model === "custom/or-pick");
  await x.models.refresh();
  await x.turn("custom/or-pick", "low");
  expect(x.or.requests.length).toBeGreaterThan(orSent);
  expect(x.codex.requests.filter((r) => r.path === "/responses")).toHaveLength(1);

  // With ChatGPT chosen again, a private call still goes to OpenRouter, on the owner's OpenRouter pick.
  await x.save("model_provider", "chatgpt");
  await x.follow("model_provider", "chatgpt");
  expect(x.models.resolve("role:checker").model).not.toBe("custom/or-pick");
  expect(x.models.resolve("role:checker", { private: true }).model).toBe("custom/or-pick");
});

test("a chosen provider that is not connected refuses with the Board's reason, never another provider", async () => {
  const x = await providerWorld();
  await x.useChatGPT();
  await x.connect("needs_connect");
  const err = await x.turn("gpt-6-luna").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ModelError);
  expect(err).toMatchObject({ kind: "auth", unsent: true, message: NOT_READY });
  expect(x.codex.requests).toHaveLength(0);
  expect(x.or.requests.filter((r) => r.path !== "/models")).toHaveLength(0);
});

test("a revoked sign-in marks the connection, so the next call refuses with the reconnect reason and sends nothing", async () => {
  const x = await providerWorld();
  await x.useChatGPT();
  expect(await x.readiness()).toBeUndefined();
  x.codex.reply({ status: 401, body: JSON.stringify({ error: { code: "auth", message: "token revoked" } }) });
  expect(await x.turn("gpt-6-luna").catch((e: unknown) => e)).toMatchObject({ kind: "auth", unsent: false });
  expect(await x.readiness()).toBe(NOT_READY);
  const sent = x.codex.requests.length;
  expect(await x.turn("gpt-6-luna").catch((e: unknown) => e)).toMatchObject({ kind: "auth", unsent: true, message: NOT_READY });
  expect(x.codex.requests).toHaveLength(sent);
});

test("a rejected OpenRouter key marks its connection, and a late refusal of the key it replaced does not", async () => {
  const x = await providerWorld();
  const status = async () => (await x.w.q("select status from core.connections where workspace_id = $1 and name = 'openrouter'", [x.w.ws]))[0]?.status;
  const ok = () => x.w.core.store.tx((tx) => reportStatus(tx, x.w.ws, "openrouter", { status: "connected" }));
  const reject = { status: 401, body: JSON.stringify({ error: { message: "User not found." } }) };
  await ok();
  // The old key's call is in flight (its refusal is slow); the owner saves a working key meanwhile, and the row stays connected throughout.
  // Slow enough that the replacement is saved first, even on a loaded runner.
  x.or.reply({ ...reject, headersMs: 1_500 });
  const old = x.turn(DEEPSEEK).catch((e: unknown) => e);
  await until("the old call to reach the vendor", async () => x.or.requests.some((r) => r.path !== "/models"));
  await ok();
  expect(await old).toMatchObject({ kind: "auth" });
  expect(await status()).toBe("connected");
  // A rejection of the current key marks it, so Get started asks for a model again.
  x.or.reply(reject);
  expect(await x.turn(DEEPSEEK).catch((e: unknown) => e)).toMatchObject({ kind: "auth" });
  expect(await status()).toBe("needs_connect");
});

test("a late auth failure from a call that began before the owner's latest sign-in leaves the new login connected", async () => {
  const x = await providerWorld();
  await x.useChatGPT();
  x.codex.reply({ status: 401, headersMs: 300, body: JSON.stringify({ error: { code: "auth", message: "token revoked" } }) });
  const old = x.turn("gpt-6-luna").catch((e: unknown) => e);
  await until("the old call to reach the backend", async () => x.codex.requests.some((r) => r.path === "/responses"));
  await x.connect("needs_connect");
  await x.connect("connected");
  expect(await old).toMatchObject({ kind: "auth" });
  expect(await x.readiness()).toBeUndefined();
});

test("model_picks takes only what the gateway reads: a malformed pick is refused before it can stop every role", async () => {
  const x = await settingsWorld();
  stop.push(() => x.close());
  const save = async (value: unknown) => {
    const base = Number((await x.s.read(x.ws, [{ kind: "setting", key: "model_picks" }]))[0]?.rev ?? 0);
    return x.s.ownerSave(x.ws, x.ownerId, [setting("model_picks", value, base)], "board");
  };
  expect(await save({ openrouter: { chat: "my-model" } })).toMatchObject({ kind: "refused", code: "invalid" });
  expect(await save({ openrouter: { reviewer: { model: "m", effort: "" } } })).toMatchObject({ kind: "refused", code: "invalid" });
  expect(await save({ openrouter: { checker: { model: "custom/or-pick", effort: "low" } } })).toMatchObject({ revision: expect.any(String) });
});

// ---- the canary

const GOOD = "vendor/good";
const BROKEN = "vendor/broken";
const FLAKY = "vendor/flaky";
const BUSY = "vendor/busy";
const MESSAGES_BROKEN = "vendor/messages-broken";
const MESSAGES_EARLY = "vendor/messages-early";
const MESSAGES_REFUSED = "vendor/messages-refused";
const MESSAGES_STARTED = "vendor/messages-started";
const PRICE = (id: string): CatalogModel => ({ id, in: 1, cachedIn: 0.1, out: 2, output: 8192 });
const canaryLimits = { dayUsd: 100, monthUsd: 1000, taskUsd: 50 };
const on = (model: string, provider: "openrouter" | "chatgpt" = "openrouter") => ({ model, provider });
const messages = (model: string) => ({ model, provider: "openrouter" as const, engine: "claude-code", route: "messages" as const });

// The day's limit is the install's: a case that fits a probe to it takes a database of its own.
async function canaryWorld(o: { dayUsd?: number; fullAfterEnvelope?: true; priceIn?: number; classify?: GatewayDeps["classify"]; ownDb?: boolean } = {}) {
  const d = o.ownDb ? await withDb() : db;
  if (o.ownDb) stop.push(() => d.drop());
  const ws = WorkspaceId.parse(crypto.randomUUID());
  await d.owner.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
  // One model's endpoint refuses what the others take; another is rate limited; a third refuses only its first probe.
  let flaky = 0;
  const failed = { type: "response.failed", response: { status: "failed", error: { code: 400, message: "stream refused" } } };
  const invalid = (message: string) => ({ events: [{ type: "error", error: { type: "invalid_request_error", error_type: "invalid_request", message } }] });
  const or = fakeServer({
    route: (_h, body, path) => {
      if (body["model"] === FLAKY && flaky++ === 0) return { status: 404, body: JSON.stringify({ error: { code: 404, message: "No endpoints found matching your data policy (Zero data retention)" } }) };
      if (body["model"] === MESSAGES_BROKEN) return path === "/messages" ? { status: 400, body: JSON.stringify({ error: { code: 400, message: "Provider returned error: messages not supported for this model" } }) } : undefined;
      if (body["model"] === MESSAGES_EARLY && path === "/messages") return { events: [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, failed] };
      if (body["model"] === MESSAGES_REFUSED && path === "/messages") return invalid("stream refused: messages not supported");
      if (body["model"] === MESSAGES_STARTED && path === "/messages") return { events: [{ type: "message_start", message: { id: "msg_started", usage: { input_tokens: 12, output_tokens: 0 } } }, invalid("stream refused after start").events[0]!] };
      if (body["model"] === BROKEN) return { status: 400, body: JSON.stringify({ error: { code: 400, message: "Provider returned error: tool format not supported for this model" } }) };
      // A stream that fails: before any output it is the vendor refusing the call; after output the model ran.
      if (body["model"] === "vendor/early") return { events: [failed] };
      if (body["model"] === "vendor/late") return { events: [{ type: "response.output_text.delta", delta: "o" }, failed] };
      if (body["model"] === BUSY) return { status: 429, body: JSON.stringify({ error: { code: 429, message: "rate limited upstream" } }) };
      return undefined;
    },
  });
  stop.push(() => or.stop());
  let asked = 0;
  const gateway: GatewayDeps = {
    store: d.store,
    limits: () => ({ ...canaryLimits, ...(o.dayUsd === undefined ? {} : { dayUsd: o.dayUsd }), ...(o.fullAfterEnvelope && asked++ > 0 ? { dayUsd: 0 } : {}) }),
    price: (m) => (m === "vendor/cold" ? "cold" : m.startsWith("vendor/") ? { ...PRICE(m), ...(o.priceIn === undefined ? {} : { in: o.priceIn, out: o.priceIn }) } : "unlisted"),
    openrouterKey: () => "or-key",
    upstream: or.url,
    classify: o.classify ?? ((_p, status, text) => createOpenRouter({ secret: { secret: () => "k" } }).classify(status, text)),
  };
  const deps = { store: d.store, ws, gateway, release: "core-2026.12.20", confirmMs: 0, log: () => undefined };
  const open = async () => (await d.owner.tx((tx) => tx.query("select 1 from core.spend where workspace_id = $1 and status = 'reserved'", [ws]))).rows.length;
  return { ws, or, deps, open };
}

test("a model whose endpoint refuses the request is unhealthy and named; a rate limit is not", async () => {
  const w = await canaryWorld();
  // A rate limited probe is asked again by the gateway until the probe's own deadline, which only this test shortens.
  const report = await runCanary({ ...w.deps, idleMs: 400 }, [on(GOOD), on(BROKEN), on(BUSY), on(GOOD)]);
  expect(report.release).toBe("core-2026.12.20");
  expect(report.problems).toEqual([{ model: BROKEN, provider: "openrouter", route: "responses", status: 400, error: "Provider returned error: tool format not supported for this model" }]);
  // One request per distinct model, a second only for the refused one, each as an agent's call: a Responses stream with one small tool, ZDR on.
  // The rate limited one is asked again by the gateway until the probe's deadline: how many times is the clock's.
  const asked = w.or.requests.filter((r) => r.body["model"] !== BUSY);
  expect(asked).toHaveLength(3);
  expect(w.or.requests.filter((r) => r.body["model"] === BUSY).length).toBeGreaterThanOrEqual(1);
  expect(w.or.requests.filter((r) => r.body["model"] === BROKEN)).toHaveLength(2);
  for (const r of asked) {
    expect(r.path).toBe("/responses");
    expect(r.body["stream"]).toBe(true);
    expect(r.body["provider"]).toEqual({ zdr: true });
    expect(Array.isArray(r.body["tools"]) && r.body["tools"].length).toBe(1);
  }
  // A few tokens, booked: the canary's envelope is closed and its calls are spend.
  expect(report.costUsd).toBeGreaterThan(0);
  expect(report.costUsd).toBeLessThan(0.1);
  expect(await w.open()).toBe(0);
  // GOOD answered with output and is listed ok; BUSY's rate limit proves nothing and is not.
  expect(report.ok.map((k) => k.model)).toEqual([GOOD]);
});

test("a probe refused once is asked again: a transient routing 404 that clears is not a problem and raises no alert", async () => {
  const w = await canaryWorld();
  const report = await runCanary(w.deps, [on(FLAKY)]);
  expect(report.problems).toEqual([]);
  // The first probe was refused, the second took the request.
  expect(w.or.requests.map((r) => r.body["model"])).toEqual([FLAKY, FLAKY]);
  // Both calls sit in the one closed envelope and settle as spend.
  expect(report.costUsd).toBeGreaterThan(0);
  expect(await w.open()).toBe(0);
  // It answered the second time: listed ok, the evidence that resolves an earlier incident for it.
  expect(report.ok).toEqual([{ model: FLAKY, provider: "openrouter", route: "responses" }]);
  // The confirmation cleared the refusal the first probe remembered: the next probe reaches the provider, not the cache.
  const before = w.or.requests.length;
  expect((await runCanary(w.deps, [on(FLAKY)])).problems).toEqual([]);
  expect(w.or.requests.length).toBe(before + 1);
});

// A stream that fails is a refusal only before any output; a Messages refusal is named, and what the call reported before it failed is kept.
type Target = Parameters<typeof runCanary>[1][number];
const STREAMS: { name: string; targets: Target[]; refused: string; route: "responses" | "messages"; status: number; error: string; paths?: string[]; cost?: "none" | "booked" }[] = [
  { name: "a Responses stream that fails before output is a refusal, one that fails after output is not", targets: [on("vendor/early"), on("vendor/late")], refused: "vendor/early", route: "responses", status: 400, error: "stream refused" },
  { name: "an empty Messages block before a stream failure is not output", targets: [messages(MESSAGES_EARLY)], refused: MESSAGES_EARLY, route: "messages", status: 400, error: "stream refused" },
  { name: "a Messages stream refusal carrying the Anthropic error type is named, probed once more, and costs nothing", targets: [messages(MESSAGES_REFUSED)], refused: MESSAGES_REFUSED, route: "messages", status: 400, error: "stream refused: messages not supported", paths: ["/messages", "/messages"], cost: "none" },
  { name: "a Messages refusal after message_start keeps the input it reported", targets: [messages(MESSAGES_STARTED)], refused: MESSAGES_STARTED, route: "messages", status: 200, error: "stream refused after start", cost: "booked" },
];
for (const c of STREAMS) {
  test(c.name, async () => {
    const w = await canaryWorld();
    const report = await runCanary(w.deps, c.targets);
    expect(report.problems).toEqual([{ model: c.refused, provider: "openrouter", route: c.route, status: c.status, error: c.error }]);
    if (c.paths) expect(w.or.requests.map((r) => r.path)).toEqual(c.paths);
    if (c.cost === "none") expect(report.costUsd).toBe(0);
    if (c.cost === "booked") expect(report.costUsd).toBeGreaterThan(0);
  });
}

test("a code-review target is probed on its engine's route: a Messages-only refusal is named and the same model's Responses call stays quiet", async () => {
  const w = await canaryWorld();
  const report = await runCanary(w.deps, [
    messages(MESSAGES_BROKEN),
    messages(MESSAGES_BROKEN),
    { model: MESSAGES_BROKEN, provider: "openrouter", engine: "codex", route: "responses" },
    messages(GOOD),
  ]);
  expect(report.problems).toEqual([{ model: MESSAGES_BROKEN, provider: "openrouter", route: "messages", status: 400, error: "Provider returned error: messages not supported for this model" }]);
  // The duplicate is one probe, asked again after its refusal; the same model on the other engine's route is its own.
  expect(w.or.requests.map((r) => r.path).sort()).toEqual(["/messages", "/messages", "/messages", "/responses"]);
  for (const r of w.or.requests.filter((x) => x.path === "/messages")) {
    expect(r.body).toMatchObject({ messages: [{ role: "user", content: "Reply with the single word: ok." }], max_tokens: 256, stream: true });
    expect(r.body["input"]).toBeUndefined();
    expect(r.body["tools"]).toMatchObject([{ name: "canary" }]);
  }
});

test("a Chat Completions engine is probed on its own route with an OpenAI-completions body", async () => {
  const w = await canaryWorld();
  const report = await runCanary(w.deps, [{ model: GOOD, provider: "openrouter", engine: "codegenie", route: "chat/completions" }]);
  expect(report.problems).toEqual([]);
  expect(w.or.requests).toHaveLength(1);
  expect(w.or.requests[0]!.path).toBe("/chat/completions");
  expect(w.or.requests[0]!.body).toMatchObject({ messages: [{ role: "user", content: "Reply with the single word: ok." }], tools: [{ type: "function", function: { name: "canary" } }], max_tokens: 256, stream: true });
});

// A probe that cannot prove anything about the model is skipped, not reported: no request reaches the vendor, or the one that did was the model's.
for (const [name, world, targets, want] of [
  ["a canary that no model refuses raises nothing, and a healthy probe is not retried", {}, [on(GOOD)], { checked: 1, requests: 1 }],
  ["one over the spend limit is skipped, not unhealthy", { dayUsd: 0 }, [on(BROKEN)], { checked: 0, requests: 0 }],
  ["a model whose price list never loaded is skipped: no request reached a provider", {}, [on("vendor/cold")], { checked: 0, requests: 0 }],
  // The day limit is reached between the probe's envelope and its call: the gateway answers 402 without contacting the vendor.
  ["the gateway's own spend refusal is never the model's, even for a provider that reads a 402 as a refusal", { ownDb: true, fullAfterEnvelope: true, classify: (_p: unknown, _s: unknown, text: string) => ({ kind: "request" as const, message: text }) }, [on(GOOD)], { checked: 0, requests: 0 }],
] as const) {
  test(name, async () => {
    const w = await canaryWorld(world as Parameters<typeof canaryWorld>[0]);
    const report = await runCanary(w.deps, [...targets]);
    expect(report.problems).toEqual([]);
    if ("checked" in want) expect(report.checked).toBe(want.checked);
    expect(w.or.requests).toHaveLength(want.requests);
  });
}

test("the probe's models are code review's alone, each with its engine and the engine's route", async () => {
  expect(await configuredModels({})).toEqual([]);
  const only = await configuredModels({ review: async () => [{ engine: "codex", model: "vendor/c", route: "responses" }, { engine: "codex", model: "vendor/review", route: "responses" }] });
  expect(only.map((t) => `${t.provider}:${t.model}`).sort()).toEqual(["openrouter:vendor/c", "openrouter:vendor/review"]);
  const list = await configuredModels({
    review: async () => [
      { engine: "claude-code", model: "vendor/claude", route: "messages" },
      { engine: "codegenie", model: "vendor/genie", route: "chat/completions" },
      { engine: "codex", model: "vendor/claude", route: "responses" },
    ],
  });
  // Agents' routes are proved by a real run; each review target is probed on its engine's own route only.
  expect(list).toEqual([
    { model: "vendor/claude", provider: "openrouter", engine: "claude-code", route: "messages" },
    { model: "vendor/genie", provider: "openrouter", engine: "codegenie", route: "chat/completions" },
    { model: "vendor/claude", provider: "openrouter", engine: "codex", route: "responses" },
  ]);
});

test("the busy count and the drain are the updater's alone: nothing running reads 0, and a drain pauses the kernel", async () => {
  const key = "k".repeat(40);
  const http = startHttp({ port: 0 });
  stop.push(() => http.stop());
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

// The one refusal rule: a stream's failure event ran nothing only when it carries a 4xx other than a timeout (as a status or a
// typed class) and reports no usage; a failure that reports usage is never a refusal, whatever its code.
test("a stream's failure event is read as a refusal that ran nothing only without usage and with a refusal status", () => {
  const or = createOpenRouter({ secret: { secret: () => "k" } });
  const fail = (error: Record<string, unknown>, usage?: Record<string, unknown>) => JSON.stringify({ type: "response.failed", response: { error, ...(usage ? { usage } : {}) } });
  const rows: [string, string, boolean][] = [
    ["a 429", fail({ code: 429 }), true],
    ["a 402 with zero usage", fail({ code: 402 }, { input_tokens: 0, output_tokens: 0 }), true],
    ["a typed rate limit", JSON.stringify({ type: "error", error: { type: "rate_limit_error" } }), true],
    ["a 429 that reports usage", fail({ code: 429 }, { input_tokens: 5 }), false],
    ["a 429 that reports a cost", fail({ code: 429 }, { cost: 0.01 }), false],
    ["a 429 that reports tokens beside a null cost", fail({ code: 429 }, { input_tokens: 12, cost: null }), false],
    ["a timeout", fail({ code: 408 }), false],
    ["a 502", fail({ code: 502 }), false],
    ["a code that is not a status", fail({ code: "rate_limit_exceeded" }), false],
    ["a typed overload (a 503)", JSON.stringify({ type: "error", error: { type: "overloaded_error" } }), false],
    ["text that is not JSON", "gone", false],
  ];
  for (const [name, data, refused] of rows) expect([name, or.classify(200, data).refused]).toEqual([name, refused]);
  // The ChatGPT plan's failure events follow the same rule for a numeric code.
  const plan = createChatGPT({ store: { secret: () => undefined, saveSecret: () => undefined }, log: () => undefined, now: Date.now });
  const chatgptRows: [string, string, boolean][] = [
    ["a numeric 429", fail({ code: 429 }), true],
    ["a numeric 429 that reports usage", fail({ code: 429 }, { output_tokens: 3 }), false],
    ["a plan's named limit", fail({ code: "usage_limit_reached" }), false],
    ["a 502", fail({ code: 502 }), false],
  ];
  for (const [name, data, refused] of chatgptRows) expect([`chatgpt: ${name}`, plan.classify(200, data).refused]).toEqual([`chatgpt: ${name}`, refused]);
});

// The board contract and the public manifest cannot import the kernel, so each restates the list; these keep it equal to the one.
test("the provider ids the contract and the manifest restate are the kernel's list", async () => {
  const { PROVIDER_IDS } = await import("../../src/models/index.ts");
  for (const file of ["../../src/board/contract.ts", "../../sdk/src/manifest.ts"]) {
    const text = await Bun.file(new URL(file, import.meta.url)).text();
    const lists = [...text.matchAll(/z\.enum\((\[[^\]]*"openrouter"[^\]]*\])\)/g)].map((m) => JSON.parse(m[1] ?? "[]") as string[]);
    expect([file, lists.length > 0]).toEqual([file, true]);
    for (const l of lists) expect([file, l]).toEqual([file, [...PROVIDER_IDS]]);
  }
});
