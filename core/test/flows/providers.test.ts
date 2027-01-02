import { afterEach, describe, expect, test } from "bun:test";
import { ModelError, ROLES, createChatGPT, createClaude, createModels, createOpenRouter, type Models, type Provider, type TurnRequest } from "../../src/models/index.ts";
import { fakeBox, success } from "../fake-claude-box.ts";
import { fakeServer, listed } from "../fake-openrouter.ts";
import { until } from "../until.ts";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (account: string, sub: string, exp: number) => `${b64({ alg: "none" })}.${b64({ sub, exp, "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_plan_type: "plus" } })}.sig`;
const tokens = (o: { account: string; sub: string; expiresAt: number }) =>
  JSON.stringify({
    client_id: CLIENT_ID,
    access_token: jwt(o.account, o.sub, Math.floor(o.expiresAt / 1000)),
    refresh_token: "rt-1",
    id_token: "",
    expires_at: o.expiresAt,
    account_id: o.account,
    user: o.sub,
    saved_at: new Date().toISOString(),
    generation: "g1",
  });

let stop: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stop) await s();
  stop = [];
});

function vault(init: Record<string, string>) {
  const v = new Map(Object.entries(init));
  return { secret: (n: string) => v.get(n), saveSecret: (n: string, x: string) => void v.set(n, x), v };
}
const ports = () => {
  const log: string[] = [];
  return { log, x: { signal: new AbortController().signal, effectKey: "k", stamp: async (g: string) => void log.push(`stamp:${g}`), release: async () => void log.push("release") } };
};
const req = (model: string, effort: string, o: Partial<TurnRequest> = {}): TurnRequest => ({
  model,
  effort,
  instructions: "be brief",
  input: [{ role: "user", content: "hi" }],
  tools: [],
  affinity: "a1",
  maxOutput: 4096,
  ...o,
});
const kindOf = async (m: Models, r: TurnRequest, x: ReturnType<typeof ports>["x"]) => {
  try {
    await m.turn(r, x);
    return "none";
  } catch (e) {
    return e instanceof ModelError ? e.kind : `other:${String(e)}`;
  }
};

function world(o: { held?: () => boolean; tokenFails?: { status: number; body: unknown }; active?: string; token?: () => unknown; expiresAt?: number; box?: ReturnType<typeof fakeBox> } = {}) {
  const or = fakeServer({ models: { data: [listed("~deepseek/deepseek-flash-latest"), listed("~openai/gpt-luna-latest"), listed("amazon/ergo-1.0"), listed("~z-ai/glm-flash-latest")] } });
  const codex = fakeServer({ prefix: "/backend-api/codex", models: { models: [{ slug: "gpt-6-luna", priority: 1 }, { slug: "gpt-6.2-sol", priority: 2 }] }, ...(o.token ? { token: o.token } : {}), ...(o.tokenFails ? { tokenFails: o.tokenFails } : {}) });
  const store = vault({ chatgpt_tokens: tokens({ account: "acct-1", sub: "user-1", expiresAt: o.expiresAt ?? Date.now() + 3_600_000 }) });
  let active = o.active;
  const box = o.box ?? fakeBox([]);
  const providers: Provider[] = [
    createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: or.url }),
    createChatGPT({ store, log: () => undefined, now: Date.now, apiBase: codex.url, issuer: codex.url, ...(o.held ? { held: o.held } : {}) }),
    createClaude({ spawn: box.spawn, log: () => undefined, now: Date.now }),
  ];
  const models = createModels({ providers, active: () => (active ? { provider: active } : undefined), log: () => undefined });
  stop.push(async () => {
    models.close();
    await or.stop();
    await codex.stop();
  });
  return { or, codex, models, box, store, providers, use: (p: string) => void (active = p) };
}

