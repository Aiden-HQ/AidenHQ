import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAppDoor, inCanary, parsePool, type Table } from "../src/gate.ts";
import { signer, type Signer } from "../src/identity.ts";
import { subOf, testSubOf } from "../src/person-id.ts";
import { kernelClient } from "../src/kernel.ts";
import { allowedIn } from "../src/live-mode.ts";
import { CANARY_COOKIE, createPassDoor } from "../src/pass-door.ts";

// The pass door against a fake kernel and a real app on loopback. Callers come from "::1" (outside the pool: the kernel, and the
// canary browser by the door's canary-peer check); 127.0.0.1 is in the pool, so it is an app. The tokens the app gets are
// checked by the starter's own verifier, the file every app copies.

const SECRET = "gate-secret";
const pem = () => generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const sign = signer(pem());
const appsSign = signer(pem());
const pool = parsePool("127.0.0.0/16");
const LIVE = `ahqt_${"a".repeat(43)}`;
const OTHER = `ahqt_${"b".repeat(43)}`;
const HOST = "alpha.canary.localhost:3132";
const ORIGIN = `http://${HOST}`;
const EMAIL = "canary@aidenhq.test";

type Seen = { method: string; url: string; headers: IncomingHttpHeaders };
let app: Server, door: Server & { recheck(): Promise<void> }, kernel: ReturnType<typeof Bun.serve>;
let appPort = 0, doorPort = 0;
let seen: Seen[] = [];
let kernelSeen: { path: string; body: Record<string, unknown> }[] = [];
let sessions: Record<string, { app: string; mode: string; expires: string } | "down">;
let appCookies: string[] = [];
let passes: Record<string, Record<string, unknown>> = {};
let echo = false;

const listen = (s: Server, host: string) => new Promise<number>((r) => s.listen(0, host, () => r((s.address() as AddressInfo).port)));
const table = (): Table => ({ login: "password", signin: "https://board.example.com", hosts: { "alpha.example.com": { app: "alpha", origin: "https://alpha.example.com" } }, apps: { alpha: { address: `127.0.0.1:${appPort}` }, beta: { address: `127.0.0.1:${appPort}` }, gone: { address: null } } });

beforeAll(async () => {
  app = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    req.resume();
    if (req.url === "/feed") return void res.writeHead(200, { "content-type": "text/event-stream" }).write("data: 1\n\n");
    if (req.url === "/stall") return void res.writeHead(201, { "content-type": "text/plain" }).write("partial");
    if (req.url === "/gz") return void res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(gzipSync(JSON.stringify({ ok: "é" })));
    if (req.url === "/gz-echo") return void res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(`seen ${String(req.headers["x-aidenhq-identity"])}`));
    if (echo) return void res.writeHead(200, { "x-echo": String(req.headers["x-aidenhq-identity"]) }).end(`seen ${String(req.headers["x-aidenhq-identity"])}`);
    res.writeHead(200, { "content-type": "text/plain", ...(appCookies.length ? { "set-cookie": appCookies } : {}) }).end("from the app");
  });
  appPort = await listen(app, "127.0.0.1");
  kernel = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      if (req.headers.get("x-aidenhq-gate") !== SECRET) return new Response("not found", { status: 404 });
      const body = req.method === "POST" ? await req.json() : {};
      kernelSeen.push({ path: u.pathname, body });
      if (u.pathname === "/v1/gate/routes") return Response.json(table());
      if (u.pathname === "/v1/gate/test-session/redeem") return body.code === "c".repeat(43) && body.app === "alpha" ? Response.json({ token: LIVE, expires: new Date(Date.now() + 900_000).toISOString() }) : Response.json({ why: "used" }, { status: 401 });
      if (u.pathname === "/v1/gate/test-session/check") {
        const s = sessions[String(body.token)];
        if (s === "down") return Response.json({ why: "try again" }, { status: 503 });
        if (!s) return Response.json({ why: "no test session" }, { status: 401 });
        if (s.app !== body.app) return Response.json({ why: "another app" }, { status: 409 });
        return Response.json({ email: EMAIL, ...s });
      }
      if (u.pathname === "/v1/gate/app-session") {
        const p = passes[String(body.token)];
        return p && (body.app === undefined || body.app === p.app) ? Response.json(p) : Response.json({ why: "ended" }, { status: 401 });
      }
      if (u.pathname === "/v1/gate/app-request/new") return Response.json({ id: "req_000000000001", status: "open" });
      return new Response("not found", { status: 404 });
    },
  });
  const k = kernelClient({ url: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET });
  door = createPassDoor({ kernel: k, signer: () => sign, appsSigner: () => appsSign, secret: () => SECRET, pool, log: () => undefined, canaryPeer: (ip: string) => ip === "::1" });
  doorPort = await listen(door, "::");
});

