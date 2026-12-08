import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet, exportJWK, jwtVerify, SignJWT } from "jose";
import { createAppDoor, createGate, framedBy, parsePool, SESSION_COOKIE, target, type Table } from "../src/gate.ts";
import { signer, subOf } from "../src/identity.ts";
import { kernelClient } from "../src/kernel.ts";

// The gate against a fake kernel and a real app on loopback. The pool is 127.0.0.0/16, so the app (127.0.0.1) is inside it;
// visitors come from ::1 (outside the pool, like Caddy), and an app's own calls from 127.0.0.1.

const gateKey = generateKeyPairSync("ed25519");
const sign = signer(gateKey.privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const access = generateKeyPairSync("rsa", { modulusLength: 2048 });
const front = generateKeyPairSync("ec", { namedCurve: "P-256" });
const SECRET = "gate-secret";
const pool = parsePool("127.0.0.0/16");

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };
let app: Server, visitorDoor: Server, appDoor: Server, kernel: ReturnType<typeof Bun.serve>;
let appPort = 0, gatePort = 0, doorPort = 0;
let seen: Seen[] = [];
let kernelSeen: { path: string; gate: string | null; body: unknown; headers: Headers }[] = [];
let table: Table;
let whoAnswer: { status: number; body: unknown } = { status: 200, body: { email: "o@x.test", name: "Owner", role: "admin" } };
let mineAnswer: { status: number; body: unknown } = { status: 200, body: { email: "o@x.test", name: "Owner", apps: [] } };
let accessAnswer: { status: number; body: unknown } = { status: 200, body: {} };
let appCookies: string[] = [];
let clock = 0;

const listen = (s: Server, host: string) => new Promise<number>((r) => s.listen(0, host, () => r((s.address() as AddressInfo).port)));

beforeAll(async () => {
  app = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "public, max-age=60", "cdn-cache-control": "max-age=600", "clear-site-data": '"cookies"', ...(appCookies.length ? { "set-cookie": appCookies } : {}) }).end("from the app");
    });
  });
  app.on("upgrade", (req, sock) => {
    seen.push({ method: "UPGRADE", url: req.url ?? "", headers: req.headers, body: "" });
    sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSet-Cookie: a=1; Domain=example.com\r\nSet-Cookie: better-auth.session_token=x\r\n\r\n");
    sock.on("data", (d) => sock.write(d));
  });
  appPort = await listen(app, "127.0.0.1");
  const jwks = { keys: [{ ...(await exportJWK(access.publicKey)), kid: "a1", alg: "RS256" }, { ...(await exportJWK(front.publicKey)), kid: "f1", alg: "ES256" }] };
  kernel = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/certs") return Response.json(jwks);
      const body = req.method === "POST" ? await req.json() : undefined;
      kernelSeen.push({ path: u.pathname, gate: req.headers.get("x-aidenhq-gate"), body, headers: req.headers });
      if (req.headers.get("x-aidenhq-gate") !== SECRET) return new Response("not found", { status: 404 });
      if (u.pathname === "/v1/gate/routes") return Response.json(table);
      if (u.pathname === "/v1/gate/who") return Response.json(whoAnswer.body, { status: whoAnswer.status });
      if (u.pathname === "/v1/gate/mine") return Response.json(mineAnswer.body, { status: mineAnswer.status });
      if (u.pathname.startsWith("/v1/gate/access/")) return Response.json(accessAnswer.body, { status: accessAnswer.status });
      if (u.pathname === "/v1/gate/handoff") return body.code === "good" ? Response.json({ token: "t".repeat(43) }) : Response.json({ why: "used" }, { status: 403 });
      if (u.pathname === "/v1/gate/sign-out") return Response.json({ ok: true });
      if (u.pathname === "/v1/gate/app-session" && body.token === `ahqb_${"a".repeat(43)}` && body.app === "alpha") return Response.json({ identity: "kernel.signed.identity", origin: "http://alpha.app-session.localhost:8200", until: Date.now() + 60_000, read_only: true });
      if (u.pathname === "/v1/gate/app-session") return body.token === `ahqs_${"a".repeat(43)}` && body.app === "alpha" ? Response.json({ email: "o@x.test", name: "Owner", role: "member", origin: "https://alpha.app-session.invalid", until: Date.now() + 60_000 }) : Response.json({ why: "ended" }, { status: 401 });
      if (u.pathname.startsWith("/v1/gate/app-request/")) return Response.json({ op: u.pathname.split("/").pop(), got: body }, { status: body.text === "refuse me" ? 400 : 200 });
      if (u.pathname.startsWith("/apps/v1/")) return Response.json({ called: u.pathname, auth: req.headers.get("authorization"), cookie: req.headers.get("cookie") });
      return new Response("not found", { status: 404 });
    },
  });
  // Each test reads the table and who-answers afresh: the client's clock moves past its caches between tests.
  const k = kernelClient({ url: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET, now: () => clock });
  visitorDoor = createGate({ kernel: k, signer: () => sign, pool, secret: () => SECRET, log: () => undefined });
  gatePort = await listen(visitorDoor, "::");
  appDoor = createAppDoor({ kernel: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET, pool });
  doorPort = await listen(appDoor, "::");
});

afterAll(async () => {
  for (const s of [app, visitorDoor, appDoor]) s.close();
  await kernel.stop(true);
});

