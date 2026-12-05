import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApp } from "../src/app.js";
import { GoogleAuth } from "../src/google.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("reconnect routes", () => {
  const seen: { path: string; body: unknown }[] = [];
  const google = new GoogleAuth("http://google", "t", undefined, (async (u: string | URL, init?: RequestInit) => {
    const path = new URL(String(u)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ path, body });
    if (path === "/auth/start") return json({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=s" });
    if (path === "/auth/finish") return body.error ? json({ error: `Google: ${body.error}` }, 400) : body.code === "good" ? json({ email: "me@work.com" }) : json({ error: "you signed in as <b>x@y.z</b>, not me@work.com; nothing changed" }, 400);
    return json({}, 404);
  }) as typeof fetch);
  const store = new Store(":memory:");
  // Starting a sign-in takes the owner's session (a stub here: a header says the owner is signed in).
  const session = (req: { headers: Record<string, unknown> }) => (req.headers["x-test-owner"] ? { accountId: "acct-owner", role: "admin" as const } : null);
  const base = { paperclip: {} as Paperclip, store, log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", google, session };
  const local = createApp({ ...base, allowedHosts: ["localhost:3121", "127.0.0.1:3121", "board.example.ts.net"], mode: "lan" });
  const lan = createApp({ ...base, allowedHosts: ["aidenhq.local"], mode: "lan", lan: { url: "http://aidenhq.local" } });
  // A board with its own https address (BOARD_LAN_URL): a Web client returns to it, a Desktop one to loopback.
  // Its own loopback too: the board always serves the tunnel address (docs/setup.md), which the finding's scenario uses.
  const https = createApp({ ...base, allowedHosts: ["board.example.ts.net", "localhost:3121", "127.0.0.1:3121"], mode: "lan", lan: { url: "https://board.example.ts.net" } });
  // A public install reached at its IPv4 address: Google refuses an IP redirect host, so a Web client's callback is the sign-in name
  // Caddy answers for it (signin-host.ts).
  const ip = createApp({ ...base, allowedHosts: ["203.0.113.5"], mode: "lan", lan: { url: "https://203.0.113.5" } });
  let localBase = "";
  let lanBase = "";
  let httpsBase = "";
  let ipBase = "";
  beforeAll(async () => {
    for (const s of [local, lan, https, ip]) await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    localBase = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
    lanBase = `http://127.0.0.1:${(lan.address() as AddressInfo).port}`;
    httpsBase = `http://127.0.0.1:${(https.address() as AddressInfo).port}`;
    ipBase = `http://127.0.0.1:${(ip.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    for (const s of [local, lan, https, ip]) s.close();
  });
  const get = async (url: string, host: string, owner = true) => {
    const { request } = await import("node:http");
    return new Promise<{ status: number; location?: string; body: string }>((resolve, reject) => {
      const r = request(url, { method: "GET", headers: { host, ...(owner ? { "x-test-owner": "1" } : {}) } }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode!, location: res.headers.location, body: data }));
      });
      r.on("error", reject);
      r.end();
    });
  };

  it("away from the laptop's loopback address, Connect opens the dialog that takes the pasted address; with go it starts at Google", async () => {
    const away = await get(`${lanBase}/google/connect?account=me%40work.com`, "aidenhq.local");
    expect(away).toMatchObject({ status: 302, location: "/#/settings/connections?connect=google_workspace&account=me%40work.com" });
    const go = await get(`${lanBase}/google/connect?go=1`, "aidenhq.local");
    expect(go.location).toContain("accounts.google.com");
    expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/google/callback" } });
    expect((await get(`${localBase}/google/connect`, "evil.example")).status).toBe(403);
  });

  it("a user's own (Web) client on the board's https address starts at the board's own /google/callback", async () => {
    const go = await get(`${httpsBase}/google/connect?go=1`, "board.example.ts.net");
    expect(go.status).toBe(302);
    expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "https://board.example.ts.net/google/callback" } });
    // A tunnel request (the loopback board) from the same Web client still returns to the board's callback: that is the one
    // redirect its client registered (the setup steps show it), so a loopback one would fail with redirect_uri_mismatch.
    const tunnel = await get(`${httpsBase}/google/connect?go=1`, "localhost:3121");
    expect(tunnel.status).toBe(302);
    expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "https://board.example.ts.net/google/callback" } });
    // And the paste way asks for loopback even on the https board (an existing instance with a pasted Desktop client).
    const paste = await get(`${httpsBase}/google/connect?go=1&via=paste`, "board.example.ts.net");
    expect(paste.status).toBe(302);
    expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/google/callback" } });
  });

  it("a public install at an IPv4 address uses the sign-in name a Web client can register (Google refuses an IP host)", async () => {
    const go = await get(`${ipBase}/google/connect?go=1`, "203.0.113.5");
    expect(go.status).toBe(302);
    expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "https://0-signin.203-0-113-5.sslip.io/google/callback" } });
  });

  it("with the organisation's Desktop app applied, even an https board keeps the loopback redirect", async () => {
    const orgStore = new Store(":memory:");
    orgStore.setMeta("organisation_client:google", "acme");
    const org = createApp({
      ...base, store: orgStore, allowedHosts: ["board.example.ts.net", "localhost:3121"], mode: "lan", lan: { url: "https://board.example.ts.net" },
      organisations: [{ id: "acme", name: "Acme", domains: [], clients: [] }],
    });
    await new Promise<void>((r) => org.listen(0, "127.0.0.1", r));
    const base64 = `http://127.0.0.1:${(org.address() as AddressInfo).port}`;
    try {
      const go = await get(`${base64}/google/connect?go=1`, "board.example.ts.net");
      expect(go.status).toBe(302);
      expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/google/callback" } });
      // Its Desktop client takes only loopback, so even a tunnel request keeps the loopback redirect (the paste-back warning).
      await get(`${base64}/google/connect?go=1`, "localhost:3121");
      expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/google/callback" } });
    } finally {
      org.close();
    }
  });


  it("an account keeps the client it signed in with: the paste way for one attempt does not change its next reconnect", async () => {
    const keep = new Store(":memory:");
    keep.setMeta("google_client:me@work.com", "web");
    const app = createApp({ ...base, store: keep, allowedHosts: ["board.example.ts.net"], mode: "lan", lan: { url: "https://board.example.ts.net" } });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    try {
      const reconnect = await get(`${at}/google/connect?go=1&account=me%40work.com`, "board.example.ts.net");
      expect(reconnect.status).toBe(302);
      expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "https://board.example.ts.net/google/callback" } });
      // The paste way starts a loopback attempt, but until it lands it leaves the account's Web client recorded as it was.
      const paste = await get(`${at}/google/connect?go=1&account=me%40work.com&via=paste`, "board.example.ts.net");
      expect(paste.status).toBe(302);
      expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/google/callback" } });
      await get(`${at}/google/connect?go=1&account=me%40work.com`, "board.example.ts.net");
      expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "https://board.example.ts.net/google/callback" } });
    } finally {
      app.close();
    }
  });

  it("a pasted-back sign-in records its Desktop client for the account's next reconnect", async () => {
    const store = new Store(":memory:");
    const app = createApp({ ...base, store, allowedHosts: ["board.example.ts.net"], mode: "lan", lan: { url: "https://board.example.ts.net" } });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const post = async (path: string, body: unknown, host: string) => {
      const { request } = await import("node:http");
      return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const r = request(at + path, { method: "POST", headers: { host, "x-test-owner": "1", "content-type": "application/json", "x-aidenhq-board": "1", "x-forwarded-proto": "https", origin: `https://${host}` } }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode!, body: data }));
        });
        r.on("error", reject);
        r.end(JSON.stringify(body));
      });
    };
    try {
      await get(`${at}/google/connect?go=1&account=me%40work.com&via=paste`, "board.example.ts.net");
      expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/google/callback" } });
      expect(store.meta("google_client_by_state:s")).toBe("desktop");
      const done = await post("/api/google/finish", { url: "http://localhost:3121/google/callback?state=s&code=good" }, "board.example.ts.net");
      expect(done.status).toBe(200);
      expect(store.meta("google_client:me@work.com")).toBe("desktop");
      expect(store.meta("google_client_by_state:s")).toBeUndefined();
      // The next reconnect keeps the Desktop client's loopback redirect.
      await get(`${at}/google/connect?go=1&account=me%40work.com`, "board.example.ts.net");
      expect(seen.at(-1)).toMatchObject({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/google/callback" } });
    } finally {
      app.close();
    }
  });

  it("finishes the sign-in and returns to the board, or to its page with why not", async () => {
    const ok = await get(`${localBase}/google/callback?state=s&code=good`, "127.0.0.1:3121");
    expect(ok).toMatchObject({ status: 302, location: "/#/settings/connections?connected=google_workspace" });
    const bad = await get(`${localBase}/google/callback?state=s&code=bad`, "127.0.0.1:3121");
    expect(bad.status).toBe(302);
    expect(bad.location).toMatch(/^\/#\/settings\/connections\?connect=google&error=/);
    expect(new URLSearchParams(bad.location!.split("?")[1]).get("error")).toContain("signed in as <b>x@y.z</b>"); // the page shows it as text
    const denied = await get(`${localBase}/google/callback?state=s&error=access_denied`, "127.0.0.1:3121");
    expect(denied).toMatchObject({ status: 302, location: expect.stringContaining("access_denied") });
  });

  it("finishes a Web client's sign-in landed on the board's own /google/callback", async () => {
    const ok = await get(`${httpsBase}/google/callback?state=s&code=good`, "board.example.ts.net");
    expect(ok).toMatchObject({ status: 302, location: "/#/settings/connections?connected=google_workspace" });
  });

});
