import { request } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { McpAuth } from "../src/mcpauth.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { fakeRecords } from "./fake-records.js";

// A public install (board at https://<ip>) with a vendor that refuses an IP as the redirect host (named_host): Connect sends the
// vendor the sign-in name, Caddy redirects its callback to the board at the IP, and the board's callback still holds the proxy's
// single-use state as the only proof.
const NAME = "https://0-signin.203-0-113-5.sslip.io";
const seen: { path: string; body?: Record<string, string> }[] = [];
const auth = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL, init?: RequestInit) => {
  const path = new URL(String(u)).pathname, body = init?.body ? JSON.parse(String(init.body)) : undefined;
  seen.push({ path, body });
  if (path === "/auth/status") return Response.json({ state: "missing", configured: true, since: "2026-12-01T00:00:00Z" });
  if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=mine" });
  if (path === "/auth/finish") return body.state === "mine" ? Response.json({ ok: true }) : Response.json({ error: "this sign-in link expired or was already used; start again from the board" }, { status: 400 });
  return Response.json({}, { status: 404 });
}) as typeof fetch);
const store = new Store(":memory:");
const app = createApp({
  records: fakeRecords(),
  paperclip: {} as Paperclip,
  store,
  log: pino({ level: "silent" }),
  staticDir: "/nonexistent",
  timezone: "UTC",
  signIns: [{ id: "acme", label: "Acme", connect: "/acme/connect", callback: "/acme/callback", redirect: "preregistered", namedHost: true, missing: "m", stopped: "s", fields: [], auth }],
  session: () => ({ accountId: "owner", role: "admin" as const }),
  allowedHosts: ["203.0.113.5"],
  mode: "lan",
  lan: { url: "https://203.0.113.5" },
});
let port = 0;
beforeAll(async () => {
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  port = (app.address() as AddressInfo).port;
});
afterAll(() => app.close());

const get = (path: string, host = "203.0.113.5") =>
  new Promise<{ status: number; location?: string; cookie?: string[] }>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, path, headers: { host, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode!, location: res.headers.location, cookie: res.headers["set-cookie"] });
    });
    r.on("error", reject).end();
  });

const getJson = (path: string, host = "203.0.113.5") =>
  new Promise<any>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, path, headers: { host, "x-aidenhq-board": "1" } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(text ? JSON.parse(text) : undefined));
    });
    r.on("error", reject).end();
  });

const postJson = (path: string, body: unknown, host = "203.0.113.5") =>
  new Promise<{ status: number; json: any }>((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = request({ host: "127.0.0.1", port, method: "POST", path, headers: { host, "content-type": "application/json", "x-aidenhq-board": "1" } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : undefined }));
    });
    r.on("error", reject).end(data);
  });

it("starts the sign-in with the sign-in name as the redirect, and the setup steps show the same", async () => {
  const r = await get("/acme/connect");
  expect(r.location).toBe("https://auth.example.com/authorize?state=mine");
  expect(seen.find((x) => x.path === "/auth/start")?.body?.redirect_uri).toBe(`${NAME}/acme/callback`);
});

it("refuses a foreign state at the board's callback, and finishes only the state it started", async () => {
  const foreign = await get("/acme/callback?code=theirs&state=theirs");
  expect(foreign.location).toContain("error=");
  expect(store.meta("signin_landed:acme")).toBeUndefined();
  expect(seen.filter((x) => x.path === "/auth/finish").map((x) => x.body?.state)).toEqual(["theirs"]); // refused by the proxy's state check
  const ok = await get("/acme/callback?code=c0de&state=mine");
  expect(ok.location).toBe("/#/settings/connections?connected=acme");
  expect(ok.cookie).toBeUndefined();
  // Kept as the name it returned to, so the next Connect uses it again.
  expect(store.meta("signin_redirect:acme")).toBe(NAME);
});

it("keeps the redirect per workspace app: a new app behind the same sign-in still gets the callback and its paste way", async () => {
  // The first app's workspace landed on the sign-in name. A second workspace signs in with its own app (client_id): its own
  // memory is empty, so it starts on the callback rather than inheriting the first app's and being sent to the name.
  expect(store.meta("signin_redirect:acme")).toBe(NAME);
  expect((await getJson("/api/sign-ins/acme?client_id=222.222")).via).toBe("callback");
  const started = await get("/acme/connect?client_id=222.222");
  expect(started.status).toBe(302);
  expect(seen.find((x) => x.path === "/auth/start" && x.body?.client_id === "222.222")?.body?.redirect_uri).toBe(`${NAME}/acme/callback`);
  // Its paste way still starts (with a shared memory the first app's sign-in name would refuse it): a loopback attempt of that app.
  expect((await getJson("/api/sign-ins/acme?client_id=222.222&via=paste")).via).toBe("loopback");
  const pasted = await get("/acme/connect?client_id=222.222&via=paste");
  expect(pasted.status).toBe(302);
  expect(seen.filter((x) => x.path === "/auth/start" && x.body?.client_id === "222.222").at(-1)?.body?.redirect_uri).toBe("http://localhost:3121/acme/callback");
  // That paste lands on the board itself, recorded for the second app alone.
  const finish = await postJson("/api/sign-ins/acme/finish", { url: "http://localhost:3121/acme/callback?state=mine&code=c0de", client_id: "222.222" });
  expect(finish).toMatchObject({ status: 200, json: { ok: true } });
  expect(store.meta("signin_redirect:acme:222.222")).toBe("http://localhost:3121");
  // Nothing of the first app's is copied onto the second.
  expect(store.meta("signin_redirect:acme")).toBe(NAME);
});