beforeEach(() => {
  clock += 120_000;
  seen = [];
  kernelSeen = [];
  appCookies = [];
  whoAnswer = { status: 200, body: { email: "o@x.test", name: "Owner", role: "admin", app: "alpha" } };
  mineAnswer = { status: 200, body: { email: "o@x.test", name: "Owner", apps: [{ host: "alpha.example.com", app: "alpha", role: "admin" }, { host: "beta.example.com", app: "beta", role: "viewer" }] } };
  table = {
    my_apps: { host: "apps.example.com" },
    login: "password",
    signin: "https://board.example.com",
    access: { issuer: "https://acme.cloudflareaccess.com", certs_url: `http://127.0.0.1:${kernel.port}/certs` },
    hosts: {
      "alpha.example.com": { app: "alpha", origin: "https://alpha.example.com" },
      "beta.example.com": { app: "beta", origin: "https://beta.example.com", aud: "aud-beta" },
      "gone.example.com": { app: "gone", origin: "https://gone.example.com" },
      "far.example.com": { app: "far", origin: "https://far.example.com" },
    },
    apps: { alpha: { address: `127.0.0.1:${appPort}` }, beta: { address: `127.0.0.1:${appPort}` }, gone: { address: null }, far: { address: `192.168.1.5:${appPort}` } },
  };
});

type Res = { status: number; headers: IncomingHttpHeaders; body: string };
function hit(o: { host: string; path?: string; method?: string; headers?: Record<string, string>; body?: string; from?: "visitor" | "app"; port?: number }): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = request({ host: o.from === "app" ? "127.0.0.1" : "::1", port: o.port ?? gatePort, method: o.method ?? "GET", path: o.path ?? "/", headers: { host: o.host, ...o.headers } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on("error", reject);
    r.end(o.body);
  });
}
const session = { cookie: `${SESSION_COOKIE}=${"s".repeat(43)}` };
const verifyIdentity = async (token: string, aud: string) =>
  (await jwtVerify(token, createLocalJWKSet({ keys: [{ ...(await exportJWK(gateKey.publicKey)), kid: sign.kid, alg: "EdDSA" }] }), { issuer: "aidenhq-gate", audience: aud })).payload;

test("the gate answers its liveness probe and Caddy's certificate question on its own", async () => {
  expect(await hit({ host: "anything", path: "/.aidenhq/live" })).toMatchObject({ status: 200, body: "aidenhq-gate\n" });
  expect((await hit({ host: "gate", path: "/.aidenhq/door-ask?domain=alpha.example.com" })).status).toBe(200);
  expect((await hit({ host: "gate", path: "/.aidenhq/door-ask?domain=evil.example.com" })).status).toBe(404);
});

test("the gate refuses a path without a session: a page goes to the Board to sign in, anything else is refused", async () => {
  const page = await hit({ host: "alpha.example.com", path: "/reports?x=1" });
  expect(page.status).toBe(302);
  const to = new URL(String(page.headers.location));
  expect(to.origin + to.pathname).toBe("https://board.example.com/auth/app-handoff");
  expect(to.searchParams.get("to")).toBe("https://alpha.example.com");
  expect(to.searchParams.get("next")).toBe("/reports?x=1");
  expect(String(page.headers["set-cookie"])).toContain(`__Host-aidenhq-gate.state=${to.searchParams.get("state")}`);
  expect((await hit({ host: "alpha.example.com", method: "POST", path: "/api" })).status).toBe(401);
  expect(seen).toEqual([]);
  expect((await hit({ host: "unknown.example.com" })).status).toBe(404);
});

test("a handoff sets the host's own session only in the browser that started it", async () => {
  const state = "0123456789abcdef0123456789abcdef";
  const q = (code: string, s = state) => `/.auth/handoff?code=${code}&state=${s}&next=${encodeURIComponent("/back?y=2")}`;
  expect((await hit({ host: "alpha.example.com", path: q("good"), headers: { cookie: `__Host-aidenhq-gate.state=${"f".repeat(32)}` } })).status).toBe(403);
  expect((await hit({ host: "alpha.example.com", path: q("used"), headers: { cookie: `__Host-aidenhq-gate.state=${state}` } })).status).toBe(403);
  // `next` that a browser would read as another host goes home instead.
  const away = await hit({ host: "alpha.example.com", path: `/.auth/handoff?code=good&state=${state}&next=${encodeURIComponent("/.//evil.example.com")}`, headers: { cookie: `__Host-aidenhq-gate.state=${state}` } });
  expect(away.headers.location).toBe("/");
  const ok = await hit({ host: "alpha.example.com", path: q("good"), headers: { cookie: `__Host-aidenhq-gate.state=${state}` } });
  expect(ok.status).toBe(302);
  expect(ok.headers.location).toBe("/back?y=2");
  expect(String(ok.headers["set-cookie"])).toContain(`${SESSION_COOKIE}=${"t".repeat(43)}; Path=/; Secure; HttpOnly; SameSite=Lax`);
  expect(kernelSeen.findLast((k) => k.path === "/v1/gate/handoff")?.body).toEqual({ code: "good", host: "alpha.example.com", state });
});

