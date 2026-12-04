// /v1/signin/<module>/*: the board's Connect and setup pairing reach a module's sign-in and pairing services through the kernel,
// with the module's own key, and nothing else of those services.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createBackplane } from "../src/backplane.ts";
import { createSigninApi } from "../src/board-api.ts";
import { serve } from "./helpers.ts";

test("the sign-in route forwards only sign-in and pairing paths, with the module's key", async (t) => {
  const seen: { auth?: string; path?: string; body: string }[] = [];
  const svc = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { seen.push({ auth: req.headers.authorization, path: req.url, body }); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ state: "ok", at: req.url })); });
  });
  await new Promise<void>((r) => svc.listen(0, "127.0.0.1", r));
  t.after(() => svc.close());
  const port = (svc.address() as AddressInfo).port;
  // The resolver maps the compiled service names onto the fake service; nothing else resolves.
  const resolver = { resolve: async (u: string) => { const x = new URL(u); if (!["acme-mcp", "acme-pair"].includes(x.hostname)) throw new Error("no such service"); return { host: "127.0.0.1", port, path: `${x.pathname}${x.search}` }; }, forget: () => {} };
  const keys: Record<string, string> = { acme_auth_token: "svc-key", acme_pair_token: "pair-key", gateway_board_key: "board-key" };
  const signin = { auth: { url: "http://acme-mcp:8080", auth_secret: "acme_auth_token" }, pair: { url: "http://acme-pair:8089/pair", auth_secret: "acme_pair_token" } };
  const api = createSigninApi({ decl: (m) => (m === "acme" ? signin : m === "plain" ? {} : undefined), secret: (n) => keys[n]!, resolver: resolver as never });
  const bp = createBackplane({ whoami: async () => { throw new Error("no"); }, asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), boardKey: () => "board-key", signinApi: api } as never);
  const { s, url } = await serve(bp);
  t.after(() => s.close());
  const call = (path: string, init: RequestInit = {}, key = "board-key") => fetch(`${url}/v1/signin${path}`, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } });

  const r = await call("/acme/auth/status?x=1");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { state: "ok", at: "/auth/status?x=1" });
  assert.deepEqual(seen.at(-1), { auth: "Bearer svc-key", path: "/auth/status?x=1", body: "" });
  assert.equal((await call("/acme/auth/start", { method: "POST", body: JSON.stringify({ redirect_uri: "http://localhost:3121/acme/callback" }) })).status, 200);
  assert.deepEqual(JSON.parse(seen.at(-1)!.body), { redirect_uri: "http://localhost:3121/acme/callback" });
  // Pairing goes to the pairing service with its own key.
  assert.equal((await call("/acme/pair", { method: "POST", body: "{}" })).status, 200);
  assert.equal(seen.at(-1)!.auth, "Bearer pair-key");
  const before = seen.length;
  for (const p of ["/acme/mcp", "/acme/mcp/read", "/acme/auth/../mcp", "/acme/auth/%2e%2e/mcp", "/acme/auth/token", "/acme/healthz", "/plain/auth/status", "/other/auth/status"]) assert.equal((await call(p)).status, 404, p);
  assert.equal(seen.length, before);
  assert.equal((await call("/acme/auth/status", {}, "agent-key")).status, 401);
  assert.equal((await call("/acme/auth/status", { method: "DELETE" })).status, 405);
});

test("a listed connection's underscored name reaches its sign-in: the module route takes _", async (t) => {
  const seen: { path?: string }[] = [];
  const svc = createServer((req, res) => { req.resume(); req.on("end", () => { seen.push({ path: req.url }); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ state: "missing" })); }); });
  await new Promise<void>((r) => svc.listen(0, "127.0.0.1", r));
  t.after(() => svc.close());
  const port = (svc.address() as AddressInfo).port;
  const resolver = { resolve: async () => ({ host: "127.0.0.1", port, path: "/c/my_service/auth/status" }), forget: () => {} };
  const api = createSigninApi({ decl: (m) => (m === "my_service" ? { auth: { url: "http://connector:8080/c/my_service", auth_secret: "connector_auth_token" } } : undefined), secret: () => "svc-key", resolver: resolver as never });
  const bp = createBackplane({ whoami: async () => { throw new Error("no"); }, asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), boardKey: () => "board-key", signinApi: api } as never);
  const { s, url } = await serve(bp);
  t.after(() => s.close());
  const r = await fetch(`${url}/v1/signin/my_service/auth/status`, { headers: { authorization: "Bearer board-key" } });
  assert.equal(r.status, 200);
  assert.deepEqual(seen.at(-1), { path: "/c/my_service/auth/status" });
});