it("keeps an upgraded install's landing: an account the proxy already reports uses the sign-in-level memory when it has none of its own", async () => {
  // Before this was per client, only `signin_redirect:<id>` was written. One account is connected there, and reports ok, so its
  // reconnect still finds the sign-in name it landed with rather than falling back to the callback.
  const upgraded = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL) => {
    const path = new URL(String(u)).pathname;
    if (path === "/auth/status") return Response.json({ state: "ok", configured: true, since: "2026-12-01T00:00:00Z", accounts: [{ id: "TOLD", label: "Old", state: "ok", primary: true, client_id: "999.999" }] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const store2 = new Store(":memory:");
  store2.setMeta("signin_redirect:acme", NAME);
  const app2 = createApp({
    records: fakeRecords(), paperclip: {} as Paperclip, store: store2, log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC",
    signIns: [{ id: "acme", label: "Acme", connect: "/acme/connect", callback: "/acme/callback", redirect: "preregistered", namedHost: true, missing: "m", stopped: "s", fields: [], auth: upgraded }],
    session: () => ({ accountId: "owner", role: "admin" as const }),
    allowedHosts: ["203.0.113.5"], mode: "lan", lan: { url: "https://203.0.113.5" },
  });
  await new Promise<void>((r) => app2.listen(0, "127.0.0.1", r));
  const port2 = (app2.address() as AddressInfo).port;
  const view = await new Promise<any>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port: port2, path: "/api/sign-ins/acme?account=TOLD", headers: { host: "203.0.113.5", "x-aidenhq-board": "1" } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(JSON.parse(text)));
    });
    r.on("error", reject).end();
  });
  app2.close();
  expect(view.via).toBe("callback");
  expect(store2.meta("signin_redirect:acme:999.999")).toBeUndefined();
});

it("shares one memory between the ordinary Connect and the primary workspace's Change access, however many workspaces exist", async () => {
  // Two workspaces behind the sign-in (Slack): the primary's app is the one an untargeted Connect signs in with. Both must read
  // the app's landing, not one read the sign-in key and the other the app's (which then looked empty and fell back).
  const two = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL) => {
    const path = new URL(String(u)).pathname;
    if (path === "/auth/status") return Response.json({ state: "ok", configured: true, since: "2026-12-01T00:00:00Z", accounts: [
      { id: "T1", label: "One", state: "ok", primary: true, client_id: "111.111" },
      { id: "T2", label: "Two", state: "ok", primary: false, client_id: "222.222" },
    ] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const store3 = new Store(":memory:");
  store3.setMeta("signin_redirect:acme:111.111", NAME);
  const app3 = createApp({
    records: fakeRecords(), paperclip: {} as Paperclip, store: store3, log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC",
    signIns: [{ id: "acme", label: "Acme", connect: "/acme/connect", callback: "/acme/callback", redirect: "preregistered", namedHost: true, missing: "m", stopped: "s", fields: [], auth: two }],
    session: () => ({ accountId: "owner", role: "admin" as const }),
    allowedHosts: ["203.0.113.5"], mode: "lan", lan: { url: "https://203.0.113.5" },
  });
  await new Promise<void>((r) => app3.listen(0, "127.0.0.1", r));
  const port3 = (app3.address() as AddressInfo).port;
  const view = (path: string) => new Promise<any>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port: port3, path, headers: { host: "203.0.113.5", "x-aidenhq-board": "1" } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(JSON.parse(text)));
    });
    r.on("error", reject).end();
  });
  const [plain, primary] = await Promise.all([view("/api/sign-ins/acme"), view("/api/sign-ins/acme?account=T1")]);
  app3.close();
  expect(plain.via).toBe("callback");
  expect(primary.via).toBe("callback");
});