test("a signed-in visitor reaches the app with a fresh identity token and nothing of their own credentials", async () => {
  appCookies = ["theme=dark; Domain=example.com; Path=/", "better-auth.session_token=stolen; Path=/"];
  const r = await hit({
    host: "alpha.example.com",
    path: "/page",
    headers: { cookie: `${session.cookie}; theme=light; better-auth.session_token=b; CF_Authorization=c`, "x-aidenhq-identity": "forged", "cf-access-jwt-assertion": "x", "x-aidenhq-gate": SECRET },
  });
  expect(r).toMatchObject({ status: 200, body: "from the app" });
  expect(r.headers["cache-control"]).toBe("private, max-age=60");
  expect(r.headers["cdn-cache-control"]).toBeUndefined();
  expect(r.headers["clear-site-data"]).toBeUndefined();
  expect(r.headers["set-cookie"]).toEqual(["theme=dark; Path=/"]);
  const got = seen[0]?.headers ?? {};
  expect(got.cookie).toBe("theme=light");
  expect(got["cf-access-jwt-assertion"]).toBeUndefined();
  expect(got["x-aidenhq-gate"]).toBeUndefined();
  expect(got.host).toBe("alpha.example.com");
  const claims = await verifyIdentity(String(got["x-aidenhq-identity"]), "alpha");
  expect(claims).toMatchObject({ sub: subOf("o@x.test"), kind: "person", email: "o@x.test", name: "Owner", role: "admin", idp: "password" });
  expect(Number(claims.exp) - Number(claims.iat)).toBe(300);
  expect(kernelSeen.find((k) => k.path === "/v1/gate/who")?.body).toEqual({ host: "alpha.example.com", idp: "password", session: "s".repeat(43) });
});

test("writes and upgrades need the app's own origin; a blocked visitor and a stopped or misplaced app are refused", async () => {
  expect((await hit({ host: "alpha.example.com", method: "POST", path: "/save", headers: { ...session, origin: "https://beta.example.com" } })).status).toBe(403);
  expect((await hit({ host: "alpha.example.com", method: "POST", path: "/save", headers: { ...session, origin: "https://alpha.example.com" }, body: "x" })).status).toBe(200);
  expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([["POST", "/save", "x"]]);
  expect((await hit({ host: "gone.example.com", headers: session })).status).toBe(503);
  expect((await hit({ host: "far.example.com", headers: session })).status).toBe(503);
  whoAnswer = { status: 403, body: { why: "forbidden: this app isn't shared with you" } };
  clock += 120_000; // past the gate's short cache of the kernel's answer
  expect(await hit({ host: "alpha.example.com", headers: session })).toMatchObject({ status: 403, body: "forbidden: this app isn't shared with you\n" });
  // A host the table moved to another app never carries the kernel's answer for the old one.
  whoAnswer = { status: 200, body: { email: "o@x.test", name: "Owner", role: "admin", app: "beta" } };
  clock += 120_000;
  expect((await hit({ host: "alpha.example.com", headers: session })).status).toBe(503);
  // An ended session goes back to sign in, its cookie cleared.
  whoAnswer = { status: 401, body: { why: "sign in again" } };
  clock += 120_000;
  const again = await hit({ host: "alpha.example.com", headers: session });
  expect(again.status).toBe(302);
  expect(String(again.headers["set-cookie"])).toContain(`${SESSION_COOKIE}=; Path=/; Max-Age=0`);
});

test("a visitor's ask reaches the kernel as who the gate verified, never as the request's body says", async () => {
  const ask = (body: unknown, extra: Record<string, string> = {}) =>
    hit({ host: "alpha.example.com", method: "POST", path: "/.aidenhq/ask", headers: { ...session, "content-type": "application/json", origin: "https://alpha.example.com", ...extra }, body: JSON.stringify(body) });
  const who = { host: "alpha.example.com", session: "s".repeat(43) };
  const sent = await ask({ kind: "ask", text: "hi", host: "evil.example.com", email: "root@x.test", session: "stolen", extra: "dropped" });
  expect(sent.status).toBe(200);
  expect(JSON.parse(sent.body)).toEqual({ op: "new", got: { kind: "ask", text: "hi", ...who } });
  expect(JSON.parse((await hit({ host: "alpha.example.com", path: "/.aidenhq/ask/req_0123456789ab", headers: session })).body)).toEqual({ op: "one", got: { id: "req_0123456789ab", ...who } });
  expect(JSON.parse((await hit({ host: "alpha.example.com", path: "/.aidenhq/requests", headers: session })).body)).toEqual({ op: "mine", got: who });
  // The kernel's refusal is the visitor's answer; nothing of it reaches the app.
  expect((await ask({ text: "refuse me" })).status).toBe(400);
  expect(seen).toEqual([]);
  // Same origin for a write; no other gate path, no other shape of the id, no unparseable or oversized body, no visitor without a session.
  expect((await ask({ text: "hi" }, { origin: "https://beta.example.com" })).status).toBe(403);
  expect((await hit({ host: "alpha.example.com", path: "/.aidenhq/other", headers: session })).status).toBe(404);
  expect((await hit({ host: "alpha.example.com", path: "/.aidenhq/ask/req_bad", headers: session })).status).toBe(404);
  expect((await hit({ host: "alpha.example.com", path: "/.aidenhq/ask", headers: session })).status).toBe(404);
  expect((await hit({ host: "alpha.example.com", path: "/.aidenhq/%2eask", headers: session })).status).toBe(404);
  expect((await ask("not an object")).status).toBe(400);
  expect((await ask({ text: "x".repeat(70_000) })).status).toBe(400);
  const before = kernelSeen.length;
  expect((await hit({ host: "alpha.example.com", method: "POST", path: "/.aidenhq/ask", headers: { "content-type": "application/json", origin: "https://alpha.example.com" }, body: "{}" })).status).toBe(401);
  expect(kernelSeen.length).toBe(before);
});