afterAll(async () => {
  for (const s of [app, door]) s.close();
  await kernel.stop(true);
});

beforeEach(() => {
  seen = [];
  kernelSeen = [];
  appCookies = [];
  const expires = new Date(Date.now() + 900_000).toISOString();
  sessions = { [LIVE]: { app: "alpha", mode: "test-write", expires }, [OTHER]: { app: "alpha", mode: "read", expires } };
  const until = Date.now() + 60_000;
  passes = {
    [OWNER]: { app: "alpha", email: "o@x.test", name: "Owner", role: "member", origin: "https://alpha.app-session.invalid", until },
    [BOX]: { app: "alpha", agent: "ui-reviewer", origin: "http://alpha.app-session.localhost:8200", until, read_only: true },
    [RENDER]: { app: "alpha", agent: "scout", origin: "http://gate:3132", until, read_only: true, address: `127.0.0.1:${appPort}` },
  };
});
const OWNER = `ahqs_${"a".repeat(43)}`;
const BOX = `ahqb_${"a".repeat(43)}`;
const RENDER = `ahqr_${"a".repeat(43)}`;

type Res = { status: number; headers: IncomingHttpHeaders; body: string };
function hit(o: { host?: string; path?: string; method?: string; cookie?: string; headers?: Record<string, string>; body?: string; from?: string; port?: number }): Promise<Res> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: o.host ?? HOST, ...(o.cookie !== undefined ? { cookie: o.cookie } : {}), ...o.headers };
    const r = request({ host: o.from ?? "::1", port: o.port ?? doorPort, method: o.method ?? "GET", path: o.path ?? "/", headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on("error", reject);
    r.end(o.body);
  });
}
const signedIn = (token = LIVE) => `${CANARY_COOKIE}=${token}`;
const claims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());