it("files an untargeted Connect's landing under the app it signs in with, so the next Connect of it still finds the name", async () => {
  // No account or client_id: the first workspace's Connect. It must record under the primary app, or a second workspace (two apps
  // in play) leaves the sign-in-level key unread and the next ordinary Connect falls back to loopback.
  const one = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL, init?: RequestInit) => {
    const path = new URL(String(u)).pathname;
    // Slack reports its configured client even before any workspace signs in: that is the app this Connect uses.
    if (path === "/auth/status") return Response.json({ state: "missing", configured: true, since: "2026-12-01T00:00:00Z", client_id: "111.111" });
    if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=plain" });
    if (path === "/auth/finish") return Response.json({ ok: true });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const store4 = new Store(":memory:");
  const two = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL) => {
    const path = new URL(String(u)).pathname;
    if (path === "/auth/status") return Response.json({ state: "ok", configured: true, since: "2026-12-01T00:00:00Z", client_id: "111.111", accounts: [
      { id: "T1", label: "One", state: "ok", primary: true, client_id: "111.111" },
      { id: "T2", label: "Two", state: "ok", primary: false, client_id: "222.222" },
    ] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const app4 = createApp({
    records: fakeRecords(), paperclip: {} as Paperclip, store: store4, log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC",
    signIns: [{ id: "acme", label: "Acme", connect: "/acme/connect", callback: "/acme/callback", redirect: "preregistered", namedHost: true, missing: "m", stopped: "s", fields: [], auth: one }],
    session: () => ({ accountId: "owner", role: "admin" as const }),
    allowedHosts: ["203.0.113.5"], mode: "lan", lan: { url: "https://203.0.113.5" },
  });
  await new Promise<void>((r) => app4.listen(0, "127.0.0.1", r));
  const port4 = (app4.address() as AddressInfo).port;
  const hit = (path: string) => new Promise<any>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port: port4, path, headers: { host: "203.0.113.5", "x-aidenhq-board": "1" } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, location: res.headers.location, json: text ? JSON.parse(text) : undefined }));
    });
    r.on("error", reject).end();
  });
  // The untargeted Connect of the first workspace lands on its app's key (the primary's client), read as the app Connect uses.
  expect((await hit("/acme/connect")).status).toBe(302);
  expect((await hit("/acme/callback?code=c0de&state=plain")).location).toBe("/#/settings/connections?connected=acme");
  expect(store4.meta("signin_redirect:acme:111.111")).toBe(NAME);
  app4.close();
  // With both workspaces connected, that same ordinary Connect still finds it (not the sign-in key, which two apps no longer read).
  const app5 = createApp({
    records: fakeRecords(), paperclip: {} as Paperclip, store: store4, log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC",
    signIns: [{ id: "acme", label: "Acme", connect: "/acme/connect", callback: "/acme/callback", redirect: "preregistered", namedHost: true, missing: "m", stopped: "s", fields: [], auth: two }],
    session: () => ({ accountId: "owner", role: "admin" as const }),
    allowedHosts: ["203.0.113.5"], mode: "lan", lan: { url: "https://203.0.113.5" },
  });
  await new Promise<void>((r) => app5.listen(0, "127.0.0.1", r));
  const port5 = (app5.address() as AddressInfo).port;
  const view = await new Promise<any>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port: port5, path: "/api/sign-ins/acme", headers: { host: "203.0.113.5", "x-aidenhq-board": "1" } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(JSON.parse(text)));
    });
    r.on("error", reject).end();
  });
  app5.close();
  expect(view.via).toBe("callback");
});

it("treats a newly configured app as a new sign-in, not the old grant's", async () => {
  // The owner replaces a connected app (old grant ok, client 999.999) with a new one the proxy now reports (333.333): an
  // untargeted Connect is that new app, which has landed nowhere, so it starts on the callback (and may not take the old app's key).
  const swapped = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL) => {
    const path = new URL(String(u)).pathname;
    if (path === "/auth/status") return Response.json({ state: "ok", configured: true, since: "2026-12-01T00:00:00Z", client_id: "333.333", accounts: [
      { id: "T1", label: "One", state: "ok", primary: true, client_id: "999.999" },
    ] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const store6 = new Store(":memory:");
  store6.setMeta("signin_redirect:acme:999.999", "http://localhost:3121"); // the old app lists loopback only
  store6.setMeta("signin_redirect:acme", "http://localhost:3121");
  const app6 = createApp({
    records: fakeRecords(), paperclip: {} as Paperclip, store: store6, log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC",
    signIns: [{ id: "acme", label: "Acme", connect: "/acme/connect", callback: "/acme/callback", redirect: "preregistered", namedHost: true, missing: "m", stopped: "s", fields: [], auth: swapped }],
    session: () => ({ accountId: "owner", role: "admin" as const }),
    allowedHosts: ["203.0.113.5"], mode: "lan", lan: { url: "https://203.0.113.5" },
  });
  await new Promise<void>((r) => app6.listen(0, "127.0.0.1", r));
  const port6 = (app6.address() as AddressInfo).port;
  const view = await new Promise<any>((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port: port6, path: "/api/sign-ins/acme", headers: { host: "203.0.113.5", "x-aidenhq-board": "1" } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(JSON.parse(text)));
    });
    r.on("error", reject).end();
  });
  app6.close();
  expect(view.via).toBe("callback");
});

it("serves nothing to the sign-in name itself: only Caddy answers there", async () => {
  expect((await get("/acme/callback?code=c0de&state=mine", "0-signin.203-0-113-5.sslip.io")).status).toBe(403);
});
