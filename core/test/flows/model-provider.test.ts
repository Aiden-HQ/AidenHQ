import { afterEach, expect, test } from "bun:test";
import { providerReadiness } from "../../src/board/index.ts";
import { markSignedOut } from "../../src/modhost/index.ts";
import { activeFromSettings, createChatGPT, createModels, createOpenRouter, ModelError, type Models, type TurnRequest } from "../../src/models/index.ts";
import { reportStatus } from "../../src/modhost/index.ts";
import type { Change } from "../../src/settings/index.ts";
import { fakeServer, listed } from "../fake-openrouter.ts";
import { settingsWorld, type SettingsWorld } from "../settings-fixture.ts";
import { until } from "../until.ts";

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = `${b64({ alg: "none" })}.${b64({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct-1", chatgpt_plan_type: "plus" } })}.sig`;
const TOKENS = JSON.stringify({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann", access_token: jwt, refresh_token: "rt-1", id_token: "", expires_at: Date.now() + 3_600_000, account_id: "acct-1", user: "u1", saved_at: new Date().toISOString(), generation: "g1" });

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const set = (key: string, value: unknown, base: number): Change => ({ subject: { kind: "setting", key }, value, base });
const req = (model: string, effort: string): TurnRequest => ({ model, effort, instructions: "be brief", input: [{ role: "user", content: "hi" }], tools: [], affinity: "a1", maxOutput: 4096 });

// The kernel's wiring: the live settings view picks the provider, the connection row says whether it can take a call.
async function setup() {
  const w: SettingsWorld = await settingsWorld();
  const or = fakeServer({ models: { data: [listed("~deepseek/deepseek-flash-latest"), listed("custom/or-pick")] } });
  const codex = fakeServer({ prefix: "/backend-api/codex", tokenFails: { status: 400, body: { error: "invalid_grant" } }, models: { models: [{ slug: "gpt-6-luna", priority: 1 }, { slug: "gpt-6.2-sol", priority: 2 }] } });
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'models', 'official', 'd', 'loaded')", [w.ws]);
    for (const p of ["openrouter", "chatgpt", "claude"]) await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, 'models', '{\"kind\":\"http\"}', 'needs_connect')", [w.ws, p]);
  });
  const vault = new Map([["chatgpt_tokens", TOKENS]]);
  const chatgpt = createChatGPT({ store: { secret: (n) => vault.get(n), saveSecret: (n, v) => void vault.set(n, v) }, log: () => undefined, now: Date.now, apiBase: codex.url, issuer: codex.url });
  const chosen = activeFromSettings((k) => w.core.view.get(w.ws, k));
  const models: Models = createModels({
    providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: or.url }), chatgpt],
    active: chosen,
    ready: (id) => (id === "openrouter" ? Promise.resolve(undefined) : providerReadiness(w.core.store, w.ws, { id: "chatgpt", label: "ChatGPT" })),
    authFailed: (id, startedAt) => w.core.store.tx((tx) => markSignedOut(tx, w.ws, id, startedAt)),
    log: () => undefined,
  });
  cleanups.push(async () => {
    models.close();
    await or.stop();
    await codex.stop();
    await w.close();
  });
  const connect = (status: "connected" | "needs_connect") => w.core.store.tx((tx) => reportStatus(tx, w.ws, "chatgpt", { status, ...(status === "connected" ? { account: "me@x.test" } : {}) }));
  const save = async (key: string, value: unknown) => {
    const base = Number((await w.s.read(w.ws, [{ kind: "setting", key }]))[0]?.rev ?? 0);
    const r = await w.s.ownerSave(w.ws, w.ownerId, [set(key, value, base)], "board");
    if ("kind" in r) throw new Error(r.why);
  };
  const turn = (model: string, effort = "high") => {
    const x = { signal: new AbortController().signal, effectKey: "k", stamp: async () => undefined, release: async () => undefined };
    return models.turn(req(model, effort), x);
  };
  // The view follows a save through its change notice: wait for it before the next call.
  const follow = (key: string, value: unknown) => until(`the view to read ${key}`, async () => w.core.view.get(w.ws, key) === value);
  return { w, or, codex, models, connect, save, turn, follow };
}