test("a pull request preview's host serves the preview with a token for it alone, and keeps no intake of its own", async () => {
  table.hosts["pr-7.alpha.example.com"] = { app: "alpha-pr-7", origin: "https://pr-7.alpha.example.com", parent: "alpha" };
  table.apps["alpha-pr-7"] = { address: `127.0.0.1:${appPort}` };
  whoAnswer = { status: 200, body: { email: "o@x.test", name: "Owner", role: "member", app: "alpha-pr-7" } };
  const page = await hit({ host: "pr-7.alpha.example.com", headers: session });
  expect(page.status).toBe(200);
  const signed = String(seen[0]?.headers["x-aidenhq-identity"]);
  expect((await verifyIdentity(signed, "alpha-pr-7")).role).toBe("member");
  await expect(verifyIdentity(signed, "alpha")).rejects.toThrow();
  // The intake is the live app's, never a preview's: unreviewed code never files a request.
  const before = kernelSeen.filter((k) => k.path.startsWith("/v1/gate/app-request/")).length;
  expect((await hit({ host: "pr-7.alpha.example.com", method: "POST", path: "/.aidenhq/ask", headers: { ...session, "content-type": "application/json", origin: "https://pr-7.alpha.example.com" }, body: JSON.stringify({ text: "hi" }) })).status).toBe(404);
  expect((await hit({ host: "pr-7.alpha.example.com", path: "/.aidenhq/requests", headers: session })).status).toBe(404);
  expect(kernelSeen.filter((k) => k.path.startsWith("/v1/gate/app-request/")).length).toBe(before);
});

test("an app can't use the visitor door, and no visitor reaches the kernel's app caller route", async () => {
  expect((await hit({ host: "alpha.example.com", headers: session, from: "app" })).status).toBe(403);
  expect(seen).toEqual([]);
  expect((await hit({ host: "alpha.example.com", path: "/apps/v1/c/notes/mcp", method: "POST", headers: session })).status).toBe(404);
  expect((await hit({ host: "alpha.example.com", path: "/x/../apps/v1/records/1", headers: session })).status).toBe(404);
  expect((await hit({ host: "alpha.example.com", path: "/x/%2e%2e/apps/v1/records/1", headers: session })).status).toBe(404);
  expect(kernelSeen.filter((k) => k.path.startsWith("/apps/v1"))).toEqual([]);
});

test("Access: the token for the host's audience names the visitor; anything else is refused", async () => {
  table.login = "access";
  const token = (aud: string, email = "Ann@X.test") => new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "a1" }).setIssuer("https://acme.cloudflareaccess.com").setAudience(aud).setExpirationTime("5m").sign(access.privateKey);
  expect((await hit({ host: "beta.example.com" })).status).toBe(403);
  expect((await hit({ host: "beta.example.com", headers: { "cf-access-jwt-assertion": await token("aud-alpha") } })).status).toBe(403);
  // A host with no audience tag can't be checked in access mode: refused.
  expect((await hit({ host: "alpha.example.com", headers: { "cf-access-jwt-assertion": await token("aud-beta") } })).status).toBe(403);
  whoAnswer = { status: 200, body: { email: "ann@x.test", name: "", role: "member", app: "beta" } };
  const ok = await hit({ host: "beta.example.com", headers: { "cf-access-jwt-assertion": await token("aud-beta") } });
  expect(ok.status).toBe(200);
  expect(kernelSeen.find((k) => k.path === "/v1/gate/who")?.body).toEqual({ host: "beta.example.com", idp: "access", email: "ann@x.test" });
  expect(seen[0]?.headers["cf-access-jwt-assertion"]).toBeUndefined();
});

test("a password host with an audience needs Access first, then the session names the person", async () => {
  whoAnswer = { status: 200, body: { email: "ann@x.test", name: "Ann", role: "member", app: "beta" } };
  const token = await new SignJWT({ email: "ann@x.test" }).setProtectedHeader({ alg: "RS256", kid: "a1" }).setIssuer("https://acme.cloudflareaccess.com").setAudience("aud-beta").setExpirationTime("5m").sign(access.privateKey);
  expect((await hit({ host: "beta.example.com", headers: session })).status).toBe(403);
  expect((await hit({ host: "beta.example.com", headers: { ...session, "cf-access-jwt-assertion": token } })).status).toBe(200);
  expect(kernelSeen.find((k) => k.path === "/v1/gate/who")?.body).toMatchObject({ idp: "password", session: "s".repeat(43) });
});

test("header-jwt: a front door's ES256 token for the host's audience, with the configured sign-in method", async () => {
  table.login = "header-jwt";
  whoAnswer = { status: 200, body: { email: "ann@x.test", name: "", role: "member", app: "beta" } };
  table.identity = { header: "x-front-identity", issuer: "https://front.example.com", jwks_url: `http://127.0.0.1:${kernel.port}/certs`, auth_method: "sso" };
  const token = (method: string) => new SignJWT({ email: "ann@x.test", auth_method: method }).setProtectedHeader({ alg: "ES256", kid: "f1" }).setIssuer("https://front.example.com").setAudience("aud-beta").setExpirationTime("5m").sign(front.privateKey);
  expect((await hit({ host: "beta.example.com", headers: { "x-front-identity": await token("magic-link") } })).status).toBe(401);
  const ok = await hit({ host: "beta.example.com", headers: { "x-front-identity": await token("sso") } });
  expect(ok.status).toBe(200);
  expect(seen[0]?.headers["x-front-identity"]).toBeUndefined();
  // The app sees the person the front door named, by the header-jwt sign-in.
  expect(await verifyIdentity(String(seen[0]?.headers["x-aidenhq-identity"]), "beta")).toMatchObject({ email: "ann@x.test", role: "member", idp: "header-jwt" });
  expect(kernelSeen.find((k) => k.path === "/v1/gate/who")?.body).toMatchObject({ host: "beta.example.com", idp: "header-jwt", email: "ann@x.test" });
});

