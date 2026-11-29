// A fake OpenAI (OAuth token endpoint, /v1/models, /v1/responses) stands in for the real one.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter } from "../src/adapter.ts";
import { REDIRECT, createSignin } from "../src/signin.ts";
import { read, write, type TokenSet } from "../src/tokens.ts";

const jwt = (c: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(c)).toString("base64url")}.s`;
const dir = mkdtempSync(join(tmpdir(), "chatgpt-"));
const vault = {
  secret: (n: string) => (existsSync(join(dir, n)) ? readFileSync(join(dir, n), "utf8") : ""),
  saveSecret: (n: string, v: string) => writeFileSync(join(dir, n), v, { mode: 0o600 }),
  env: (n: string, f: string) => (n === "AIDENHQ_SECRETS_DIR" ? dir : f),
  log: () => {}, now: Date.now,
};

let refreshes = 0, current = "old", responses: { body: Record<string, unknown>; auth: string }[] = [], lastNonce = "", scopeGranted = "chatgpt.tokens.use.direct openid";
const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/api/accounts/oauth/token") {
      const f = new URLSearchParams(await req.text());
      if (f.get("grant_type") === "refresh_token") {
        refreshes++;
        await Bun.sleep(30);
        if (f.get("refresh_token") !== "r-old") return Response.json({ error: "refresh_token_reused" }, { status: 400 });
        current = "new";
        return Response.json({ access_token: "new", refresh_token: "r-new", expires_in: 3600 });
      }
      return Response.json({ access_token: "old", refresh_token: "r-old", expires_in: 3600, scope: scopeGranted,
        id_token: jwt({ iss: "https://auth.openai.com", aud: ["oaiapp_1"], exp: Date.now() / 1000 + 600, nonce: lastNonce, sub: "user-1", email: "a@b.c", "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }) });
    }
    if (u.pathname === "/v1/models") return Response.json({ models: [{ slug: "gpt-6-luna", display_name: "GPT-6 Luna", visibility: "list" }, { slug: "gpt-6.1-sol", display_name: "Sol", visibility: "list" }, { slug: "gpt-6.2-sol", visibility: "list" }, { slug: "hidden", visibility: "hide" }]});
    if (u.pathname === "/v1/responses") {
      const auth = req.headers.get("authorization") ?? "";
      const body = (await req.json()) as Record<string, unknown>;
      responses.push({ body, auth });
      if (!Array.isArray(body.input)) return Response.json({ error: { code: "subscription_sharing_unsupported_capability", param: "input" } }, { status: 400 });
      if (auth !== `Bearer ${current}`) return Response.json({ detail: "expired" }, { status: 401 });
      return new Response('data: {"type":"response.completed","response":{}}\n\n', { headers: { "content-type": "text/event-stream" } });
    }
    return new Response("no", { status: 404 });
  },
});
afterAll(() => fake.stop(true));
const o = { tokenUrl: `http://127.0.0.1:${fake.port}/api/accounts/oauth/token`, apiBase: `http://127.0.0.1:${fake.port}/v1` };
const signedIn = (): TokenSet => ({ client_id: "oaiapp_1", ext_agent_host_id: "urn:uuid:x", access_token: "old", refresh_token: "r-old", id_token: "", expires_at: Date.now() + 3600_000, scopes: ["chatgpt.tokens.use.direct"], sub: "user-1", saved_at: "" });
beforeEach(() => { rmSync(join(dir, "chatgpt_tokens"), { force: true }); refreshes = 0; current = "old"; responses = []; });