test("model calls follow the chosen provider through settings changes, with no restart", async () => {
  const x = await setup();
  await x.connect("connected");
  await x.models.refresh();
  // Nothing chosen: today's default, OpenRouter.
  expect(x.models.resolve("role:default").model).toBe("~deepseek/deepseek-flash-latest");
  await x.turn("~deepseek/deepseek-flash-latest");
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
});

test("a chosen provider that is not connected refuses with the Board's reason, never another provider", async () => {
  const x = await setup();
  await x.connect("connected");
  await x.save("model_provider", "chatgpt");
  await x.follow("model_provider", "chatgpt");
  await x.models.refresh();
  await x.connect("needs_connect");
  const err = await x.turn("gpt-6-luna").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ModelError);
  expect(err).toMatchObject({ kind: "auth", unsent: true, message: "ChatGPT isn't ready: needs reconnecting. The sign-in stopped working." });
  expect(x.codex.requests).toHaveLength(0);
  expect(x.or.requests.filter((r) => r.path !== "/models")).toHaveLength(0);
});

test("a revoked sign-in marks the connection, so the next call refuses with the reconnect reason and sends nothing", async () => {
  const x = await setup();
  await x.connect("connected");
  await x.save("model_provider", "chatgpt");
  await x.follow("model_provider", "chatgpt");
  await x.models.refresh();
  expect(await providerReadiness(x.w.core.store, x.w.ws, { id: "chatgpt", label: "ChatGPT" })).toBeUndefined();

  x.codex.reply({ status: 401, body: JSON.stringify({ error: { code: "auth", message: "token revoked" } }) });
  const first = await x.turn("gpt-6-luna").catch((e: unknown) => e);
  expect(first).toMatchObject({ kind: "auth", unsent: false });
  expect(await providerReadiness(x.w.core.store, x.w.ws, { id: "chatgpt", label: "ChatGPT" })).toBe("ChatGPT isn't ready: needs reconnecting. The sign-in stopped working.");

  const sent = x.codex.requests.length;
  const second = await x.turn("gpt-6-luna").catch((e: unknown) => e);
  expect(second).toMatchObject({ kind: "auth", unsent: true, message: "ChatGPT isn't ready: needs reconnecting. The sign-in stopped working." });
  expect(x.codex.requests).toHaveLength(sent);
});

test("a rejected OpenRouter key marks its connection, and a late refusal of the key it replaced does not", async () => {
  const x = await setup();
  const status = async () => (await x.w.q("select status from core.connections where workspace_id = $1 and name = 'openrouter'", [x.w.ws]))[0]?.status;
  const ok = () => x.w.core.store.tx((tx) => reportStatus(tx, x.w.ws, "openrouter", { status: "connected" }));
  const reject = { status: 401, body: JSON.stringify({ error: { message: "User not found." } }) };
  await ok();
  // The old key's call is in flight (its refusal is slow); the owner saves a working key meanwhile, and the row stays connected throughout.
  // Slow enough that the replacement is saved first, even on a loaded runner.
  x.or.reply({ ...reject, headersMs: 1_500 });
  const old = x.turn("~deepseek/deepseek-flash-latest").catch((e: unknown) => e);
  await until("the old call to reach the vendor", async () => x.or.requests.some((r) => r.path !== "/models"));
  await ok();
  expect(await old).toMatchObject({ kind: "auth" });
  expect(await status()).toBe("connected");
  // A rejection of the current key marks it, so Get started asks for a model again.
  x.or.reply(reject);
  expect(await x.turn("~deepseek/deepseek-flash-latest").catch((e: unknown) => e)).toMatchObject({ kind: "auth" });
  expect(await status()).toBe("needs_connect");
});

test("a late auth failure from a call that began before the owner's latest sign-in leaves the new login connected", async () => {
  const x = await setup();
  await x.connect("connected");
  await x.save("model_provider", "chatgpt");
  await x.follow("model_provider", "chatgpt");
  await x.models.refresh();
  x.codex.reply({ status: 401, headersMs: 300, body: JSON.stringify({ error: { code: "auth", message: "token revoked" } }) });
  const old = x.turn("gpt-6-luna").catch((e: unknown) => e);
  await until("the old call to reach the backend", async () => x.codex.requests.some((r) => r.path === "/responses"));
  await x.connect("needs_connect");
  await x.connect("connected");
  expect(await old).toMatchObject({ kind: "auth" });
  expect(await providerReadiness(x.w.core.store, x.w.ws, { id: "chatgpt", label: "ChatGPT" })).toBeUndefined();
});