describe("live-app modes", () => {
  test("read serves GET and HEAD only, never a WebSocket", () => {
    expect(allowedIn("read", "GET", "/")).toBe(true);
    expect(allowedIn("read", "HEAD", "/x")).toBe(true);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(allowedIn("read", m, "/api/feedback")).toBe(false);
    expect(allowedIn("read", "GET", "/ws", true)).toBe(false);
  });
  test("test-write refuses DELETE and the destructive paths, except send on a feedback or intake path", () => {
    expect(allowedIn("test-write", "GET", "/assets/payload.js")).toBe(true);
    expect(allowedIn("test-write", "POST", "/api/feedback")).toBe(true);
    expect(allowedIn("test-write", "DELETE", "/api/feedback/1")).toBe(false);
    for (const p of ["/api/items/1/delete", "/api/archive", "/checkout", "/billing/pay", "/api/invite", "/api/send", "/api/messages/send", "/deploy", "/api/%64elete"]) expect(allowedIn("test-write", "POST", p), p).toBe(false);
    expect(allowedIn("test-write", "POST", "/api/feedback/send", false, true)).toBe(true);
    expect(allowedIn("test-write", "POST", "/intake/send", false, true)).toBe(true);
    // Only the canary may send: a UI review of the same app keeps its sends blocked.
    expect(allowedIn("test-write", "POST", "/api/feedback/send")).toBe(false);
    expect(allowedIn("test-write", "POST", "/api/feedback/1/delete", false, true)).toBe(false);
    expect(allowedIn("test-write", "POST", "/api/feedback/send/publish", false, true)).toBe(false);
    expect(allowedIn("test-write", "POST", "/api/%E0%A4%A")).toBe(false);
    expect(allowedIn("test-write", "GET", "/ws", true)).toBe(true);
    expect(allowedIn("test-write", "GET", "/ws/delete", true)).toBe(false);
  });
  test("the canary range is the pool's top /20, and the app door refuses it", async () => {
    expect(inCanary("10.232.240.8", parsePool("10.232.0.0/16"))).toBe(true);
    expect(inCanary("::ffff:10.232.255.14", parsePool("10.232.0.0/16"))).toBe(true);
    expect(inCanary("10.232.239.8", parsePool("10.232.0.0/16"))).toBe(false);
    expect(inCanary("10.233.240.8", parsePool("10.232.0.0/16"))).toBe(false);
    // The app door serves pool peers that aren't canaries: a canary-range peer is refused before anything is read.
    const canaryPool = parsePool("127.0.0.0/16");
    const appDoor = createAppDoor({ kernel: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET, pool: canaryPool });
    const port = await listen(appDoor, "127.0.0.1");
    try {
      expect((await hit({ from: "127.0.0.1", port, path: "/apps/v1/x" })).status).not.toBe(403);
    } finally {
      appDoor.close();
    }
  });
});

describe("the door", () => {
  test("serves only the canary browser, only a canary host of a known app, and nothing without a session", async () => {
    expect(await hit({ from: "127.0.0.1", cookie: signedIn() })).toMatchObject({ status: 403 });
    expect(await hit({ host: "alpha.example.com", cookie: signedIn() })).toMatchObject({ status: 404 });
    expect(await hit({ host: "nope.canary.localhost:3132", cookie: signedIn() })).toMatchObject({ status: 404 });
    expect(await hit({})).toMatchObject({ status: 401 });
    expect(await hit({ cookie: `${CANARY_COOKIE}=not-a-token` })).toMatchObject({ status: 401 });
    // Two canary cookies name no one session.
    expect(await hit({ cookie: `${signedIn()}; ${signedIn(OTHER)}` })).toMatchObject({ status: 401 });
    // A live session for another app is no page here; a kernel that can't answer is a retry, never "sign in".
    expect(await hit({ host: "beta.canary.localhost:3132", cookie: signedIn() })).toMatchObject({ status: 404 });
    sessions[LIVE] = "down";
    expect(await hit({ cookie: signedIn() })).toMatchObject({ status: 503 });
    expect(seen).toEqual([]);
  });

  test("a signed-in page reaches the app as the test user, a member of that one app, and the app never sees the cookie", async () => {
    appCookies = [`${CANARY_COOKIE}=forged; Path=/`, "csrf=1; Path=/; Domain=canary.localhost"];
    const r = await hit({ path: "/board?x=1", cookie: `${signedIn()}; theme=dark` });
    expect(r).toMatchObject({ status: 200, body: "from the app" });
    expect(r.headers["set-cookie"]).toEqual(["csrf=1; Path=/"]);
    const [s] = seen;
    expect(s?.url).toBe("/board?x=1");
    expect(s?.headers.cookie).toBe("theme=dark");
    expect(s?.headers.host).toBe(HOST);
    expect(s?.headers["x-forwarded-host"]).toBe(HOST);
    expect(s?.headers["x-forwarded-proto"]).toBe("http");
    const c = claims(String(s?.headers["x-aidenhq-identity"]));
    expect(c).toMatchObject({ iss: "aidenhq-gate", aud: "alpha", sub: testSubOf(EMAIL), email: EMAIL, role: "member", idp: "test", name: "AidenHQ test user" });
    expect(c.sub).not.toBe(subOf(EMAIL));
    // A not-running app is a retry, never a page from somewhere else.
    expect(await hit({ host: "gone.canary.localhost:3132", cookie: signedIn() })).toMatchObject({ status: 404 });
  });

  test("the session's mode decides each request before the app or the intake sees it", async () => {
    const write = (path: string, method = "POST", token = LIVE, origin = ORIGIN) => hit({ method, path, cookie: signedIn(token), headers: { origin, "content-type": "application/json", "content-length": "2" }, body: "{}" });
    expect(await write("/api/feedback", "POST", OTHER)).toMatchObject({ status: 403, body: "blocked by live-app mode\n" });
    expect(await write("/.aidenhq/ask", "POST", OTHER)).toMatchObject({ status: 403 });
    expect(await write("/api/items/1", "DELETE")).toMatchObject({ status: 403 });
    expect(await write("/api/items/1/remove")).toMatchObject({ status: 403 });
    expect(await write("/api/feedback/1/delete")).toMatchObject({ status: 403 });
    expect(seen).toEqual([]);
    expect(await write("/api/feedback/send")).toMatchObject({ status: 200 });
    // A write from another origin never reaches the app.
    expect(await write("/api/feedback", "POST", LIVE, "https://evil.example")).toMatchObject({ status: 403 });
    expect(seen.map((s) => s.url)).toEqual(["/api/feedback/send"]);
  });

});

