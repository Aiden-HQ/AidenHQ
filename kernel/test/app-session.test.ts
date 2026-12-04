// App sessions end to end (docs/design/app-sessions.md): an MCP bearer mints a session through the kernel's owner route, and the
// kernel's relay carries each request to the real gate, which checks the token on the real sign-in listener and proxies to an
// app that verifies its identity with the starter's own middleware.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAccounts } from "../src/accounts.ts";
import { createAuthApi } from "../src/auth-api.ts";
import { relayToGate } from "../src/app-sessions.ts";
import { createSignin } from "../src/signin.ts";
import { createGate } from "../../modules/apps-platform/gate/gate.ts";
import { createIdentity } from "../../modules/apps-platform/starter/aidenhq-identity.mjs";
import { ensureIdentityKeys } from "../../scripts/identity.ts";
import { serve } from "./helpers.ts";
import { silent } from "./auth-helpers.ts";

const BOARD_KEY = "k".repeat(48), GATE_SECRET = "g".repeat(64), RESOURCE = "https://board.example.com/mcp";
const dir = mkdtempSync(join(tmpdir(), "app-session-"));
const appsFile = join(dir, "apps.json");
const seen: Record<string, unknown>[] = [];
let accounts: Awaited<ReturnType<typeof openAccounts>>, kernel: { s: import("node:http").Server; url: string }, signin: typeof kernel, gate: import("node:http").Server, app: import("node:http").Server;

/** An MCP client's bearer for the owner, as the OAuth server stores it (its hash). */
function bearer(userId: string) {
  const token = `mcp-${randomUUID()}`;
  accounts.db.prepare("INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES ('c1', 'claude', 'Claude Code', '[]')").run();
  accounts.db.prepare("INSERT INTO oauthAccessToken (id, token, clientId, userId, resources, expiresAt, createdAt, scopes) VALUES (?, ?, 'claude', ?, ?, ?, ?, '')")
    .run(randomUUID(), createHash("sha256").update(token).digest("base64url"), userId, JSON.stringify([RESOURCE]), new Date(Date.now() + 3600_000).toISOString(), new Date().toISOString());
  return token;
}
const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
  new Promise<{ status: number; body: string }>((ok, fail) => {
    const r = request(`${kernel.url}${path}`, { method, headers }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => ok({ status: res.statusCode!, body: b })); });
    r.on("error", fail);
    r.end(body);
  });
const mint = (mcp: string, app: string, role?: string) => call("POST", "/v1/owner/app_session", { authorization: `Bearer ${BOARD_KEY}`, "content-type": "application/json" }, JSON.stringify({ token: mcp, resource: RESOURCE, app, ...(role ? { role } : {}) }));
const through = (session: string | null, method: string, path: string, headers: Record<string, string> = {}) =>
  call(method, `/v1/app-session/crm${path}`, { authorization: `Bearer ${BOARD_KEY}`, ...(session ? { "x-aidenhq-app-session": session } : {}), ...headers }, method === "GET" ? undefined : "{}");

before(async () => {
  ensureIdentityKeys(dir);
  writeFileSync(join(dir, "gate-secret"), GATE_SECRET);
  const gateInfo = () => ({ password: true, appHosts: [], previews: false, apps: {} });
  const hosts: string[] = [];
  accounts = await openAccounts({ dataDir: ":memory:", hosts: ["127.0.0.1:1"], adminUrl: "https://admin.example.com", boardUrl: "https://board.example.com", gate: gateInfo, gateSecret: () => GATE_SECRET, edgeSecret: () => "", notify: () => {}, manifest: async () => ({ roles: [{ name: "editor", meaning: "Edits" }] }), appNames: async () => ["crm"], log: silent });
  // The app: the starter's middleware, as every app runs it, answering with who it saw.
  const { protect } = createIdentity({ app: "crm", keysFile: join(dir, "identity", "keys.json") });
  app = createServer(protect((req: any, res: any) => (seen.push({ ...req.headers }), res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.user))), { health: "/health" }));
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  writeFileSync(appsFile, JSON.stringify({ crm: (app.address() as import("node:net").AddressInfo).port }));
  signin = await serve(createSignin({ accounts, hosts, gate: gateInfo, log: silent }));
  hosts.push(`127.0.0.1:${(signin.s.address() as import("node:net").AddressInfo).port}`);
  gate = createGate({ config: () => ({ port: 0, login: "password", auth_url: signin.url, auth_secret_file: join(dir, "gate-secret"), accounts_file: join(dir, "none.json"), identity_key_file: join(dir, "identity", "gate.pem"), hosts: {}, app_sessions: { file: appsFile } }), log: () => {} });
  await new Promise<void>((r) => gate.listen(0, "127.0.0.1", r));
  const auth = createAuthApi({ accounts: () => accounts, whoami: async () => { throw new Error("no modules here"); }, boardKey: () => BOARD_KEY, operatorKey: () => "" });
  const gateUrl = `http://127.0.0.1:${(gate.address() as import("node:net").AddressInfo).port}`;
  // The kernel's two routes as the backplane wires them.
  kernel = await serve((req: any, res: any) => {
    const m = /^\/v1\/app-session\/([a-z][a-z0-9-]{1,30})(\/.*)?$/.exec(String(req.url));
    if (m) return req.headers.authorization === `Bearer ${BOARD_KEY}` ? relayToGate(gateUrl, req, res, m[1]!, m[2] ?? "/") : res.writeHead(401).end();
    auth(req, res, "owner", "app_session").catch((e: any) => res.writeHead(e.status ?? 500).end(String(e.message)));
  });
});
after(() => { for (const s of [kernel.s, signin.s, gate, app]) s.close(); accounts.close(); });

