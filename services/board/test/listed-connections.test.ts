// Connections added from the form: the board's routes forward to the kernel's /v1/connections/* with the board's key (a save
// also with the owner's task and sign-in), and a listed OAuth connection signs in through /v1/signin/<name> on its own namespaced path.
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { createKernelAuth } from "../src/kernel-auth.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { fakeRecords } from "./fake-records.js";
import { BOARD_KEY, fakeKernel } from "./kernel.js";

const connection = (name: string, extra: Record<string, unknown> = {}) => ({ name, label: name, kind: "mcp", url: `https://mcp.${name}.example/mcp`, auth: { mode: "oauth" }, origin: "form", revision: 3, tools: [], grants: {}, ...extra });

describe("Add connection: the board's routes and live sign-ins", () => {
  const seen: { path: string; auth?: string; body: any }[] = [];
  let connections = [connection("notion"), connection("my_service"), connection("glean", { origin: "module", module: "glean" })];
  const stub: Server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const body = text ? JSON.parse(text) : undefined;
    seen.push({ path: String(req.url), auth: req.headers.authorization, body });
    const send = (status: number, j: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(j));
    switch (req.url) {
      case "/v1/connections/list": return send(200, { ready: true, agents: [{ id: "a1", name: "Aiden", default: "read" }], connections });
      case "/v1/connections/test": return send(200, { ok: true, tools: [{ name: "search", proposed: "read" }] });
      case "/v1/connections/save": return send(200, { record: "k-1", revision: 4 });
      case "/v1/connections/refresh": return send(200, { ok: true, tools: [], new_tools: 0 });
      case "/v1/signin/notion/auth/status": return send(200, { state: "missing", configured: true, since: "2026-12-03T00:00:00.000Z" });
      case "/v1/signin/notion/auth/start": return send(200, { url: "https://notion.example/oauth?state=s1" });
      default: return send(404, { error: { message: "no route" } });
    }
  });
  const created: Record<string, any>[] = [];
  // A stalled agent list (the role lookup): the connections route must not wait for it.
  const stall = { agents: false };
  const pc = {
    me: async () => "owner-user",
    agents: async () => (stall.agents ? await new Promise<never>(() => {}) : []),
    labels: async () => [{ id: "l1", name: "settings-change", color: "#000" }],
    company: async () => ({ issuePrefix: "WOR" }),
    createIssue: async (b: Record<string, any>) => (created.push(b), { id: "i1", identifier: "WOR-9", ...b }),
    updateIssue: async () => ({}),
    addComment: async () => ({}),
  } as unknown as Paperclip;
  let kernel: Awaited<ReturnType<typeof fakeKernel>>;
  let app: ReturnType<typeof createApp>;
  let port = 0;
  beforeAll(async () => {
    kernel = await fakeKernel();
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    const accounts = createKernelAuth({ kernel: { url: kernel.url, token: BOARD_KEY }, adminUrl: "http://localhost:3120" });
    app = createApp({ paperclip: pc, store: new Store(":memory:"), records: fakeRecords(), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", accounts, kernel: { url: stubUrl, token: BOARD_KEY }, allowedHosts: ["localhost:3121"], mode: "lan" });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => {
    app.close();
    stub.close();
    kernel.close();
  });
  const token = () => kernel.session({ id: "u-owner", email: "o@example.com", name: "Owner", role: "admin", owner: true });
  const call = (method: string, path: string, body?: unknown, cookie = `aidenhq-board=${tokenOf}`) =>
    new Promise<{ status: number; json: any; location?: string }>((resolve, reject) => {
      const headers: Record<string, string> = { host: "localhost:3121", cookie, ...(method !== "GET" ? { "content-type": "application/json", "x-aidenhq-board": "1", origin: "http://localhost:3121" } : {}) };
      const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, json: text && text.startsWith("{") ? JSON.parse(text) : undefined, location: res.headers.location }));
      });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  let tokenOf = "";
  beforeAll(() => void (tokenOf = token()));

  it("forwards a test and a save to the kernel with the board's key; a save carries the owner's task and sign-in", async () => {
    const t = await call("POST", "/api/connections/test", { name: "notion", kind: "mcp", url: "https://mcp.notion.example/mcp", auth: { mode: "none" } });
    expect(t).toMatchObject({ status: 200, json: { ok: true } });
    expect(seen.at(-1)).toMatchObject({ path: "/v1/connections/test", auth: `Bearer ${BOARD_KEY}` });
    expect(seen.at(-1)!.body.credential).toBeUndefined();

    const body = { name: "notion", kind: "mcp", url: "https://mcp.notion.example/mcp", auth: { mode: "oauth" }, tools: [{ name: "search", class: "read", on: true }], grants: { a1: { access: "read" } }, revision: 3 };
    const s = await call("POST", "/api/connections/save", body);
    expect(s).toMatchObject({ status: 200, json: { identifier: "WOR-9", revision: 4 } });
    expect(seen.findLast((x) => x.path === "/v1/connections/save")).toMatchObject({ path: "/v1/connections/save", auth: `Bearer ${BOARD_KEY}`, body: { ...body, task: "i1", credential: { board: tokenOf } } });
    // The owner's task never carries a secret, only what changed in words.
    expect(JSON.stringify(created.at(-1))).not.toContain("secret");
  });

  it("refreshes a compiled connection (its name may use _), and refuses docs over the kernel's 20,000 characters instead of dropping them", async () => {
    expect((await call("POST", "/api/connections/refresh", { name: "acme_docs" })).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ path: "/v1/connections/refresh", body: { name: "acme_docs" } });
    expect((await call("POST", "/api/connections/refresh", { name: "../x" })).status).toBe(400);
    const body = { name: "notion", kind: "http", url: "https://api.notion.example", auth: { mode: "none" }, tools: [{ name: "get", class: "read", on: true }], grants: {}, guide: "x".repeat(20_001) };
    const r = await call("POST", "/api/connections/save", body);
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("shorten");
    expect(seen.some((x) => x.path === "/v1/connections/save" && x.body?.guide?.length === 20_001)).toBe(false);
  });

  it("refuses a name that could shadow a route, and a save with no signed-in admin", async () => {
    expect((await call("POST", "/api/connections/save", { name: "../api", kind: "mcp", url: "https://x.example", auth: { mode: "none" }, tools: [], grants: {} })).status).toBe(400);
    expect((await call("POST", "/api/connections/save", { name: "ok", kind: "mcp", url: "https://x.example", auth: { mode: "none" }, tools: [], grants: {} }, "")).status).toBe(401);
  });

  it("lists the connections even when Paperclip's agent list stalls: the role lookup has its own 1.5 s deadline", async () => {
    stall.agents = true;
    try {
      const t0 = Date.now();
      const r = await call("GET", "/api/connections");
      expect(r.status).toBe(200);
      expect(r.json.connections.map((c: { name: string }) => c.name)).toContain("notion");
      // 1.5 s plus the read's own margin, far under a hung read (the test would otherwise time out at 30 s).
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      stall.agents = false;
    }
  });

  it("signs in and connects a listed OAuth connection whose name has an underscore", async () => {
    const start = await call("GET", "/connections/my_service/connect");
    expect(start.status).toBe(302);
    expect(seen.filter((x) => x.path === "/v1/signin/my_service/auth/start").length).toBe(1);
    // Its dialog (GET /api/sign-ins/<id>) resolves it too: the route takes _.
    const dialog = await call("GET", "/api/sign-ins/my_service");
    expect(dialog.status).toBe(200);
    expect(dialog.json).toMatchObject({ id: "my_service" });
  });

  it("starts a listed OAuth connection's sign-in through /v1/signin/<name>, on its own namespaced path", async () => {
    const r = await call("GET", "/connections/notion/connect");
    expect(r.status).toBe(302);
    expect(r.location).toBe("https://notion.example/oauth?state=s1");
    const start = seen.filter((x) => x.path === "/v1/signin/notion/auth/start").at(-1)!;
    expect(start.auth).toBe(`Bearer ${BOARD_KEY}`);
    // `register`: no own client, so the proxy registers the exact redirect, which is this connection's own callback.
    expect(start.body.redirect_uri).toMatch(/\/connections\/notion\/callback$/);
    // A shipped connection is not a sign-in here, and a name the kernel doesn't list answers like any unknown path.
    expect((await call("GET", "/connections/glean/connect")).status).not.toBe(302);
    expect((await call("GET", "/connections/ghost/connect")).status).not.toBe(302);
  });
});