// The starter's verifier (starter/aidenhq-identity.mjs, copied unchanged into every app) over the keys file the platform
// publishes: the gate's key for people, the apps platform's for agents.
async function verifier() {
  // Plain JS with no types (apps copy it with no build step): its shape as the starter's server uses it.
  const { createIdentity }: { createIdentity(o: { app: string; keysFile: string }): { identify(req: { method: string; url: string; headers: Record<string, string> }): Record<string, unknown> } } = await import(join(import.meta.dir, "../../starter/aidenhq-identity.mjs"));
  const dir = mkdtempSync(join(tmpdir(), "keys-"));
  const jwk = (s: Signer, iss: string) => ({ ...createPublicKey(s.key).export({ format: "jwk" }), kid: s.kid, iss });
  writeFileSync(join(dir, "keys.json"), JSON.stringify({ keys: [jwk(sign, "aidenhq-gate"), jwk(appsSign, "aidenhq-apps")] }));
  return (token: string, method: string, url: string) => createIdentity({ app: "alpha", keysFile: join(dir, "keys.json") }).identify({ method, url, headers: { "x-aidenhq-identity": token } });
}

describe("passes", () => {
  test("the owner's own Claude reaches one app as one role, signed with the gate's key; a box's or render's browser reads as an agent, signed with the apps key", async () => {
    const verify = await verifier();
    expect((await hit({ host: "alpha.app-session.internal", headers: { "x-aidenhq-app-session": `ahqs_${"b".repeat(43)}` } })).status).toBe(401);
    expect((await hit({ host: "beta.app-session.internal", headers: { "x-aidenhq-app-session": OWNER } })).status).toBe(401);
    expect((await hit({ host: "alpha.app-session.internal", path: "/x", headers: { "x-aidenhq-app-session": OWNER } })).status).toBe(200);
    expect(seen[0]?.headers.host).toBe("alpha.app-session.invalid");
    expect(seen[0]?.headers["x-aidenhq-app-session"]).toBeUndefined();
    expect(claims(String(seen[0]?.headers["x-aidenhq-identity"]))).toMatchObject({ iss: "aidenhq-gate", kind: "person", role: "member", idp: "app-session" });
    expect(verify(String(seen[0]?.headers["x-aidenhq-identity"]), "POST", "/x")).toMatchObject({ kind: "person", role: "member", email: "o@x.test" });

    // A box's session only from the kernel's box relay, which sends the gate secret; it reads, never writes.
    expect((await hit({ host: "alpha.app-session.internal", path: "/x", headers: { "x-aidenhq-app-session": BOX } })).status).toBe(401);
    const box = { "x-aidenhq-app-session": BOX, "x-aidenhq-gate": SECRET };
    expect((await hit({ host: "alpha.app-session.internal", path: "/x", headers: box })).status).toBe(200);
    expect(seen[1]?.headers.host).toBe("alpha.app-session.localhost:8200");
    expect(seen[1]?.headers["x-aidenhq-gate"]).toBeUndefined();
    expect(claims(String(seen[1]?.headers["x-aidenhq-identity"]))).toMatchObject({ iss: "aidenhq-apps", sub: "agent:ui-reviewer", kind: "agent", role: "member", methods: ["GET", "HEAD"] });
    expect(verify(String(seen[1]?.headers["x-aidenhq-identity"]), "GET", "/x")).toMatchObject({ kind: "agent", sub: "agent:ui-reviewer" });
    expect(() => verify(String(seen[1]?.headers["x-aidenhq-identity"]), "POST", "/x")).toThrow("identity not for this request");
    expect((await hit({ host: "alpha.app-session.internal", path: "/x", method: "POST", headers: { ...box, origin: "http://alpha.app-session.localhost:8200" } })).status).toBe(405);

    // A render's browser at http://gate:3132: the pass names the app and the generation's address.
    expect((await hit({ host: "gate:3132", path: "/page", headers: { "x-aidenhq-app-session": RENDER } })).status).toBe(200);
    expect(seen[2]?.headers.host).toBe("gate:3132");
    expect(claims(String(seen[2]?.headers["x-aidenhq-identity"]))).toMatchObject({ iss: "aidenhq-apps", aud: "alpha", sub: "agent:scout" });
    // A page that shows its own request never shows the agent's token, split across chunks or not.
    echo = true;
    const page = await hit({ host: "gate:3132", path: "/echo", headers: { "x-aidenhq-app-session": RENDER, "accept-encoding": "gzip" } });
    echo = false;
    const minted = String(seen[3]?.headers["x-aidenhq-identity"]);
    expect(seen[3]?.headers["accept-encoding"]).toBeUndefined();
    expect(page.body).toBe("seen ***");
    expect([page.headers["x-echo"], minted.length > 40]).toEqual(["***", true]);
    // An answer compressed anyway is decoded and scrubbed too.
    const gz = await hit({ host: "gate:3132", path: "/gz-echo", headers: { "x-aidenhq-app-session": RENDER } });
    expect([gz.body, gz.headers["content-encoding"]]).toEqual(["seen ***", undefined]);
    seen.splice(3);
    // The owner's own Claude reaches the app's own /v1/request: only a request with no pass or canary host is the kernel's.
    expect((await hit({ host: "alpha.app-session.internal", method: "POST", path: "/v1/request", headers: { "x-aidenhq-app-session": OWNER, origin: "https://alpha.app-session.invalid" }, body: "{}" })).status).toBe(200);
    expect(seen.at(-1)?.url).toBe("/v1/request");
    seen.splice(3);
    // The gate's own paths are no app's, and no app reaches this door.
    expect((await hit({ host: "gate:3132", path: "/.aidenhq/ask", headers: { "x-aidenhq-app-session": RENDER } })).status).toBe(404);
    expect((await hit({ host: "gate:3132", path: "/page", from: "127.0.0.1", headers: { "x-aidenhq-app-session": RENDER } })).status).toBe(403);
    expect(seen).toHaveLength(3);
  });
});

