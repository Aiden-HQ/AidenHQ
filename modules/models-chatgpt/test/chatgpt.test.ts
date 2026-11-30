// A fake OpenAI (the device-code endpoints, the OAuth token endpoint, the Codex backend's /models and /responses) stands in for the real one.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, toCodex } from "../src/adapter.ts";
import { createSignin } from "../src/signin.ts";
import { CLIENT_ID, read, tokenSet, write, type TokenSet } from "../src/tokens.ts";

const jwt = (c: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(c)).toString("base64url")}.s`;
const access = (name: string, account = "acct-1") => jwt({ name, exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_plan_type: "plus" } });
const dir = mkdtempSync(join(tmpdir(), "chatgpt-"));
const vault = {
  secret: (n: string) => (existsSync(join(dir, n)) ? readFileSync(join(dir, n), "utf8") : ""),
  saveSecret: (n: string, v: string) => writeFileSync(join(dir, n), v, { mode: 0o600 }),
  env: (n: string, f: string) => (n === "AIDENHQ_SECRETS_DIR" ? dir : f),
  log: () => {}, now: Date.now,
};

let approved = false, deviceOff = false, refuse = false, answers = true, refreshes = 0, current = access("old");
let calls: { path: string; body: Record<string, unknown>; headers: Headers }[] = [];
const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const text = await req.text();
    const body = (() => { try { return JSON.parse(text); } catch { return Object.fromEntries(new URLSearchParams(text)); } })();
    calls.push({ path: u.pathname + u.search, body, headers: req.headers });
    if (u.pathname === "/api/accounts/deviceauth/usercode") return deviceOff ? new Response("no", { status: 404 }) : Response.json({ device_auth_id: "dev-1", user_code: "WDJB-MJHT", interval: "0" });
    if (u.pathname === "/api/accounts/deviceauth/token") return refuse ? new Response("no", { status: 400 }) : approved ? Response.json({ authorization_code: "ac-1", code_verifier: "cv-1", code_challenge: "cc" }) : new Response("pending", { status: 403 });
    if (u.pathname === "/oauth/token") {
      if (body.grant_type === "refresh_token") {
        refreshes++;
        await Bun.sleep(30);
        if (body.refresh_token !== "r-old") return Response.json({ error: { code: "refresh_token_reused" } }, { status: 400 });
        current = access("new");
        return Response.json({ access_token: current, refresh_token: "r-new" });
      }
      expect(body).toMatchObject({ grant_type: "authorization_code", code: "ac-1", code_verifier: "cv-1", client_id: CLIENT_ID, redirect_uri: `http://127.0.0.1:${fake.port}/deviceauth/callback` });
      return Response.json({ access_token: current, refresh_token: "r-old", id_token: jwt({ email: "a@b.c", "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }) });
    }
    if (u.pathname === "/codex/models") {
      if (req.headers.get("chatgpt-account-id") !== "acct-1") return Response.json({ models: [] });
      return Response.json({ models: [{ slug: "gpt-6.2-sol", priority: 2 }, { slug: "gpt-6-luna", display_name: "GPT-6 Luna", priority: 1, context_window: 400000 }, { slug: "gpt-6-sol-pro", priority: 3 }, { slug: "hidden", visibility: "hide" }] });
    }
    if (u.pathname === "/codex/responses") {
      if (req.headers.get("authorization") !== `Bearer ${current}`) return Response.json({ detail: "expired" }, { status: 401 });
      if (!answers) return Response.json({ error: { type: "usage_limit_reached", message: "limit", plan_type: "PLUS", resets_at: 2_000_000_000 } }, { status: 429 });
      return new Response('data: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":1}}}\n\n', { headers: { "content-type": "text/event-stream" } });
    }
    return new Response("no", { status: 404 });
  },
});
afterAll(() => fake.stop(true));
const o = { issuer: `http://127.0.0.1:${fake.port}`, apiBase: `http://127.0.0.1:${fake.port}/codex` };
const signedIn = (over: Partial<TokenSet> = {}): TokenSet => ({ client_id: CLIENT_ID, access_token: access("old"), refresh_token: "r-old", id_token: "", expires_at: Date.now() + 3600_000, account_id: "acct-1", saved_at: "", ...over });
beforeEach(() => { rmSync(join(dir, "chatgpt_tokens"), { force: true }); approved = false; deviceOff = false; refuse = false; answers = true; refreshes = 0; current = access("old"); calls = []; });