test("header-jwt: a missing, forged, expired or another host's token is refused as legacy refused it, and an unshared host isn't served", async () => {
  table.login = "header-jwt";
  table.identity = { header: "x-front-identity", issuer: "https://front.example.com", jwks_url: `http://127.0.0.1:${kernel.port}/certs` };
  table.hosts["alpha.example.com"] = { app: "alpha", origin: "https://alpha.example.com", aud: "aud-alpha" };
  const forger = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const token = (o: { aud?: string; key?: typeof front.privateKey; exp?: number | string; iss?: string } = {}) =>
    new SignJWT({ email: "ann@x.test" }).setProtectedHeader({ alg: "ES256", kid: "f1" }).setIssuer(o.iss ?? "https://front.example.com").setAudience(o.aud ?? "aud-beta").setExpirationTime(o.exp ?? "5m").sign(o.key ?? front.privateKey);
  const status = async (host: string, headers: Record<string, string>) => (await hit({ host, headers })).status;
  expect(await status("beta.example.com", {})).toBe(401);
  expect(await status("beta.example.com", { "x-front-identity": await token({ key: forger.privateKey }) })).toBe(401);
  expect(await status("beta.example.com", { "x-front-identity": await token({ exp: Math.floor(Date.now() / 1000) - 600 }) })).toBe(401);
  // Expiry is strict (no leeway), unlike nbf.
  expect(await status("beta.example.com", { "x-front-identity": await token({ exp: Math.floor(Date.now() / 1000) - 5 }) })).toBe(401);
  expect(await status("beta.example.com", { "x-front-identity": await token({ iss: "https://elsewhere.example.com" }) })).toBe(401);
  // App A's token on app B's host.
  expect(await status("alpha.example.com", { "x-front-identity": await token() })).toBe(401);
  // Cloudflare Access's header is not the front door's.
  expect(await status("beta.example.com", { "cf-access-jwt-assertion": await token() })).toBe(401);
  expect(seen).toEqual([]);
  expect(kernelSeen.some((k) => k.path === "/v1/gate/who")).toBe(false);
  // A front door's clock a little ahead: nbf has a minute of leeway.
  whoAnswer = { status: 200, body: { email: "ann@x.test", name: "", role: "member", app: "beta" } };
  const ahead = await new SignJWT({ email: "ann@x.test" }).setProtectedHeader({ alg: "ES256", kid: "f1" }).setIssuer("https://front.example.com").setAudience("aud-beta").setNotBefore(Math.floor(Date.now() / 1000) + 30).setExpirationTime("5m").sign(front.privateKey);
  expect(await status("beta.example.com", { "x-front-identity": ahead })).toBe(200);
  // A host the route table doesn't share: not found, whatever token it carries.
  expect(await status("other.example.com", { "x-front-identity": await token() })).toBe(404);
});

test("an app session reaches one app as one role", async () => {
  const host = "alpha.app-session.internal";
  expect((await hit({ host })).status).toBe(401);
  expect((await hit({ host, headers: { "x-aidenhq-app-session": `ahqs_${"b".repeat(43)}` } })).status).toBe(401);
  expect((await hit({ host: "beta.app-session.internal", headers: { "x-aidenhq-app-session": `ahqs_${"a".repeat(43)}` } })).status).toBe(401);
  const ok = await hit({ host, path: "/x", headers: { "x-aidenhq-app-session": `ahqs_${"a".repeat(43)}` } });
  expect(ok.status).toBe(200);
  expect(seen[0]?.headers.host).toBe("alpha.app-session.invalid");
  expect(seen[0]?.headers["x-aidenhq-app-session"]).toBeUndefined();
  expect(await verifyIdentity(String(seen[0]?.headers["x-aidenhq-identity"]), "alpha")).toMatchObject({ role: "member", idp: "app-session" });
});

test("a box's app session reads one app as the identity the kernel signed, and never writes", async () => {
  const host = "alpha.app-session.internal";
  // Only from the kernel's box relay, which sends the gate secret.
  expect((await hit({ host, path: "/x", headers: { "x-aidenhq-app-session": `ahqb_${"a".repeat(43)}` } })).status).toBe(401);
  expect((await hit({ host, path: "/x", headers: { "x-aidenhq-app-session": `ahqb_${"a".repeat(43)}`, "x-aidenhq-gate": "wrong" } })).status).toBe(401);
  const box = { "x-aidenhq-app-session": `ahqb_${"a".repeat(43)}`, "x-aidenhq-gate": SECRET };
  const ok = await hit({ host, path: "/x", headers: box });
  expect(ok.status).toBe(200);
  expect(seen[0]?.headers.host).toBe("alpha.app-session.localhost:8200");
  expect(seen[0]?.headers["x-forwarded-proto"]).toBe("http");
  expect(seen[0]?.headers["x-aidenhq-identity"]).toBe("kernel.signed.identity");
  expect(seen[0]?.headers["x-aidenhq-app-session"]).toBeUndefined();
  expect(seen[0]?.headers["x-aidenhq-gate"]).toBeUndefined();
  expect((await hit({ host, path: "/x", method: "POST", headers: { ...box, origin: "http://alpha.app-session.localhost:8200" } })).status).toBe(405);
  expect((await hit({ host: "beta.app-session.internal", headers: box })).status).toBe(401);
  expect(seen).toHaveLength(1);
});

