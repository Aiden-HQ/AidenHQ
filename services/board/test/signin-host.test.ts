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

it("serves nothing to the sign-in name itself: only Caddy answers there", async () => {
  expect((await get("/acme/callback?code=c0de&state=mine", "0-signin.203-0-113-5.sslip.io")).status).toBe(403);
});
