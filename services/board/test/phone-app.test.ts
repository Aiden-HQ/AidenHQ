// The phone app's board side: the worker and manifest open without a session, /api/push/* is the owner's and passes the
// push module's status through, and a sign-in lands on the page the link named.
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { createKernelAuth } from "../src/kernel-auth.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { BOARD_KEY, fakeKernel } from "./kernel.js";

const HOST = "board.example:3121";
const OWNER = { id: "u-own", email: "own@example.com", name: "Own", role: "admin" as const, owner: true };
const ADMIN = { id: "u-adm", email: "adm@example.com", name: "Adm", role: "admin" as const, owner: false };

describe("the phone app on the board", () => {
  let kernel: Awaited<ReturnType<typeof fakeKernel>>;
  let push: Server;
  let app: Server;
  let port = 0;
  const pushed: { method: string; url: string; auth: string; body: string }[] = [];
  beforeAll(async () => {
    kernel = await fakeKernel();
    // The channel-push module behind the kernel's /v1/board-api: a decide on a card already decided answers 409.
    push = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      pushed.push({ method: req.method!, url: req.url!, auth: String(req.headers.authorization), body });
      const status = req.url === "/v1/board-api/channel-push/decide" ? 409 : 200;
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(status === 409 ? { error: "that card was already decided" } : { key: "k", devices: [] }));
    });
    await new Promise<void>((r) => push.listen(0, "127.0.0.1", r));
    const accounts = createKernelAuth({ kernel: { url: kernel.url, token: BOARD_KEY }, adminUrl: "https://admin.example:8444" });
    app = createApp({ paperclip: {} as Paperclip, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: join(import.meta.dir, "../web/public"), timezone: "UTC", accounts, allowedHosts: [HOST], mode: "lan", kernel: { url: `http://127.0.0.1:${(push.address() as AddressInfo).port}`, token: "p".repeat(40) } });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => {
    app.close();
    push.close();
    kernel.close();
  });

  const call = (path: string, init: { method?: string; cookie?: string; body?: unknown } = {}) =>
    new Promise<{ status: number; type: string; location: string; cookies: string[]; text: string }>((resolve, reject) => {
      const headers: Record<string, string> = { host: HOST, ...(init.cookie ? { cookie: init.cookie } : {}), ...(init.method && init.method !== "GET" ? { "content-type": "application/json", "x-aidenhq-board": "1" } : {}) };
      const r = request({ host: "127.0.0.1", port, method: init.method ?? "GET", path, headers }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, type: String(res.headers["content-type"]), location: String(res.headers.location ?? ""), cookies: res.headers["set-cookie"] ?? [], text }));
      });
      r.on("error", reject);
      r.end(init.body === undefined ? undefined : JSON.stringify(init.body));
    });

  it("serves the worker and the manifest without a session", async () => {
    const sw = await call("/sw.js");
    expect([sw.status, sw.type]).toEqual([200, "text/javascript; charset=utf-8"]);
    expect(sw.text).toContain("notificationclick");
    expect((await call("/manifest.webmanifest")).status).toBe(200);
    expect((await call("/icon-512-maskable.png")).status).toBe(200);
  });

  it("keeps /api/push behind the owner's session and passes the module's status through", async () => {
    expect((await call("/api/push/decide", { method: "POST", body: { token: "x" } })).status).toBe(401);
    const admin = `aidenhq-board=${kernel.session(ADMIN)}`;
    expect((await call("/api/push", { cookie: admin })).status).toBe(403);
    const owner = `aidenhq-board=${kernel.session(OWNER)}`;
    expect((await call("/api/push", { cookie: owner })).status).toBe(200);
    const decide = await call("/api/push/decide", { method: "POST", cookie: owner, body: { token: "t" } });
    expect([decide.status, JSON.parse(decide.text).error]).toEqual([409, "that card was already decided"]);
    expect(pushed.at(-1)).toMatchObject({ method: "POST", url: "/v1/board-api/channel-push/decide", auth: `Bearer ${"p".repeat(40)}`, body: '{"token":"t"}' });
    expect((await call("/api/push/dev-1", { method: "DELETE", cookie: owner })).status).toBe(200);
    expect(pushed.at(-1)).toMatchObject({ method: "DELETE", url: "/v1/board-api/channel-push/devices/dev-1" });
  });

  it("lands on the page the sign-in was started for", async () => {
    const start = await call(`/auth/start?to=${encodeURIComponent("#/approvals/x?view=a&b=1")}`);
    const state = new URL(start.location).searchParams.get("state")!;
    const jar = start.cookies.map((c) => c.split(";")[0]).join("; ");
    const done = await call(`/auth/handoff?code=${kernel.code(OWNER, `http://${HOST}`, state)}&state=${state}`, { cookie: jar });
    expect([done.status, done.location]).toEqual([303, "/#/approvals/x?view=a&b=1"]);
    // Anything but a hash route is ignored.
    const bad = await call(`/auth/start?to=${encodeURIComponent("//evil.example")}`);
    const s2 = new URL(bad.location).searchParams.get("state")!;
    const jar2 = bad.cookies.map((c) => c.split(";")[0]).join("; ");
    expect((await call(`/auth/handoff?code=${kernel.code(OWNER, `http://${HOST}`, s2)}&state=${s2}`, { cookie: jar2 })).location).toBe("/");
  });
});
