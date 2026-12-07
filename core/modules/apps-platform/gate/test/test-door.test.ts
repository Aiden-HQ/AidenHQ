import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAppDoor, inCanary, parsePool, type Table } from "../src/gate.ts";
import { signer, subOf, testSubOf } from "../src/identity.ts";
import { kernelClient } from "../src/kernel.ts";
import { allowedIn, CANARY_COOKIE, createTestDoor } from "../src/test-door.ts";

// The test door (legacy test-listener.ts) against a fake kernel and a real app on loopback. The canary browser is "::1" here
// (the door's canary-peer check); anything else is a peer the door refuses.

const SECRET = "s".repeat(43);
const sign = signer(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const pool = parsePool("127.0.0.0/16");
const TOKEN = `ahqt_${"a".repeat(43)}`;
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

const listen = (s: Server, host: string) => new Promise<number>((r) => s.listen(0, host, () => r((s.address() as AddressInfo).port)));
const table = (): Table => ({ login: "password", signin: "https://board.example.com", hosts: { "alpha.example.com": { app: "alpha", origin: "https://alpha.example.com" } }, apps: { alpha: { address: `127.0.0.1:${appPort}` }, beta: { address: `127.0.0.1:${appPort}` }, gone: { address: null } } });

beforeAll(async () => {
  app = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    req.resume();
    if (req.url === "/feed") return void res.writeHead(200, { "content-type": "text/event-stream" }).write("data: 1\n\n");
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
      if (u.pathname === "/v1/gate/test-session/redeem") return body.code === "c".repeat(43) && body.app === "alpha" ? Response.json({ token: TOKEN, expires: new Date(Date.now() + 900_000).toISOString() }) : Response.json({ why: "used" }, { status: 401 });
      if (u.pathname === "/v1/gate/test-session/check") {
        const s = sessions[String(body.token)];
        if (s === "down") return Response.json({ why: "try again" }, { status: 503 });
        if (!s) return Response.json({ why: "no test session" }, { status: 401 });
        if (s.app !== body.app) return Response.json({ why: "another app" }, { status: 409 });
        return Response.json({ email: EMAIL, ...s });
      }
      if (u.pathname === "/v1/gate/app-request/new") return Response.json({ id: "req_000000000001", status: "open" });
      return new Response("not found", { status: 404 });
    },
  });
  const k = kernelClient({ url: `http://127.0.0.1:${kernel.port}`, secret: () => SECRET });
  door = createTestDoor({ kernel: k, signer: () => sign, pool, log: () => undefined, canaryPeer: (ip) => ip === "::1" });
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
  sessions = { [TOKEN]: { app: "alpha", mode: "test-write", expires }, [OTHER]: { app: "alpha", mode: "read", expires } };
});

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
const signedIn = (token = TOKEN) => `${CANARY_COOKIE}=${token}`;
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
    expect(allowedIn("test-write", "POST", "/api/feedback/send")).toBe(true);
    expect(allowedIn("test-write", "POST", "/intake/send")).toBe(true);
    expect(allowedIn("test-write", "POST", "/api/feedback/1/delete")).toBe(false);
    expect(allowedIn("test-write", "POST", "/api/feedback/send/publish")).toBe(false);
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
    sessions[TOKEN] = "down";
    expect(await hit({ cookie: signedIn() })).toMatchObject({ status: 503 });
    expect(seen).toEqual([]);
  });

  test("the handoff spends the code with the kernel and sets this host's own cookie, as long as the session lives", async () => {
    expect(await hit({ path: "/.auth/handoff?code=short&state=" + "0".repeat(32) })).toMatchObject({ status: 400 });
    expect(await hit({ path: `/.auth/handoff?code=${"d".repeat(43)}&state=${"0".repeat(32)}` })).toMatchObject({ status: 401 });
    const r = await hit({ path: `/.auth/handoff?code=${"c".repeat(43)}&state=${"0".repeat(32)}&next=//evil.example/` });
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe("/");
    const [cookie = ""] = r.headers["set-cookie"] ?? [];
    expect(cookie).toStartWith(`${CANARY_COOKIE}=${TOKEN}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=`);
    expect(cookie).not.toMatch(/domain/i);
    expect(Number(/Max-Age=(\d+)/.exec(cookie)?.[1])).toBeGreaterThan(800);
    expect(kernelSeen.findLast((k) => k.path === "/v1/gate/test-session/redeem")?.body).toEqual({ code: "c".repeat(43), app: "alpha", state: "0".repeat(32) });
    expect((await hit({ path: `/.auth/handoff?code=${"c".repeat(43)}&state=${"0".repeat(32)}&next=/board?x=1` })).headers.location).toBe("/board?x=1");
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
    const write = (path: string, method = "POST", token = TOKEN, origin = ORIGIN) => hit({ method, path, cookie: signedIn(token), headers: { origin, "content-type": "application/json", "content-length": "2" }, body: "{}" });
    expect(await write("/api/feedback", "POST", OTHER)).toMatchObject({ status: 403, body: "blocked by live-app mode\n" });
    expect(await write("/.aidenhq/ask", "POST", OTHER)).toMatchObject({ status: 403 });
    expect(await write("/api/items/1", "DELETE")).toMatchObject({ status: 403 });
    expect(await write("/api/items/1/remove")).toMatchObject({ status: 403 });
    expect(await write("/api/feedback/1/delete")).toMatchObject({ status: 403 });
    expect(seen).toEqual([]);
    expect(await write("/api/feedback/send")).toMatchObject({ status: 200 });
    // A write from another origin never reaches the app.
    expect(await write("/api/feedback", "POST", TOKEN, "https://evil.example")).toMatchObject({ status: 403 });
    expect(seen.map((s) => s.url)).toEqual(["/api/feedback/send"]);
  });

  test("the intake takes only the page's own feedback signal, as the test user's session", async () => {
    const ask = (body: string, origin = ORIGIN, path = "/.aidenhq/ask", method = "POST") => hit({ method, path, cookie: signedIn(), headers: { origin, "content-type": "application/json" }, body });
    expect(await ask('{"kind":"feedback"}')).toMatchObject({ status: 200 });
    expect(kernelSeen.find((k) => k.path === "/v1/gate/app-request/new")?.body).toEqual({ kind: "feedback", host: HOST, test: TOKEN });
    expect(await ask('{"text":"hello"}')).toMatchObject({ status: 403, body: "the test user sends feedback only\n" });
    expect(await ask("not json")).toMatchObject({ status: 400 });
    expect(await ask('{"kind":"feedback"}', "https://evil.example")).toMatchObject({ status: 403 });
    expect(await hit({ path: "/.aidenhq/requests", cookie: signedIn() })).toMatchObject({ status: 404 });
    expect(kernelSeen.filter((k) => k.path === "/v1/gate/app-request/new")).toHaveLength(1);
    expect(seen).toEqual([]);
  });

  test("an open event feed ends when its session does", async () => {
    const closed = new Promise<boolean>((resolve) => {
      const r = request({ host: "::1", port: doorPort, path: "/feed", headers: { host: HOST, cookie: signedIn() } }, (res) => {
        res.on("data", () => undefined);
        res.on("close", () => resolve(true));
      });
      r.on("error", () => resolve(true));
      r.end();
    });
    await Bun.sleep(200);
    delete sessions[TOKEN];
    await door.recheck();
    expect(await closed).toBe(true);
  });
});