test("a WebSocket upgrade passes with a session and the app's origin, its auth cookies dropped", async () => {
  const up = (origin: string) =>
    new Promise<string>((resolve) => {
      const r = request({ host: "::1", port: gatePort, headers: { host: "alpha.example.com", connection: "Upgrade", upgrade: "websocket", origin, ...session } });
      r.on("upgrade", (res, sock) => {
        sock.write("ping");
        sock.on("data", (d) => {
          resolve(`${res.statusCode} ${JSON.stringify(res.headers["set-cookie"])} ${String(d)}`);
          sock.destroy();
        });
      });
      r.on("response", (res) => resolve(String(res.statusCode)));
      r.end();
    });
  expect(await up("https://beta.example.com")).toBe("403");
  expect(await up("https://alpha.example.com")).toBe(`101 ["a=1"] ping`);
  expect(await verifyIdentity(String(seen.find((s) => s.method === "UPGRADE")?.headers["x-aidenhq-identity"]), "alpha")).toMatchObject({ email: "o@x.test" });
});

test("an upgraded socket ends when its session's access does, and an event stream with it", async () => {
  const k = kernelClient({ url: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET, now: () => clock });
  const quick = createGate({ kernel: k, signer: () => sign, pool, secret: () => SECRET, log: () => undefined, recheckMs: 50 });
  const port = await listen(quick, "::");
  try {
    const closed = new Promise<string>((resolve) => {
      const r = request({ host: "::1", port, headers: { host: "alpha.example.com", connection: "Upgrade", upgrade: "websocket", origin: "https://alpha.example.com", ...session } });
      r.on("upgrade", (_res, sock) => {
        sock.on("close", () => resolve("closed"));
        sock.on("error", () => undefined);
        // The role is taken away; the client's caches move past it.
        whoAnswer = { status: 403, body: { why: "forbidden: revoked" } };
        clock += 10_000;
      });
      r.end();
    });
    expect(await Promise.race([closed, new Promise<string>((r) => setTimeout(() => r("still open"), 4000))])).toBe("closed");
  } finally {
    quick.close();
  }
});

test("an upgraded socket ends when its role changes, while the app's access stays", async () => {
  const k = kernelClient({ url: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET, now: () => clock });
  const quick = createGate({ kernel: k, signer: () => sign, pool, secret: () => SECRET, log: () => undefined, recheckMs: 50 });
  const port = await listen(quick, "::");
  try {
    const closed = new Promise<string>((resolve) => {
      const r = request({ host: "::1", port, headers: { host: "alpha.example.com", connection: "Upgrade", upgrade: "websocket", origin: "https://alpha.example.com", ...session } });
      r.on("upgrade", (_res, sock) => {
        sock.on("close", () => resolve("closed"));
        sock.on("error", () => undefined);
        // Demoted from admin to member on the same app: the recheck still passes, so only the role binding ends it.
        whoAnswer = { status: 200, body: { email: "o@x.test", name: "Owner", role: "member", app: "alpha" } };
        clock += 10_000;
      });
      r.end();
    });
    expect(await Promise.race([closed, new Promise<string>((r) => setTimeout(() => r("still open"), 4000))])).toBe("closed");
  } finally {
    quick.close();
  }
});

test("the app door carries only an app's /apps/v1 calls to the kernel, with its token and the gate secret", async () => {
  const r = await hit({ host: "gate:3131", port: doorPort, from: "app", method: "POST", path: "/apps/v1/c/notes/mcp", headers: { authorization: "Bearer ahqa_x", cookie: "a=b", "x-aidenhq-gate": "forged", "content-type": "application/json" }, body: "{}" });
  expect(r.status).toBe(200);
  expect(JSON.parse(r.body)).toEqual({ called: "/apps/v1/c/notes/mcp", auth: "Bearer ahqa_x", cookie: null });
  expect(kernelSeen.at(-1)?.gate).toBe(SECRET);
  expect((await hit({ host: "gate:3131", port: doorPort, from: "app", path: "/v1/gate/routes" })).status).toBe(404);
  expect((await hit({ host: "gate:3131", port: doorPort, from: "app", path: "/apps/v1/%2e%2e/v1/gate/routes" })).status).toBe(404);
  // Only from an app network: anything else on the compose network is refused.
  expect((await hit({ host: "gate:3131", port: doorPort, method: "POST", path: "/apps/v1/c/notes/mcp", headers: { authorization: "Bearer ahqa_x" } })).status).toBe(403);
});

