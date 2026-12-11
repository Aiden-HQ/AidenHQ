import { afterEach, describe, expect, test } from "bun:test";
import { ModelError, ROLES, createModels, createOpenRouter, disposition, type Models, type Picks, type TurnRequest } from "../../src/models/index.ts";
import { answer, fakeServer, fnCall, listed, message } from "../fake-openrouter.ts";

const MODELS = { data: ["~deepseek/deepseek-flash-latest", "~openai/gpt-luna-latest", "amazon/ergo-1.0", "~moonshotai/kimi-pro-latest", "~z-ai/glm-flash-latest", "openrouter/auto", "~anthropic/claude-x"].map((id) => listed(id)) };
let stop: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stop) await s();
  stop = [];
});

function setup(o: { models?: unknown; modelsMs?: number; streamIdleMs?: number; picks?: Partial<Picks> } = {}) {
  const or = fakeServer({ models: o.models ?? MODELS, ...(o.modelsMs ? { modelsMs: o.modelsMs } : {}) });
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

describe("models: the OpenRouter provider", () => {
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

  test("the advisor role is Ergo 1.0 at medium effort, sent as reasoning.effort", async () => {
    const { or, models } = setup();
    const pick = models.resolve("role:advisor");
    expect(pick).toEqual({ model: "amazon/ergo-1.0", effort: "medium" });
    await models.turn(req(pick.model, { effort: pick.effort }), ports().x);
    expect(or.requests.at(-1)?.body["model"]).toBe("amazon/ergo-1.0");
    expect(or.requests.at(-1)?.body["reasoning"]).toEqual({ effort: "medium" });
  });

  test("the catalog carries whether a model refuses a disabled reasoning and the efforts it takes", async () => {
    const gemini = { ...listed("google/gemini-4-neon"), supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: true, supported_efforts: ["low", "medium", "high"] } };
    const { models } = setup({ models: { data: [gemini] } });
    await models.refresh();
    const c = models.catalog("openrouter");
    expect(c === "cold" ? c : c.models[0]).toMatchObject({ id: "google/gemini-4-neon", reasoning: true, reasoningMandatory: true, reasoningEfforts: ["low", "medium", "high"] });
  });

  test("the vision role is Kimi Pro, an open model with ZDR endpoints that reads images", async () => {
    const { or, models } = setup();
    const pick = models.resolve("role:vision");
    expect(pick).toEqual({ model: "~moonshotai/kimi-pro-latest", effort: "high" });
    await models.turn(req(pick.model, { effort: pick.effort }), ports().x);
    expect(or.requests.at(-1)?.body["model"]).toBe("~moonshotai/kimi-pro-latest");
  });

  test("session affinity header is per agent", async () => {
    const { or, models } = setup();
    await models.turn(req("~deepseek/deepseek-flash-latest"), ports().x);
    await models.turn(req("~deepseek/deepseek-flash-latest"), ports().x);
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
    const r = await models.turn(req("~deepseek/deepseek-flash-latest"), p.x);
    expect(p.log).toEqual(["stamp:gen-123", "text:hello"]);
    expect(r.receipt).toMatchObject({ generationId: "gen-123", costUsd: 0.0042, model: "served-model", tokens: { input: 100, cached: 0, output: 10 }, call: { outcome: "ok", httpStatus: 200 } });
    expect(r.value).toMatchObject({ kind: "final", text: "hello" });
  });

  test("malformed output returns, never throws", async () => {
    const { or, models } = setup();
    or.reply({ events: answer('<tool_call>{"name":"x"}', { cost: 0.001 }) });
    const r = await models.turn(req("~deepseek/deepseek-flash-latest"), ports().x);
    expect(r.value).toMatchObject({ kind: "final", text: '<tool_call>{"name":"x"}' });
    expect(r.receipt.costUsd).toBe(0.001);
  });

  test("errors are classified, and a refusal before any generation releases the reservation", async () => {
    const { or, models } = setup();
    const err = (status: number, message: string, headers?: Record<string, string>) => ({ status, body: JSON.stringify({ error: { message, code: status } }), ...(headers ? { headers } : {}) });
    or.reply(
      err(402, "Insufficient credits"),
      err(401, "No auth credentials found"),
      err(503, "upstream overloaded"),
      err(402, "This request requires more credits, or fewer max_tokens"),
      err(503, "after it began", { "x-generation-id": "gen-9" }),
      err(429, "temporarily rate-limited upstream", { "x-generation-id": "gen-10" }),
    );
    const kinds: string[] = [];
    const p = ports();
    for (let i = 0; i < 6; i++) {
      const e = await errorOf(models, req("~deepseek/deepseek-flash-latest"), p.x);
      kinds.push(e instanceof ModelError ? e.kind : "none");
    }
    // A 5xx naming a generation may have run: ambiguous, never asked again. A refusal ran nothing, whatever it named.
    expect(kinds).toEqual(["quota", "auth", "transient", "request", "ambiguous", "transient"]);
    // The 5xx answer with a generation id began: it is stamped for the true-up and never released. A refusal ran nothing,
    // whatever it named.
    expect(p.log).toEqual(["release", "release", "release", "release", "stamp:gen-9", "stamp:gen-10", "release"]);
  });

  test("an in-band refusal before any output is classified and costs nothing; any other in-band failure keeps its hold", async () => {
    const { or, models } = setup();
    // The vendor refusing (a 4xx) after the answer opened, before any output: it ran nothing.
    or.reply({ headers: { "x-generation-id": "gen-7" }, events: [{ type: "response.created" }, { type: "error", code: 402, message: "Insufficient credits" }] });
    const p = ports();
    const e = await errorOf(models, req("~deepseek/deepseek-flash-latest"), p.x);
    expect(e instanceof ModelError ? e.kind : "none").toBe("quota");
    expect(p.log).toEqual(["stamp:gen-7", "release"]);
    // A 5xx, or a refusal after some output, may follow billed work.
    or.reply(
      { headers: { "x-generation-id": "gen-8" }, events: [{ type: "response.created" }, { type: "error", code: 502, message: "upstream went away" }] },
      { headers: { "x-generation-id": "gen-9" }, events: [{ type: "response.created" }, { type: "response.output_text.delta", delta: "hal" }, { type: "error", code: 429, message: "rate-limited" }] },
    );
    for (const gen of ["gen-8", "gen-9"]) {
      const q = ports();
      expect(await errorOf(models, req("~deepseek/deepseek-flash-latest"), q.x)).toBeInstanceOf(ModelError);
      expect(q.log.filter((l) => !l.startsWith("text:"))).toEqual([`stamp:${gen}`]);
    }
  });

  test("a generation id seen only in the stream is stamped before its text, and missing usage is no cost", async () => {
    const { or, models } = setup();
    or.reply({ events: [{ type: "response.created", response: { id: "gen-55" } }, { type: "response.output_text.delta", delta: "hi" }, { type: "response.completed", response: { status: "completed" } }] });
    const p = ports();
    const r = await models.turn(req("~deepseek/deepseek-flash-latest"), p.x);
    expect(p.log).toEqual(["stamp:gen-55", "text:hi"]);
    expect(r.receipt.generationId).toBe("gen-55");
    expect(r.receipt.costUsd).toBeUndefined();
  });

  test("an error answer naming its generation is stamped, never released", async () => {
    const { or, models } = setup();
    or.reply({ status: 500, body: JSON.stringify({ response: { id: "gen-e1" }, error: { message: "upstream failed", code: 500 } }) });
    const p = ports();
    expect(await errorOf(models, req("~deepseek/deepseek-flash-latest"), p.x)).toBeInstanceOf(ModelError);
    expect(p.log).toEqual(["stamp:gen-e1"]);
  });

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
    const e = await errorOf(models, req("~deepseek/deepseek-flash-latest"), x);
    expect(e instanceof ModelError && [e.kind, disposition(e.kind), e.status, e.message]).toEqual(["ambiguous", "resume", 500, "the model's error answer went quiet"]);
    expect(held).toEqual(["note"]);
  });

  test("a price list that never loaded fails the call loudly as transient and never fetches on the call path", async () => {
    const { models } = setup({ modelsMs: 5000 });
    const t = performance.now();
    const e = (() => {
      try {
        return models.estimateUsd(req("~deepseek/deepseek-flash-latest"), 1);
      } catch (err) {
        return err;
      }
    })();
    expect(performance.now() - t).toBeLessThan(100);
    expect(e instanceof ModelError && [e.kind, disposition(e.kind)]).toEqual(["transient", "resume"]);
  });

  test("a silent stream is cut as ambiguous, since it was sent; one that ended with nothing at all ran nothing and is transient", async () => {
    const { or, models } = setup({ streamIdleMs: 300 });
    or.reply({ events: [{ type: "response.created" }, { type: "response.output_text.delta", delta: "par" }, { type: "response.completed" }], hangAfter: 2 }, { events: [{ type: "response.created" }], hangAfter: 1 }, { events: [] });
    for (const kind of ["ambiguous", "ambiguous", "transient"]) {
      const p = ports();
      const t = performance.now();
      const e = await errorOf(models, req("~deepseek/deepseek-flash-latest"), p.x);
      expect(e instanceof ModelError ? e.kind : "none").toBe(kind);
      expect(performance.now() - t).toBeLessThan(2000);
      // Sent: the reservation stays for the true-up. Ended with nothing: it is released.
      expect(p.log.includes("release")).toBe(kind === "transient");
    }
  });

});