describe("models: ChatGPT and Claude providers", () => {
  test("active provider routes every role", async () => {
    const w = world({ active: "chatgpt" });
    await w.models.refresh();
    for (const role of ROLES) {
      const pick = w.models.resolve(`role:${role}`);
      const r = await w.models.turn(req(pick.model, role === "advisor" ? "max" : pick.effort), ports().x);
      expect(r.receipt.generationId).toBeUndefined();
      // Billed to the plan: priced at the provider's estimate for what it used.
      expect(r.receipt.costUsd).toBeGreaterThan(0);
    }
    expect(w.or.requests).toHaveLength(0);
    const sent = w.codex.requests.filter((r) => r.path === "/responses");
    expect(sent).toHaveLength(ROLES.length);
    for (const r of sent) {
      expect(r.body["provider"]).toBeUndefined();
      expect(r.body["max_output_tokens"]).toBeUndefined();
      expect(r.body["cache_control"]).toBeUndefined();
      expect(r.body["store"]).toBe(false);
      expect(r.headers.get("chatgpt-account-id")).toBe("acct-1");
    }
    expect(sent[2]?.body["reasoning"]).toEqual({ effort: "xhigh" });
  });

  test("a web search goes to ChatGPT as its own hosted tool, and Claude on a plan refuses it before anything runs", async () => {
    const w = world({ active: "chatgpt" });
    await w.models.refresh();
    await w.models.turn(req("gpt-6-luna", "", { web: true }), ports().x);
    expect(w.codex.requests.find((r) => r.path === "/responses")?.body["tools"]).toEqual([{ type: "web_search" }]);
    w.use("claude");
    const p = ports();
    expect(await kindOf(w.models, req("sonnet", "medium", { web: true }), p.x)).toBe("request");
    expect(p.log).toEqual(["release"]);
    expect(w.box.runs).toHaveLength(0);
  });

  test("ChatGPT refresh never crosses accounts", async () => {
    const w = world({
      active: "chatgpt",
      expiresAt: Date.now() - 1000,
      token: () => ({ access_token: jwt("acct-OTHER", "user-9", Math.floor(Date.now() / 1000) + 3600), refresh_token: "rt-2" }),
    });
    const p = ports();
    expect(await kindOf(w.models, req("gpt-6-luna", ""), p.x)).toBe("transient");
    expect(w.codex.requests.some((r) => r.path === "/oauth/token")).toBe(true);
    // The other account's tokens were never saved: the login is still the original one.
    expect(w.store.v.get("chatgpt_tokens")).toContain('"account_id":"acct-1"');
    expect(w.codex.requests.filter((r) => r.path === "/responses")).toHaveLength(0);
    expect(p.log).toEqual(["release"]);
  });

  test("an update not opened yet, or a 403 that names no error, never spends or ends the ChatGPT login", async () => {
    let held = true;
    const w = world({ active: "chatgpt", expiresAt: Date.now() - 1000, held: () => held, tokenFails: { status: 403, body: "<html>blocked</html>" } });
    const saved = w.store.v.get("chatgpt_tokens");
    const refreshes = () => w.codex.requests.filter((r) => r.path === "/oauth/token").length;
    expect(await kindOf(w.models, req("gpt-6-luna", ""), ports().x)).toBe("transient");
    expect(refreshes()).toBe(0);
    held = false;
    expect(await kindOf(w.models, req("gpt-6-luna", ""), ports().x)).toBe("transient");
    expect(refreshes()).toBeGreaterThan(0);
    expect(w.store.v.get("chatgpt_tokens")).toBe(saved);
  });

  test("Claude provider maps the box stream", async () => {
    const box = fakeBox([
      { lines: success({ result: "the answer" }) },
      { lines: success({ structured: { tool_calls: [{ name: "task_list", arguments: { open: true } }] } }) },
      { lines: [{ type: "result", subtype: "error", is_error: true, result: "You've hit your session limit · resets 5pm" }] },
      { lines: [], stderr: "connection reset by peer", code: 1 },
    ]);
    const w = world({ active: "claude", box });
    const final = await w.models.turn(req("sonnet", "medium"), ports().x);
    expect(final.value).toMatchObject({ kind: "final", text: "the answer" });
    expect(final.receipt.costUsd).toBe(0.01);
    const tools = [{ name: "task_list", description: "list tasks", parameters: { type: "object" } }];
    const calls = await w.models.turn(req("sonnet", "medium", { tools }), ports().x);
    expect(calls.value.kind).toBe("calls");
    if (calls.value.kind === "calls") {
      expect(calls.value.calls[0]?.name).toBe("task_list");
      expect(calls.value.calls[0]?.id).toMatch(/^call_/);
      expect(JSON.parse(calls.value.calls[0]?.arguments ?? "")).toEqual({ open: true });
    }
    const p = ports();
    expect(await kindOf(w.models, req("sonnet", "medium"), p.x)).toBe("quota");
    expect(p.log).toEqual(["release"]);
    // A failure that may have reached Anthropic keeps its hold.
    const q = ports();
    expect(await kindOf(w.models, req("sonnet", "medium"), q.x)).toBe("ambiguous");
    expect(q.log).toEqual([]);
  });

  test("an agent computer's gateway prices on OpenRouter while Claude runs the agents", async () => {
    const w = world({ active: "claude" });
    await w.models.refresh();
    w.models.catalog("openrouter");
    const or = await until("OpenRouter's list", async () => {
      const c = w.models.catalog("openrouter");
      return c === "cold" ? undefined : c;
    });
    expect(or.provider).toBe("openrouter");
    expect(or.models.map((m) => m.id)).toContain("~deepseek/deepseek-flash-latest");
    const own = w.models.catalog();
    expect(own === "cold" ? own : own.provider).toBe("claude");
  });

  test("OpenRouter's list stays fresh while Claude is chosen", async () => {
    const list = { data: [listed("~deepseek/deepseek-flash-latest")] };
    const or = fakeServer({ models: list });
    const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: or.url }), createClaude({ spawn: fakeBox([]).spawn, log: () => undefined, now: Date.now })], active: () => ({ provider: "claude" }), log: () => undefined, refreshMs: 50 });
    stop.push(async () => {
      models.close();
      await or.stop();
    });
    await until("OpenRouter's list", async () => models.catalog("openrouter") !== "cold" || undefined);
    list.data.push(listed("~new/model"));
    await until("the model OpenRouter added", async () => {
      const c = models.catalog("openrouter");
      return (c !== "cold" && c.models.some((m) => m.id === "~new/model")) || undefined;
    });
  });

  test("unset provider is OpenRouter", async () => {
    const w = world();
    await w.models.turn(req("~deepseek/deepseek-flash-latest", "high"), ports().x);
    expect(w.or.requests[0]?.body["provider"]).toEqual({ zdr: true });
    expect(w.codex.requests).toHaveLength(0);
  });

  test("agent picks follow the active provider", async () => {
    const w = world();
    await w.models.refresh();
    const agent = { openrouter: { model: "~deepseek/deepseek-flash-latest", effort: "high" } };
    expect(w.models.resolveAgent(agent, "default").model).toBe("~deepseek/deepseek-flash-latest");
    w.use("chatgpt");
    await w.models.refresh();
    const pick = w.models.resolveAgent(agent, "default");
    expect(pick.model).toBe("gpt-6-luna");
    await w.models.turn(req(pick.model, pick.effort), ports().x);
    expect(w.codex.requests.filter((r) => r.path === "/responses").map((r) => r.body["model"])).toEqual(["gpt-6-luna"]);
    expect(() => w.models.resolveAgent({ chatgpt: { model: "gpt-nope", effort: "" } }, "default")).toThrow(ModelError);
    expect(() => w.models.resolve("~deepseek/deepseek-flash-latest")).toThrow(ModelError);
    // Another login's catalog no longer picks or prices: the advisor falls back until the new catalog loads.
    expect(w.models.resolve("role:advisor").model).toBe("gpt-6.2-sol");
    w.store.v.set("chatgpt_tokens", tokens({ account: "acct-2", sub: "user-2", expiresAt: Date.now() + 3_600_000 }));
    expect(w.models.resolve("role:advisor").model).toBe("gpt-6-luna");
  });
});