test("My apps: the my-apps host signs in like an app host and lists the apps the kernel names, nothing else", async () => {
  // No session: a page goes to the Board to sign in for this host; a write is refused.
  const page = await hit({ host: "apps.example.com" });
  expect(page.status).toBe(302);
  const to = new URL(String(page.headers.location));
  expect(to.origin + to.pathname).toBe("https://board.example.com/auth/app-handoff");
  expect(to.searchParams.get("to")).toBe("https://apps.example.com");
  expect((await hit({ host: "apps.example.com", method: "POST" })).status).toBe(401);
  // The handoff is the same one an app host has.
  const state = "0123456789abcdef0123456789abcdef";
  const back = await hit({ host: "apps.example.com", path: `/.auth/handoff?code=good&state=${state}`, headers: { cookie: `__Host-aidenhq-gate.state=${state}` } });
  expect(back.status).toBe(302);
  // Signed in: the page lists each app with its role, as the kernel's answer for this session and host, and reaches no app.
  const ok = await hit({ host: "apps.example.com", headers: session });
  expect(ok.status).toBe(200);
  expect(ok.headers["content-type"]).toContain("text/html");
  expect(ok.headers["cache-control"]).toBe("no-store");
  expect(ok.headers["clear-site-data"]).toBe('"storage"');
  expect(ok.body).toContain("Signed in as o@x.test.");
  expect(ok.body).toContain('<a href="https://alpha.example.com/">alpha</a> <span class="muted">admin</span>');
  expect(ok.body).toContain('<a href="https://beta.example.com/">beta</a> <span class="muted">viewer</span>');
  expect(kernelSeen.find((k) => k.path === "/v1/gate/mine")?.body).toEqual({ host: "apps.example.com", session: "s".repeat(43) });
  expect(seen).toEqual([]);
  expect((await hit({ host: "apps.example.com", headers: { ...session, host: "apps.example.com" }, method: "HEAD" })).body).toBe("");
  // Nothing but the page: another path, a write or the gate's own paths are not found.
  for (const [path, method] of [["/other", "GET"], ["/", "POST"], ["/.aidenhq/ask", "POST"], ["/.aidenhq/requests", "GET"]] as const) {
    expect((await hit({ host: "apps.example.com", path, method, headers: { ...session, origin: "https://apps.example.com" } })).status).toBe(404);
  }
  // A kernel that no longer knows the session sends the visitor to sign in again; a blocked or disabled account is refused.
  mineAnswer = { status: 401, body: { why: "sign in again" } };
  expect((await hit({ host: "apps.example.com", headers: session })).status).toBe(302);
  mineAnswer = { status: 403, body: { why: "forbidden: this account is disabled" } };
  expect((await hit({ host: "apps.example.com", headers: session })).status).toBe(403);
  // An empty list says so.
  mineAnswer = { status: 200, body: { email: "o@x.test", name: "", apps: [] } };
  expect((await hit({ host: "apps.example.com", headers: session })).body).toContain("No apps are shared with you yet.");
});

test("My apps: escapes what it prints, answers Caddy's certificate question, and isn't there when unset", async () => {
  mineAnswer = { status: 200, body: { email: "<b>x</b>@x.test", name: "", apps: [{ host: "a.example.com", app: '"><script>', role: "admin" }] } };
  const body = (await hit({ host: "apps.example.com", headers: session })).body;
  expect(body).not.toContain("<script>");
  expect(body).not.toContain("<b>x</b>");
  expect((await hit({ host: "gate", path: "/.aidenhq/door-ask?domain=apps.example.com" })).status).toBe(200);
  delete table.my_apps;
  clock += 10_000; // past the client's cached route table
  expect((await hit({ host: "apps.example.com", headers: session })).status).toBe(404);
  expect((await hit({ host: "gate", path: "/.aidenhq/door-ask?domain=apps.example.com" })).status).toBe(404);
});

test("My apps behind a front door: its token for the my-apps audience names the visitor; any other is refused", async () => {
  table.login = "header-jwt";
  table.my_apps = { host: "apps.example.com", aud: "aud-apps" };
  table.identity = { header: "x-front-identity", issuer: "https://front.example.com", jwks_url: `http://127.0.0.1:${kernel.port}/certs` };
  const token = (aud: string) => new SignJWT({ email: "ann@x.test" }).setProtectedHeader({ alg: "ES256", kid: "f1" }).setIssuer("https://front.example.com").setAudience(aud).setExpirationTime("5m").sign(front.privateKey);
  expect((await hit({ host: "apps.example.com" })).status).toBe(401);
  expect((await hit({ host: "apps.example.com", headers: { "x-front-identity": await token("aud-beta") } })).status).toBe(401);
  const ok = await hit({ host: "apps.example.com", headers: { "x-front-identity": await token("aud-apps") } });
  expect(ok.status).toBe(200);
  expect(kernelSeen.find((k) => k.path === "/v1/gate/mine")?.body).toEqual({ host: "apps.example.com", email: "ann@x.test" });
  // No audience for the host: refused, as for an app host.
  table.my_apps = { host: "apps.example.com" };
  clock += 10_000;
  expect((await hit({ host: "apps.example.com", headers: { "x-front-identity": await token("aud-apps") } })).status).toBe(401);
});

const accessData = {
  app: "alpha", host: "alpha.example.com", default: "viewer",
  roles: [{ name: "blocked", meaning: "No." }, { name: "member", meaning: "Yes." }, { name: "viewer", meaning: "Reads <b>only</b>." }],
  assignments: [{ email: "ann@x.test", role: "member", set_by: "o@x.test" }],
  log: [{ at: "2026-12-07T10:00:00.000Z", subject: "ann@x.test", before: null, after: "member", by: "o@x.test", asked_by: null, request_id: null }],
};
const formPost = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  hit({ host: "apps.example.com", path: "/access", method: "POST", headers: { ...session, "content-type": "application/x-www-form-urlencoded", origin: "https://apps.example.com", ...headers }, body: new URLSearchParams(fields).toString() });