describe("models-chatgpt sign-in (device code)", () => {
  test("a code, pending until approved, then exchanged, checked and saved", async () => {
    const s = createSignin(vault, o);
    expect(s.signedIn()).toBe(false);
    const via = await s.begin("owner", "");
    expect(via).toMatchObject({ url: `http://127.0.0.1:${fake.port}/codex/device`, paste: null, device: { code: "WDJB-MJHT" } });
    expect(calls[0]!.body).toEqual({ client_id: CLIENT_ID });
    expect(await s.poll!("owner", "WDJB-MJHT")).toBe("pending");
    expect(read(vault)).toBeUndefined();
    approved = true;
    await Bun.sleep(3_100); // the vendor's floor of 3 s between polls
    expect(await s.poll!("owner", "WDJB-MJHT")).toEqual({ ok: true, account: "acct-1" });
    expect(await s.poll!("owner", "OLD-CODE")).toMatchObject({ ok: false }); // a page showing another code never takes this one
    expect(read(vault)).toMatchObject({ client_id: CLIENT_ID, account_id: "acct-1", refresh_token: "r-old", plan: "plus", email: "a@b.c" });
    expect(s.signedIn()).toBe(true);
  }, 10_000);

  test("a new login that can't answer leaves the saved one in place", async () => {
    write(vault, signedIn({ access_token: "kept", account_id: "acct-0" }));
    const s = createSignin(vault, o);
    await s.begin("owner", "");
    approved = true; answers = false;
    const r = await s.poll!("owner", "WDJB-MJHT");
    expect(r).toMatchObject({ ok: false, why: expect.stringContaining("Codex limit") });
    expect(read(vault)?.access_token).toBe("kept");
  });

  test("device code sign-in turned off: the start names the settings path, and no guessed URL", async () => {
    deviceOff = true;
    const p = createSignin(vault, o).begin("owner", "");
    await expect(p).rejects.toThrow(/Turn on device code sign-in in ChatGPT's settings \(Settings → Security\)/);
    await expect(p).rejects.toThrow(/on a Business workspace, ask an admin to grant Workspace permissions/);
    await expect(p).rejects.not.toThrow(/chatgpt\.com/);
  });

  test("a refused poll: the same settings path, and a link to a real OpenAI page", async () => {
    const s = createSignin(vault, o);
    await s.begin("owner", "");
    refuse = true;
    await Bun.sleep(3_100); // the vendor's floor of 3 s between polls
    const r = await s.poll!("owner", "WDJB-MJHT");
    expect(r).toMatchObject({ ok: false, why: expect.stringContaining("Turn on device code sign-in in ChatGPT's settings (Settings → Security)"), link: { label: "Turn on device code sign-in", href: "https://developers.openai.com/codex/auth" } });
    expect(JSON.stringify(r)).not.toContain("chatgpt.com/#");
  }, 10_000);
});

describe("models-chatgpt adapter (Codex backend)", () => {
  test("the request: account and identity headers, instructions hoisted, rejected fields gone, tools flat", async () => {
    write(vault, signedIn());
    const a = createAdapter(vault, o);
    const tools = [{ type: "function", name: "read", description: "read a file", parameters: { type: "object", properties: {} } }];
    const res = await a.invoke("responses", { model: "gpt-6-luna", input: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }, { role: "system", content: "later" }], tools, tool_choice: "auto", max_output_tokens: 5, temperature: 1, store: true, stream: false, provider: { zdr: true }, reasoning: { effort: "minimal" }, include: ["reasoning.encrypted_content"] }, { signal: AbortSignal.timeout(10_000), headers: {} });
    expect(res.status).toBe(200);
    const c = calls.at(-1)!;
    expect(c.path).toBe("/codex/responses");
    expect(c.headers.get("chatgpt-account-id")).toBe("acct-1");
    expect(c.headers.get("originator")).toBe("aidenhq");
    expect(c.headers.get("openai-beta")).toBe("responses=experimental");
    expect(c.body).toEqual({ model: "gpt-6-luna", instructions: "be brief", input: [{ role: "user", content: "hi" }, { role: "developer", content: "later" }], tools, tool_choice: "auto", store: false, stream: true, reasoning: { effort: "low" }, include: ["reasoning.encrypted_content"] });
    expect(toCodex({ model: "m", input: "hi" })).toMatchObject({ instructions: "You are a helpful assistant.", input: [{ role: "user", content: "hi" }] });
    expect(toCodex({ model: "m", input: [], previous_response_id: "r" })).toHaveProperty("refused");
    expect((await a.invoke("chat/completions" as never, {}, { signal: AbortSignal.timeout(1000), headers: {} })).status).toBe(400);
  });

  test("a login's generation survives a refresh and changes on a new sign-in", async () => {
    write(vault, signedIn({ generation: "login-a" }));
    const a = createAdapter(vault, o);
    current = access("new"); // the upstream rotated: the held token meets a 401, the adapter refreshes
    expect(a.credential?.()).toBe("login-a");
    expect((await a.invoke("responses", { model: "gpt-6-luna", input: "hi" }, { signal: AbortSignal.timeout(10_000), headers: {} })).status).toBe(200);
    expect(read(vault)?.refresh_token).toBe("r-new");
    expect(a.credential?.()).toBe("login-a"); // a refresh is the same login
    // A fresh sign-in (a token set built with no prior) is a new generation, before anything is saved.
    const fresh = tokenSet({ access_token: access("brand-new"), refresh_token: "r-brand" }, Date.now());
    expect(fresh?.generation).toBeTruthy();
    expect(fresh?.generation).not.toBe("login-a");
  });

  test("a legacy set with no generation stays without one across a refresh (a refresh is not a new login)", async () => {
    write(vault, signedIn()); // saved before generations existed: no generation
    const a = createAdapter(vault, o);
    expect(a.credential?.()).toBeUndefined();
    current = access("new"); // the held token meets a 401; the adapter refreshes the same login
    expect((await a.invoke("responses", { model: "gpt-6-luna", input: "hi" }, { signal: AbortSignal.timeout(10_000), headers: {} })).status).toBe(200);
    expect(read(vault)?.refresh_token).toBe("r-new");
    expect(read(vault)?.generation).toBeUndefined();
    expect(a.credential?.()).toBeUndefined();
    // A later refresh of a set that has one keeps it too.
    write(vault, signedIn({ generation: "login-a" }));
    current = access("old-2");
    expect((await a.invoke("responses", { model: "gpt-6-luna", input: "hi" }, { signal: AbortSignal.timeout(10_000), headers: {} })).status).toBe(200);
    expect(read(vault)?.generation).toBe("login-a");
  });

  test("refresh serialised: two calls on a rotated token refresh once", async () => {
    write(vault, signedIn());
    current = access("new"); // the upstream already rotated: the held token meets a 401
    const a = createAdapter(vault, o);
    const call = () => a.invoke("responses", { model: "gpt-6-luna", input: "hi" }, { signal: AbortSignal.timeout(10_000), headers: {} });
    const [x, y] = await Promise.all([call(), call()]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(refreshes).toBe(1);
    expect(read(vault)?.refresh_token).toBe("r-new");
  });

  test("the catalog: the account's, by priority, without hidden or -pro; suggestions", async () => {
    write(vault, signedIn());
    const a = createAdapter(vault, o);
    const c = await a.catalog();
    expect(c.map((m) => m.id)).toEqual(["gpt-6-luna", "gpt-6.2-sol"]);
    expect(c[0]).toMatchObject({ name: "GPT-6 Luna", context: 400000, tools: true });
    expect(calls.some((x) => x.path === "/codex/models?client_version=99.0.0")).toBe(true);
    expect(a.suggest(c)).toMatchObject({ default: { model: "gpt-6-luna" }, checker: { model: "gpt-6-luna" }, advisor: { model: "gpt-6.2-sol", effort: "high" } });
  });

  test("errors: the plan's limit with its reset, an old sign-in as auth, never a silent 503", async () => {
    const a = createAdapter(vault, o);
    const q = a.classify(429, JSON.stringify({ error: { type: "usage_limit_reached", plan_type: "PLUS", resets_at: 2_000_000_000 } }));
    expect(q).toMatchObject({ kind: "quota", resetAt: new Date(2_000_000_000_000).toISOString() });
    expect(a.classify(403, JSON.stringify({ error: { code: "usage_not_included" } }))?.kind).toBe("ineligible");
    expect(a.classify(200, JSON.stringify({ type: "error", code: "usage_limit_reached" }))?.kind).toBe("quota");
    // A login from the old "Sign in with ChatGPT" client: the call runs and answers auth (the gateway pauses and asks to sign in again).
    write(vault, signedIn({ client_id: "oaiapp_old" }));
    expect(a.unready()).toBeUndefined();
    const r = await a.invoke("responses", { model: "m", input: "hi" }, { signal: AbortSignal.timeout(1000), headers: {} });
    expect(r.status).toBe(401);
    expect(a.classify(r.status, await r.text())?.kind).toBe("auth");
  });
});