test("an MCP bearer's app session drives the app as the owner, and ends with the bearer", async () => {
  const { account } = await accounts.setup("owner@example.com", "Owner");
  accounts.db.prepare("UPDATE user SET twoFactorEnabled = 1 WHERE id = ?").run(account.id);
  const mcp = bearer(account.id);

  assert.equal((await mint(mcp, "nope")).status, 404);
  assert.equal((await mint(mcp, "crm", "blocked")).status, 400);
  assert.equal((await mint("mcp-unknown-bearer-000", "crm")).status, 401);
  const s = JSON.parse((await mint(mcp, "crm")).body);
  assert.deepEqual([s.origin, s.role], ["https://crm.app-session.invalid", "admin"]);

  // Reads and writes as the owner: the app's own middleware verifies the gate's token; the session's token never reaches it.
  const me = await through(s.token, "GET", "/api/me");
  assert.equal(me.status, 200);
  assert.deepEqual(JSON.parse(me.body), { sub: JSON.parse(me.body).sub, email: "owner@example.com", name: "Owner", role: "admin", kind: "person" });
  assert.equal(seen.at(-1)!.host, "crm.app-session.invalid");
  assert.deepEqual(Object.keys(seen.at(-1)!).filter((k) => k.startsWith("x-aidenhq-")), ["x-aidenhq-identity"]);
  assert.equal((await through(s.token, "POST", "/api/items", { origin: s.origin, "content-type": "application/json" })).status, 200);
  assert.equal((await through(s.token, "POST", "/api/items", { "content-type": "application/json" })).status, 200); // a script: no Origin
  assert.equal((await through(s.token, "POST", "/api/items", { origin: "https://evil.example", "content-type": "application/json" })).status, 403);

  // No token, a made-up one, or another app's name: nothing reaches the app.
  const before = seen.length;
  assert.equal((await through(null, "GET", "/")).status, 401);
  assert.equal((await through(`ahqs_${"A".repeat(43)}`, "GET", "/")).status, 401);
  assert.equal((await call("GET", "/v1/app-session/wiki/", { authorization: `Bearer ${BOARD_KEY}`, "x-aidenhq-app-session": s.token })).status, 401);
  assert.equal(seen.length, before);

  // Another role, as the app sees it; then the bearer is revoked and its sessions end with it.
  const editor = JSON.parse((await mint(mcp, "crm", "editor")).body);
  assert.equal(JSON.parse((await through(editor.token, "GET", "/api/me")).body).role, "editor");
  const later = JSON.parse((await mint(mcp, "crm")).body);
  accounts.db.prepare("UPDATE oauthAccessToken SET revoked = ? WHERE token = ?").run(new Date().toISOString(), createHash("sha256").update(mcp).digest("base64url"));
  assert.equal((await through(later.token, "GET", "/api/me")).status, 401);
});

test("hosted: the gate in front of the instance passes the session header to the board's relay, and nothing else AidenHQ-named", async () => {
  const got: Record<string, unknown>[] = [];
  const board = await serve((req: any, res: any) => (got.push({ path: req.url, ...req.headers }), res.end("ok")));
  const front = createGate({ config: () => ({ port: 0, login: "password", auth_url: signin.url, identity_key_file: join(dir, "identity", "gate.pem"), hosts: {}, instance: { host: "board.example.com", kernel: board.url, board: board.url, kernel_paths: ["/oauth2"] } }), log: () => {} });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  const via = (path: string) => new Promise<void>((ok) => request({ host: "127.0.0.1", port: (front.address() as import("node:net").AddressInfo).port, path, headers: { host: "board.example.com", "x-aidenhq-app-session": "ahqs_x", "x-aidenhq-identity": "forged" } }, (res) => (res.resume(), res.on("end", ok))).end());
  await via("/mcp/apps/crm/api/me");
  await via("/api/board");
  front.close();
  board.s.close();
  assert.deepEqual(got.map((h) => [h.path, h["x-aidenhq-app-session"] ?? null, h["x-aidenhq-identity"] ?? null]), [["/mcp/apps/crm/api/me", "ahqs_x", null], ["/api/board", null, null]]);
});