test("My apps: an admin's Access page lists roles, people and changes, escaped, and links from the list", async () => {
  accessAnswer = { status: 200, body: accessData };
  const list = await hit({ host: "apps.example.com", headers: session });
  expect(list.body).toContain('href="/access?app=alpha"');
  expect(list.body).not.toContain('href="/access?app=beta"');
  const page = await hit({ host: "apps.example.com", path: "/access?app=alpha", headers: session });
  expect(page.status).toBe(200);
  expect(page.headers["content-security-policy"]).toContain("form-action 'self'");
  expect(page.body).toContain("<h1>alpha: access</h1>");
  expect(page.body).toContain("ann@x.test");
  expect(page.body).toContain("none → member");
  expect(page.body).not.toContain("<b>only</b>");
  expect(kernelSeen.find((k) => k.path === "/v1/gate/access/page")?.body).toEqual({ host: "apps.example.com", session: "s".repeat(43), app: "alpha" });
  // The kernel's refusal (not an admin of that app, no such app) is the answer.
  accessAnswer = { status: 403, body: { why: "only this app's admins manage its access" } };
  const no = await hit({ host: "apps.example.com", path: "/access?app=alpha", headers: session });
  expect([no.status, no.body]).toEqual([403, "only this app's admins manage its access\n"]);
  accessAnswer = { status: 404, body: { why: "no such app" } };
  expect((await hit({ host: "apps.example.com", path: "/access?app=ghost", headers: session })).status).toBe(404);
  // Signed out, a visitor goes to sign in first.
  expect((await hit({ host: "apps.example.com", path: "/access?app=alpha" })).status).toBe(302);
});

test("My apps: the Access form posts a role, a removal or the default from exactly this origin, as the visitor the gate named", async () => {
  accessAnswer = { status: 200, body: { ok: true } };
  const who = { host: "apps.example.com", session: "s".repeat(43), app: "alpha" };
  const set = await formPost({ action: "role", app: "alpha", email: "bob@x.test", role: "member" });
  expect([set.status, set.headers.location]).toEqual([303, "/access?app=alpha"]);
  expect(kernelSeen.find((k) => k.path === "/v1/gate/access/role")?.body).toEqual({ ...who, target: "bob@x.test", role: "member" });
  await formPost({ action: "remove", app: "alpha", email: "bob@x.test" });
  expect(kernelSeen.findLast((k) => k.path === "/v1/gate/access/role")?.body).toEqual({ ...who, target: "bob@x.test", role: null });
  await formPost({ action: "default", app: "alpha", role: "viewer" });
  expect(kernelSeen.find((k) => k.path === "/v1/gate/access/default")?.body).toEqual({ ...who, role: "viewer" });
  // Another origin, none, a JSON body, an unknown action: nothing reaches the kernel.
  // A page that sends no referrer posts `Origin: null`: accepted only with the browser's own same-origin proof.
  expect((await formPost({ action: "default", app: "alpha", role: "viewer" }, { origin: "null", "sec-fetch-site": "same-origin" })).status).toBe(303);
  const calls = kernelSeen.filter((k) => k.path.startsWith("/v1/gate/access/")).length;
  expect((await formPost({ action: "role", app: "alpha", email: "x@x.test", role: "admin" }, { origin: "https://alpha.example.com" })).status).toBe(403);
  expect((await hit({ host: "apps.example.com", path: "/access", method: "POST", headers: { ...session, "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" }, body: "action=role" })).status).toBe(403);
  expect((await formPost({ action: "default", app: "alpha", role: "viewer" }, { origin: "null", "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await formPost({ action: "default", app: "alpha", role: "viewer" }, { origin: "null" })).status).toBe(403);
  expect((await formPost({ action: "other", app: "alpha" })).status).toBe(400);
  expect((await hit({ host: "apps.example.com", path: "/access", method: "POST", headers: { ...session, "content-type": "application/json", origin: "https://apps.example.com" }, body: "{}" })).status).toBe(400);
  expect((await hit({ host: "apps.example.com", path: "/access", method: "POST", headers: { origin: "https://apps.example.com", "content-type": "application/x-www-form-urlencoded" }, body: "action=role" })).status).toBe(401);
  expect(kernelSeen.filter((k) => k.path.startsWith("/v1/gate/access/")).length).toBe(calls);
  // A change the kernel refuses says why and changes nothing here.
  accessAnswer = { status: 400, body: { why: "alpha has no role boss" } };
  const bad = await formPost({ action: "role", app: "alpha", email: "bob@x.test", role: "boss" });
  expect([bad.status, bad.body]).toEqual([400, "alpha has no role boss\n"]);
});

test("a module door's service is reached by its derived name, never an app's or a canary's", () => {
  const pool = parsePool("10.232.0.0/16");
  const svc = "aidenhq-primer-primer-server-0123456789abcdef:3000";
  expect(target(svc, pool, { service: true })).toEqual({ host: "aidenhq-primer-primer-server-0123456789abcdef", port: 3000 });
  // Only the module door asks for it: an app's address stays a pool IP.
  expect(target(svc, pool)).toBeUndefined();
  expect(target("evil.example.com:80", pool, { service: true })).toBeUndefined();
  expect(target("aidenhq-x:0", pool, { service: true })).toBeUndefined();
  expect(target("10.232.0.8:8080", pool, { service: true })).toEqual({ host: "10.232.0.8", port: 8080 });
});

test("framedBy opens a response's frame-ancestors to the board, and leaves one that says 'none' shut", () => {
  const h: IncomingHttpHeaders = { "content-security-policy": "default-src 'self'; frame-ancestors 'self'", "x-frame-options": "SAMEORIGIN" };
  framedBy(h, ["https://board.example"]);
  expect(h["content-security-policy"]).toBe("default-src 'self'; frame-ancestors 'self' https://board.example");
  expect(h["x-frame-options"]).toBeUndefined();
  const bare: IncomingHttpHeaders = {};
  framedBy(bare, ["https://board.example"]);
  expect(bare["content-security-policy"]).toBe("frame-ancestors 'self' https://board.example");
  const shut: IncomingHttpHeaders = { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" };
  framedBy(shut, ["https://board.example"]);
  expect(shut).toEqual({ "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" });
});