describe("models-chatgpt", () => {
  test("refresh serialised", async () => {
    write(vault, signedIn());
    current = "new"; // the upstream already rotated: the held token meets a 401
    const a = createAdapter(vault, o);
    const call = () => a.invoke("responses", { model: "gpt-6-luna", input: "hi" }, { signal: AbortSignal.timeout(10_000), headers: {} });
    const [x, y] = await Promise.all([call(), call()]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(refreshes).toBe(1);
    expect(read(vault)?.refresh_token).toBe("r-new");
  });

  test("fresh install to connected (chatgpt)", async () => {
    const s = createSignin(vault, o);
    expect(s.signedIn()).toBe(false);
    const { url, paste } = await s.begin("owner", "http://x");
    const q = new URL(url).searchParams;
    expect(paste).toBe("address");
    expect(q.get("client_id")).toBe("dynamic_agent_client");
    expect(q.get("scope")).toContain("chatgpt.tokens.use.direct");
    expect(q.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    lastNonce = q.get("nonce")!;
    const back = `${REDIRECT}?code=c1&state=${q.get("state")}&client_id=oaiapp_1`;
    expect(await s.finish("someone-else", back)).toMatchObject({ ok: false }); // not the owner who began: and the state is spent
    const q2 = new URL((await s.begin("owner", "")).url).searchParams;
    lastNonce = q2.get("nonce")!;
    const done = await s.finish("owner", `${REDIRECT}?code=c1&state=${q2.get("state")}&client_id=oaiapp_1`);
    expect(done).toEqual({ ok: true, account: "user-1" });
    expect(s.signedIn()).toBe(true);
    expect(await s.finish("owner", `${REDIRECT}?code=c1&state=${q2.get("state")}`)).toMatchObject({ ok: false }); // once
    const a = createAdapter(vault, o);
    expect(await a.probe("gpt-6-luna")).toBe(true);
    const c = await a.catalog();
    expect(c.map((m) => m.id)).toEqual(["gpt-6-luna", "gpt-6.1-sol", "gpt-6.2-sol"]);
    const p = a.suggest(c);
    expect(p.default.model).toBe("gpt-6-luna");
    expect(p.advisor.model).toBe("gpt-6.2-sol");
  });

  test("an account without the direct scope is told it is ineligible", async () => {
    scopeGranted = "openid";
    const s = createSignin({ ...vault, secret: (n) => (n === "chatgpt_tokens" ? "" : vault.secret(n)) }, o);
    const q = new URL((await s.begin("owner", "")).url).searchParams;
    lastNonce = q.get("nonce")!;
    const r = await s.finish("owner", `${REDIRECT}?code=c&state=${q.get("state")}&client_id=oaiapp_1`);
    scopeGranted = "chatgpt.tokens.use.direct openid";
    expect(r).toMatchObject({ ok: false, why: expect.stringContaining("Enterprise") });
  });

  test("strips max_output_tokens and forces store:false", async () => {
    write(vault, signedIn());
    const a = createAdapter(vault, o);
    await a.invoke("responses", { model: "gpt-6-luna", input: [{ role: "system", content: "s" }], max_output_tokens: 5, store: true, stream: false, provider: { zdr: true }, cache_control: { type: "ephemeral" }, usage: {}, temperature: 1 }, { signal: AbortSignal.timeout(10_000), headers: {} });
    const b = responses[0]!.body;
    expect(b).toMatchObject({ store: false, stream: true, model: "gpt-6-luna", input: [{ role: "developer" }] });
    for (const k of ["max_output_tokens", "provider", "cache_control", "usage", "temperature"]) expect(k in b).toBe(false);
    expect((await a.invoke("chat/completions" as never, {}, { signal: AbortSignal.timeout(1000), headers: {} })).status).toBe(400);
  });

  test("sends function tools as an additional_tools item, never flat top-level tools", async () => {
    write(vault, signedIn());
    const a = createAdapter(vault, o);
    const tools = [{ type: "function", name: "read", description: "read a file", parameters: { type: "object", properties: {} } }];
    await a.invoke("responses", { model: "gpt-6-luna", input: [{ role: "user", content: "hi" }], tools }, { signal: AbortSignal.timeout(10_000), headers: {} });
    const b = responses[0]!.body;
    expect("tools" in b).toBe(false);
    expect(b.input).toEqual([{ type: "additional_tools", role: "developer", tools }, { role: "user", content: "hi" }]);
  });

  test("leaves a namespace or hosted tool in top-level tools, moving only the functions", async () => {
    write(vault, signedIn());
    const a = createAdapter(vault, o);
    const fn = { type: "function", name: "read", parameters: { type: "object", properties: {} } };
    const ns = { type: "namespace", name: "github", tools: [fn] };
    const web = { type: "web_search" };
    await a.invoke("responses", { model: "gpt-6-luna", input: [{ role: "user", content: "hi" }], tools: [fn, ns, web] }, { signal: AbortSignal.timeout(10_000), headers: {} });
    const b = responses[0]!.body;
    expect(b.tools).toEqual([ns, web]);
    expect(b.input).toEqual([{ type: "additional_tools", role: "developer", tools: [fn] }, { role: "user", content: "hi" }]);
  });

  test("errors are classified once", () => {
    const a = createAdapter(vault, o);
    const c = (status: number, code: string, param?: string) => a.classify(status, JSON.stringify({ error: { code, message: "m", ...(param ? { param } : {}) } }));
    expect(c(429, "subscription_sharing_usage_limit_exceeded")?.kind).toBe("quota");
    expect(c(403, "subscription_sharing_user_not_eligible")?.kind).toBe("ineligible");
    expect(c(400, "subscription_sharing_unsupported_capability", "tools")).toMatchObject({ kind: "unsupported", param: "tools" });
    expect(c(503, "subscription_sharing_usage_unavailable")?.kind).toBe("unavailable");
    expect(c(401, "subscription_sharing_invalid_user")?.kind).toBe("auth");
    expect(a.classify(500, "oops")).toBeUndefined();
    expect(a.classify(200, JSON.stringify({ type: "error", code: "subscription_sharing_usage_limit_exceeded" }))).toMatchObject({ kind: "quota", status: 429 });
  });
});

describe("models-chatgpt account pinning", () => {
  test("a sign-in swapped while the token refreshed ends the request on 409 before its body is sent", async () => {
    // A signed-in account A, near expiry, that a sign-in to account B replaces mid-refresh: the refresh's answer names B.
    write(vault, { ...signedIn(), access_token: "old", sub: "user-A", expires_at: Date.now() + 1_000 }); // under SKEW_MS: a refresh runs
    const swap = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/api/accounts/oauth/token") {
          await Bun.sleep(5);
          // A sign-in to account B completes while this refresh runs: the vault now holds B's set (what the refresh then returns).
          write(vault, { ...signedIn(), access_token: "b", refresh_token: "r-b", sub: "user-B", expires_at: Date.now() + 3600_000 });
          return Response.json({ access_token: "b", refresh_token: "r-b", expires_in: 3600 });
        }
        return new Response("body sent", { status: 200 }); // a request that reaches the API here is the leak
      },
    });
    const before = responses.length;
    try {
      const a = createAdapter(vault, { tokenUrl: `http://127.0.0.1:${swap.port}/api/accounts/oauth/token`, apiBase: `http://127.0.0.1:${swap.port}/v1` });
      const r = await a.invoke("responses", { model: "gpt-6-luna", input: [{ role: "user", content: "secret prompt" }] }, { signal: AbortSignal.timeout(10_000), headers: {} });
      expect(r.status).toBe(409);
      expect((await r.json()).error.code).toBe("account_changed");
      expect(responses.length).toBe(before); // the real API never saw the prompt
    } finally {
      swap.stop(true);
    }
  });
});
