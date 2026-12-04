// Simple connections through the board (docs/design/connections-simple.md): an organisation's public client values written
// from the compiled catalog only, a device sign-in bound to the admin account that started it, and a module's advanced flow.
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { createKernelAuth } from "../src/kernel-auth.js";
import { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { McpAuthFailed } from "../src/mcpauth.js";
import { fakeRecords } from "./fake-records.js";
import { BOARD_KEY, fakeKernel, type FakeAccount } from "./kernel.js";

const organisations = [{ id: "acme", name: "Acme", domains: ["acme.example.com"], clients: [{ module: "chat", secret: "chat_client_id", value: "1234.5678" }, { module: "docs", secret: "docs_client_id", value: "99-acme.apps.example.com" }] }];
const flows = [{ module: "chat", order: 10, title: "Chat", why: "Read your chats.", effort: "about a minute", steps: "Sign in.", signin: "chat", advanced: { title: "Chat bot", why: "A bot.", effort: "about 2 minutes", steps: "Make a bot.", capabilities: ["a bot people can DM"], secrets: ["chat_bot_token"], fields: [], pair_url: "http://chat:8090/pair" } }];
let device = { state: "pending" } as { state: string; detail?: string };
const deviceCalls: string[] = [];
const chat = {
  status: async () => ({ state: device.state === "ok" ? "ok" : "missing", configured: true }),
  scopes: async () => undefined,
  offers: async () => false,
  deviceStart: async () => (deviceCalls.push("start"), { user_code: "ABCD-1234", verification_uri: "https://vendor.example.com/device", expires_in: 900, interval: 5 }),
  deviceState: async () => device,
  deviceCancel: async () => void deviceCalls.push("cancel"),
  forget: () => {},
};

const logged: string[] = [];
let qrStates: Record<string, unknown>[] = [];
const secrets: string[] = [];
const phones: string[] = [];
let disconnects = 0;
const tg = {
  status: async () => ({ state: "missing", configured: true }),
  scopes: async () => undefined,
  offers: async () => false,
  deviceStart: async () => ({ qr: "tg://login?token=abc", expires_in: 30, interval: 2 }),
  deviceState: async () => (qrStates.length > 1 ? qrStates.shift()! : qrStates[0]!),
  deviceCancel: async () => {},
  deviceSecret: async (v: string) => {
    secrets.push(v);
    if (v === "wrong") throw new McpAuthFailed("PASSWORD_HASH_INVALID");
    qrStates = [{ state: "ok" }];
  },
  devicePhone: async (n: string) => (phones.push(n), { code: "ABCD-EFGH", expires_in: 60 }),
  forget: () => {},
  disconnect: async () => void disconnects++,
};

describe("simple connections", () => {
  const store = new Store(":memory:");
  let app: ReturnType<typeof createApp>;
  let port = 0;
  let kernel: Awaited<ReturnType<typeof fakeKernel>>;
  beforeAll(async () => {
    kernel = await fakeKernel();
    const accounts = createKernelAuth({ kernel: { url: kernel.url, token: BOARD_KEY }, adminUrl: "http://localhost:3120" });
    const paperclip = new Paperclip("http://paperclip", "00000000-0000-4000-8000-000000000001", "k", (async () => new Response("[]")) as unknown as typeof fetch);
    const pair = (async () => Response.json({ paired: false })) as unknown as typeof fetch;
    app = createApp({ paperclip, store, records: fakeRecords(), log: pino({ level: "trace" }, { write: (l: string) => void logged.push(l) }), staticDir: "/nonexistent", timezone: "UTC", accounts, allowedHosts: ["localhost:3121", "lan.example.com:3121"], mode: "lan", lan: { url: "https://aiden.example.com" },
      signIns: [
        { id: "chat", label: "Chat", connect: "/chat/connect", callback: "/chat/callback", mode: "device", redirect: "loopback", missing: "m", stopped: "s", fields: [], auth: chat as never },
        { id: "telegram", label: "Telegram", connect: "/telegram/connect", callback: "/telegram/callback", mode: "qr", disconnect: true, phone: true, redirect: "loopback", missing: "m", stopped: "s", fields: [], auth: tg as never },
        { id: "team", label: "Team", connect: "/team/connect", callback: "/team/callback", redirect: "https", missing: "m", stopped: "s", fields: [], auth: { ...chat, status: async () => ({ state: "missing", configured: true }) } as never },
      ],
      setupFlows: { flows: flows.map((f) => ({ ...f, token: "pair-secret" })), fetchImpl: pair }, organisations });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    port = (app.address() as AddressInfo).port;
  });
  afterAll(() => {
    app.close();
    kernel.close();
  });

  function as(account: FakeAccount, host = "localhost:3121") {
    let cookie = "";
    return (method: string, path: string, body?: unknown) =>
      new Promise<{ status: number; json: any; location?: string }>((resolve, reject) => {
        cookie ||= `aidenhq-board=${kernel.session(account)}`;
        const headers: Record<string, string> = { host, cookie, ...(method !== "GET" ? { "content-type": "application/json", "x-aidenhq-board": "1", origin: "http://localhost:3121" } : {}) };
        const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : undefined, location: res.headers.location }));
        });
        req.on("error", reject);
        req.end(body === undefined ? (method === "GET" ? undefined : "{}") : JSON.stringify(body));
      });
  }
  const owner = as({ id: "u-1", email: "sam@acme.example.com", name: "Sam", role: "admin", owner: true });
  const second = as({ id: "u-3", email: "kim@example.com", name: "Kim", role: "admin", owner: false });
  const user = as({ id: "u-2", email: "u@acme.example.com", name: "U", role: "user", owner: false });

  it("a device sign-in's code is the starting account's: other accounts can't read, follow, cancel or restart it", async () => {
    expect(await owner("GET", "/chat/connect")).toMatchObject({ status: 302, location: "/#/settings/connections?connect=chat" });
    expect((await user("POST", "/api/sign-ins/chat/device")).status).toBe(403);
    expect((await owner("POST", "/api/sign-ins/chat/device")).json).toEqual({ user_code: "ABCD-1234", verification_uri: "https://vendor.example.com/device", expires_in: 900, interval: 5 });
    expect((await second("GET", "/api/sign-ins/chat/device")).status).toBe(404);
    expect((await second("POST", "/api/sign-ins/chat/device/cancel")).status).toBe(404);
    expect((await second("POST", "/api/sign-ins/chat/device")).status).toBe(409);
    expect((await owner("GET", "/api/sign-ins/chat/device")).json).toEqual({ state: "pending" });
    expect((await owner("POST", "/api/sign-ins/chat/device/cancel")).json).toEqual({ ok: true });
    expect(deviceCalls).toEqual(["start", "cancel"]);
    expect((await owner("GET", "/api/sign-ins/chat/device")).status).toBe(404);
    await owner("POST", "/api/sign-ins/chat/device");
    device = { state: "ok" };
    expect((await owner("GET", "/api/sign-ins/chat/device")).json).toEqual({ state: "ok" });
    expect((await owner("GET", "/api/sign-ins/chat")).json).toMatchObject({ mode: "device", redirect: null });
  });

  it("the same admin in another browser follows its own code, and a new start there replaces it", async () => {
    device = { state: "pending" };
    deviceCalls.length = 0;
    const ownerElsewhere = as({ id: "u-1", email: "sam@acme.example.com", name: "Sam", role: "admin", owner: true });
    expect((await owner("POST", "/api/sign-ins/chat/device")).status).toBe(200);
    expect((await ownerElsewhere("GET", "/api/sign-ins/chat/device")).json).toEqual({ state: "pending" });
    expect((await ownerElsewhere("POST", "/api/sign-ins/chat/device")).status).toBe(200);
    expect(deviceCalls).toEqual(["start", "cancel", "start"]);
    expect((await second("POST", "/api/sign-ins/chat/device")).status).toBe(409);
    expect((await ownerElsewhere("POST", "/api/sign-ins/chat/device/cancel")).json).toEqual({ ok: true });
    device = { state: "ok" };
  });

  it("qr sign-in with a secret step", async () => {
    qrStates = [{ state: "pending", qr: "tg://login?token=def" }, { state: "secret", secret: { label: "Two-step verification password", hint: "pet" } }];
    expect((await owner("POST", "/api/sign-ins/telegram/device")).json).toEqual({ qr: "tg://login?token=abc", expires_in: 30, interval: 2 });
    expect((await owner("GET", "/api/sign-ins/telegram/device")).json).toEqual({ state: "pending", qr: "tg://login?token=def" });
    const sec = (await owner("GET", "/api/sign-ins/telegram/device")).json;
    expect(sec.state).toBe("secret");
    expect(sec.secret.hint).toBe("pet");
    expect((await second("POST", "/api/sign-ins/telegram/device/secret", { value: "right-pw-123" })).status).toBe(404);
    expect((await owner("POST", "/api/sign-ins/telegram/device/secret", { value: "wrong" })).status).toBe(400);
    expect((await owner("GET", "/api/sign-ins/telegram/device")).json.state).toBe("secret");
    expect((await owner("POST", "/api/sign-ins/telegram/device/secret", { value: "right-pw-123" })).status).toBe(200);
    expect((await owner("GET", "/api/sign-ins/telegram/device")).json).toEqual({ state: "ok" });
    expect(secrets).toEqual(["wrong", "right-pw-123"]);
    const all = logged.join("\n");
    expect(all).not.toContain("wrong");
    expect(all).not.toContain("right-pw-123");
  });

  it("a qr sign-in links by phone number: the number is checked, then the module's code comes back", async () => {
    qrStates = [{ state: "pending" }];
    await owner("POST", "/api/sign-ins/telegram/device");
    expect((await owner("POST", "/api/sign-ins/telegram/device/phone", { phone: "0501234567" })).status).toBe(400);
    expect((await owner("POST", "/api/sign-ins/telegram/device/phone", { phone: "+971501234567" })).json).toEqual({ code: "ABCD-EFGH", expires_in: 60 });
    expect((await owner("POST", "/api/sign-ins/chat/device/phone", { phone: "+971501234567" })).status).toBe(404);
    expect(phones).toEqual(["+971501234567"]);
  });

  it("disconnect", async () => {
    expect((await owner("POST", "/api/sign-ins/telegram/disconnect")).status).toBe(200);
    expect(disconnects).toBe(1);
    expect((await owner("POST", "/api/sign-ins/team/disconnect")).status).toBe(404);
  });
});