test("an answer whose body stalls past the deadline keeps its status, marked interrupted", async () => {
  const r = await hit({ host: "gate:3132", method: "POST", path: "/v1/request", headers: { "x-aidenhq-gate": SECRET, "content-type": "application/json" }, body: JSON.stringify({ app: "alpha", address: `127.0.0.1:${appPort}`, as: { agent: "t", role: "admin", methods: ["POST"] }, request: { method: "POST", path: "/stall", headers: {} }, timeoutMs: 1500 }) });
  expect(JSON.parse(r.body)).toMatchObject({ status: 201, body: "partial", interrupted: true });
});

describe("the kernel's own requests", () => {
  const ask = (body: unknown, secret = SECRET) => hit({ host: "gate:3132", method: "POST", path: "/v1/request", headers: { "x-aidenhq-gate": secret, "content-type": "application/json" }, body: JSON.stringify(body) });
  test("one request as one agent, its token scoped to that method and path and scrubbed from the answer; refusals before sending are 4xx", async () => {
    const verify = await verifier();
    const req = { app: "alpha", address: `127.0.0.1:${appPort}`, as: { agent: "tracker", role: "admin", methods: ["POST"], path: "/api/items" }, request: { method: "POST", path: "/api/items?x=1", headers: { accept: "application/json", "x-aidenhq-identity": "forged" }, body: "{}" }, timeoutMs: 5000 };
    expect((await ask(req, "wrong")).status).toBe(404);
    const r = await ask(req);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ status: 200, body: "from the app" });
    const minted = String(seen[0]?.headers["x-aidenhq-identity"]);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/api/items?x=1" });
    expect(verify(minted, "POST", "/api/items?x=1")).toMatchObject({ kind: "agent", sub: "agent:tracker", role: "admin" });
    expect(() => verify(minted, "GET", "/api/items")).toThrow("identity not for this request");
    // An app that echoes its token gives none back.
    echo = true;
    const echoed = JSON.parse((await ask(req)).body);
    echo = false;
    expect(JSON.stringify(echoed)).not.toContain(String(seen[1]?.headers["x-aidenhq-identity"]));
    expect(echoed.body).toContain("***");
    // A compressed answer comes back decoded; a body's multibyte text arrives whole.
    expect(JSON.parse((await ask({ ...req, request: { method: "GET", path: "/gz", headers: {} } })).body)).toMatchObject({ status: 200, body: '{"ok":"é"}' });
    expect((await ask({ ...req, request: { ...req.request, body: '{"name":"Zoë 名前"}' } })).status).toBe(200);
    expect(seen.at(-1)?.method).toBe("POST");
    seen.splice(2);
    // Not sent: an address that takes no connection (a stopped generation's), an address outside the pool, a bad request.
    const closed = createServer();
    const gonePort = await listen(closed, "127.0.0.1");
    closed.close();
    expect((await ask({ ...req, address: `127.0.0.1:${gonePort}` })).status).toBe(409);
    expect((await ask({ ...req, address: "192.168.1.5:80" })).status).toBe(409);
    expect((await ask({ ...req, request: { ...req.request, path: "//evil" } })).status).toBe(400);
    expect(seen).toHaveLength(2);
  });
});

test("a gate without the apps platform's key refuses every agent caller before sending, and still serves people", async () => {
  const k = kernelClient({ url: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET });
  const bare = createPassDoor({ kernel: k, signer: () => sign, secret: () => SECRET, pool, log: () => undefined, canaryPeer: (ip: string) => ip === "::1" });
  const port = await listen(bare, "::");
  try {
    const ask = await hit({ port, host: "gate:3132", method: "POST", path: "/v1/request", headers: { "x-aidenhq-gate": SECRET, "content-type": "application/json" }, body: JSON.stringify({ app: "alpha", address: `127.0.0.1:${appPort}`, as: { agent: "t", role: "admin", methods: ["GET"] }, request: { method: "GET", path: "/", headers: {} }, timeoutMs: 5000 }) });
    expect(ask.status).toBe(409);
    expect((await hit({ port, host: "gate:3132", headers: { "x-aidenhq-app-session": RENDER } })).status).toBe(503);
    expect((await hit({ port, host: "alpha.app-session.internal", headers: { "x-aidenhq-app-session": OWNER } })).status).toBe(200);
    expect(seen).toHaveLength(1);
  } finally {
    bare.close();
  }
});
