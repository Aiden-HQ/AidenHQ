import { request } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { stringify as toYaml } from "yaml";
import pino from "pino";
import { afterAll, beforeAll, expect, it } from "bun:test";
import { createApp, readOnlyScopes } from "../src/app.js";
import { McpAuth } from "../src/mcpauth.js";
import type { Paperclip } from "../src/paperclip.js";
import { Store } from "../src/store.js";
import { fakeRecords } from "./fake-records.js";

// One Connect per connection (owner, 2026-11-18): a sign-in with nothing to ask goes straight to the vendor (no setup page); one
// whose vendor offers scopes, or that needs a per-install value, opens its Connect dialog on Settings > Connections first, which
// reads the offer from the API and comes back with a plain navigation (no form: the CSP allows none).
let signedIn = false;
const seen: { path: string; body: unknown }[] = [];
let finished = false;
const proxy = (offer: boolean, configured = true) =>
  new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL, init?: RequestInit) => {
    const path = new URL(String(u)).pathname;
    seen.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/auth/status") return Response.json({ state: signedIn || finished ? "ok" : "missing", configured, since: "2026-11-18T00:00:00Z", ...(signedIn ? { scope: "read:things write:things offline_access" } : {}) });
    if (path === "/auth/finish") {
      const { state } = JSON.parse(String(init!.body)) as { state: string };
      if (state !== "s") return Response.json({ error: "this sign-in link expired or was already used; start again from the board" }, { status: 400 });
      finished = true;
      return Response.json({ ok: true });
    }
    if (path === "/auth/scopes") return offer ? Response.json({ supported: ["read:things", "write:things"], recommended: ["read:things"] }) : Response.json({}, { status: 404 });
    if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=s" });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
// A sign-in with several accounts: Connect passes the account or the app's client on, and a refused return says the sign-in's own sentence.
const multi = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL, init?: RequestInit) => {
  const path = new URL(String(u)).pathname;
  seen.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (path === "/auth/status") return Response.json({ state: "ok", configured: true, since: "2026-11-18T00:00:00Z", blocked: "Acme's admin must approve the app first.", accounts: [{ id: "T1", label: "One", state: "ok", primary: true }] });
  if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=s" });
  return Response.json({}, { status: 404 });
}) as typeof fetch);
// A sign-in whose app offers reads and writes, in an instance whose organisation app is read-only for this module: the read-only
// filter follows the app in place for the primary, never a workspace signing in with its own app.
const scopes = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL) => {
  const path = new URL(String(u)).pathname;
  if (path === "/auth/status") return Response.json({ state: "missing", configured: true, since: "2026-11-18T00:00:00Z", accounts: [{ id: "T1", label: "One", state: "ok", primary: true, scope: "read:things write:things" }, { id: "T2", label: "Two", state: "ok" }] });
  if (path === "/auth/scopes") return Response.json({ supported: ["read:things", "write:things"], recommended: ["read:things"] });
  return Response.json({}, { status: 404 });
}) as typeof fetch);
const signIn = (id: string, auth: McpAuth, fields: { secret: string; label: string; pattern: string }[] = [], redirect: "register" | "loopback" = "loopback") => ({ id, label: "Acme", connect: `/${id}/connect`, callback: `/${id}/callback`, redirect, missing: "m", stopped: "s", fields, auth });
// A vendor that registers the board's own callback (dynamic client registration): its sign-in finishes on the board, with no paste.
let regOk = false;
const reg = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL, init?: RequestInit) => {
  const path = new URL(String(u)).pathname;
  seen.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (path === "/auth/status") return Response.json({ state: regOk ? "ok" : "missing", configured: true, since: "2026-11-30T00:00:00Z" });
  if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=r" });
  if (path === "/auth/finish") return (regOk = true, Response.json({ ok: true }));
  return Response.json({}, { status: 404 });
}) as typeof fetch);
const kernelOk: string[] = [];
const records = { ...fakeRecords(), connectionOk: async (m: string) => void kernelOk.push(m) };
const app = createApp({
  records,
  paperclip: {} as Paperclip,
  store: new Store(":memory:"),
  log: pino({ level: "silent" }),
  staticDir: "/nonexistent",
  timezone: "UTC",
  signIns: [signIn("reg", reg, [], "register"), signIn("acme", proxy(true)), signIn("plain", proxy(false)), signIn("multi", multi), signIn("scope", scopes), signIn("site", proxy(false, false), [{ secret: "site_url", label: "Site address", pattern: "^https://.+$" }])],
  organisations: [{ id: "acmeorg", name: "Acme", domains: ["acme.example.com"], clients: [{ module: "acme", secret: "acme_client_id", value: "1234.5678" }, { module: "scope", secret: "scope_client_id", value: "2222.3333" }], read_only: ["scope"] }],
  session: () => ({ accountId: "owner", role: "admin" as const }),
  allowedHosts: ["localhost:3121", "board.example.ts.net"],
  mode: "lan",
  lan: { url: "https://board.example.ts.net" },
  setupFlows: { flows: [{ module: "google", title: "Google", connect_url: "/google/connect" } as never, { module: "acme", title: "Acme" } as never] },
});
let base = "";
beforeAll(async () => {
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => void app.close());
const get = (path: string, host = "localhost:3121") =>
  new Promise<{ status: number; location?: string; csp?: string; body: string }>((resolve, reject) => {
    const r = request(`${base}${path}`, { headers: { host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, location: res.headers.location, csp: String(res.headers["content-security-policy"] ?? ""), body }));
    });
    r.on("error", reject);
    r.end();
  });
const post = (path: string, body: unknown, host = "board.example.ts.net") =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const r = request(`${base}${path}`, { method: "POST", headers: { host, "content-type": "application/json", "x-aidenhq-board": "1", "x-forwarded-proto": "https", origin: `https://${host}` } }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode!, body: b }));
    });
    r.on("error", reject);
    r.end(JSON.stringify(body));
  });

it("connects in one click when there is nothing to ask: no setup page, no input (ClickHouse)", async () => {
  expect(await get("/plain/connect", "board.example.ts.net")).toMatchObject({ status: 302, location: "https://auth.example.com/authorize?state=s" });
  expect(seen.at(-1)).toEqual({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/plain/callback" } });
});

it("asks for a per-install value in the Connect dialog first, never a setup page", async () => {
  expect(await get("/site/connect")).toMatchObject({ status: 302, location: "/#/settings/connections?connect=site" });
  expect(JSON.parse((await get("/api/sign-ins/site")).body)).toMatchObject({ configured: false, fields: [{ secret: "site_url", label: "Site address" }], scopes: null });
});

it("a first connect with no recommended set (every scope counts) asks for the read-only ones", async () => {
  const lightdash = new McpAuth("Lightdash", "http://ld", "t", undefined, (async (u: string | URL, init?: RequestInit) => {
    const path = new URL(String(u)).pathname;
    seen.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/auth/status") return Response.json({ state: "missing", configured: true, since: "2026-11-30T00:00:00Z" });
    if (path === "/auth/scopes") return Response.json({ supported: ["read", "write", "mcp:read", "mcp:write"], recommended: ["read", "write", "mcp:read", "mcp:write"] });
    if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=l" });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const ld = createApp({ records, paperclip: {} as Paperclip, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", signIns: [signIn("ld", lightdash)], session: () => ({ accountId: "owner", role: "admin" as const }), allowedHosts: ["localhost:3121"], mode: "lan" });
  await new Promise<void>((r) => ld.listen(0, "127.0.0.1", r));
  try {
    await new Promise<void>((resolve, reject) => request(`http://127.0.0.1:${(ld.address() as AddressInfo).port}/ld/connect`, { headers: { host: "localhost:3121" } }, (res) => (res.resume(), resolve())).on("error", reject).end());
    expect(seen.at(-1)?.body).toEqual({ redirect_uri: "http://localhost:3121/ld/callback", scopes: ["read", "mcp:read"] });
  } finally {
    void ld.close();
  }
});

it("a first connect starts the sign-in with the recommended scopes: no picker; a connected one opens the picker (Change access)", async () => {
  const first = await get("/acme/connect");
  expect(first).toMatchObject({ status: 302, location: "https://auth.example.com/authorize?state=s" });
  expect(seen.at(-1)).toEqual({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/acme/callback" } }); // no scopes: the proxy's recommended set
  expect(first.csp).toContain("form-action 'none'");
  signedIn = true;
  expect(await get("/acme/connect")).toMatchObject({ status: 302, location: "/#/settings/connections?connect=acme" });
  expect(JSON.parse((await get("/api/sign-ins/acme")).body)).toMatchObject({ id: "acme", label: "Acme", connect: "/acme/connect", configured: true, fields: [], scopes: { supported: ["read:things", "write:things"], recommended: ["read:things"] } });
  signedIn = false;
  const go = await get("/acme/connect?picked=1&scope=read%3Athings&scope=write%3Athings");
  expect(go).toMatchObject({ status: 302, location: "https://auth.example.com/authorize?state=s" });
  expect(seen.at(-1)).toEqual({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/acme/callback", scopes: ["read:things", "write:things"] } });
});

it("a first connect whose recommended set includes a writing scope opens the picker, and unticking it starts the sign-in without it", async () => {
  const jiraSeen: { path: string; body: unknown }[] = [];
  const jira = new McpAuth("Jira", "http://jira", "t", undefined, (async (u: string | URL, init?: RequestInit) => {
    const path = new URL(String(u)).pathname;
    jiraSeen.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/auth/status") return Response.json({ state: "missing", configured: true, since: "2026-11-30T00:00:00Z" });
    // Atlassian offers more than Connect recommends; the recommended set names the reads and both writes.
    if (path === "/auth/scopes") return Response.json({ supported: ["read:me", "read:jira:agent-interface", "search:jira:agent-interface", "read:confluence:agent-interface", "write:jira:agent-interface", "write:confluence:agent-interface", "manage:jira-configuration"], recommended: ["read:me", "read:jira:agent-interface", "search:jira:agent-interface", "read:confluence:agent-interface", "write:jira:agent-interface", "write:confluence:agent-interface"] });
    if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=j" });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const app = createApp({ records, paperclip: {} as Paperclip, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", signIns: [signIn("jira", jira)], session: () => ({ accountId: "owner", role: "admin" as const }), allowedHosts: ["localhost:3121"], mode: "lan" });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const port = (app.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const go = (path: string) => new Promise<{ status: number; location?: string; body: string }>((resolve, reject) => {
    const r = request(`${base}${path}`, { headers: { host: "localhost:3121" } }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode!, location: res.headers.location, body: b })); });
    r.on("error", reject);
    r.end();
  });
  try {
    // A first connect whose recommended set has writes does not start the vendor: it opens the picker (the dialog).
    const first = await go("/jira/connect");
    expect(first).toMatchObject({ status: 302, location: "/#/settings/connections?connect=jira" });
    expect(jiraSeen.some((x) => x.path === "/auth/start")).toBe(false);
    // The dialog reads the offer and opens the picker on it (writes ticked, so the owner can untick them).
    const view = JSON.parse((await go("/api/sign-ins/jira")).body);
    expect(view).toMatchObject({ state: "missing", firstPick: true, scopes: { recommended: ["read:me", "read:jira:agent-interface", "search:jira:agent-interface", "read:confluence:agent-interface", "write:jira:agent-interface", "write:confluence:agent-interface"] } });
    // Continue with the writes unticked asks only the read scopes.
    const readOnly = await go("/jira/connect?picked=1&scope=read%3Ame&scope=read%3Ajira%3Aagent-interface&scope=search%3Ajira%3Aagent-interface&scope=read%3Aconfluence%3Aagent-interface");
    expect(readOnly).toMatchObject({ status: 302, location: "https://auth.example.com/authorize?state=j" });
    expect(jiraSeen.at(-1)).toEqual({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/jira/callback", scopes: ["read:me", "read:jira:agent-interface", "search:jira:agent-interface", "read:confluence:agent-interface"] } });
  } finally {
    void app.close();
  }
});

it("the module connection list marks a first connect that must pick its scopes, so its tile opens the dialog not a tab", async () => {
  const jira = new McpAuth("Jira", "http://jira", "t", undefined, (async (u: string | URL) => {
    const path = new URL(String(u)).pathname;
    if (path === "/auth/status") return Response.json({ state: "missing", configured: true, since: "2026-11-30T00:00:00Z" });
    if (path === "/auth/scopes") return Response.json({ supported: ["read:me", "write:jira:agent-interface", "manage:jira-configuration"], recommended: ["read:me", "write:jira:agent-interface"] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const lapsed = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL) => {
    const path = new URL(String(u)).pathname;
    if (path === "/auth/status") return Response.json({ state: "expired", configured: true, since: "2026-11-30T00:00:00Z" });
    if (path === "/auth/scopes") return Response.json({ supported: ["read", "write"], recommended: ["read", "write"] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const readOnly = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL) => {
    const path = new URL(String(u)).pathname;
    if (path === "/auth/status") return Response.json({ state: "missing", configured: true, since: "2026-11-30T00:00:00Z" });
    if (path === "/auth/scopes") return Response.json({ supported: ["read", "write"], recommended: ["read"] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  // /api/settings/connections lists the compiled connections: these three, each module's own.
  const dir = mkdtempSync(join(tmpdir(), "connect-modules-"));
  const servers = Object.fromEntries(["jira", "lapsed", "readonly"].map((name) => [name, { url: `http://${name}`, tools: { read: ["ping"], write: [] } }]));
  writeFileSync(join(dir, "paperclip.yaml"), toYaml({ mcp_servers: servers, agents: {} }));
  writeFileSync(join(dir, "modules.json"), JSON.stringify(["jira", "lapsed", "readonly"].map((name) => ({ name, enabled: true, connections: [name] }))));
  // The board reads the compiled settings and the module catalog from these paths at each request.
  const before = { config: process.env.BOARD_PAPERCLIP_CONFIG, modules: process.env.BOARD_MODULES_FILE };
  process.env.BOARD_PAPERCLIP_CONFIG = join(dir, "paperclip.yaml");
  process.env.BOARD_MODULES_FILE = join(dir, "modules.json");
  const restore = () => {
    if (before.config === undefined) delete process.env.BOARD_PAPERCLIP_CONFIG;
    else process.env.BOARD_PAPERCLIP_CONFIG = before.config;
    if (before.modules === undefined) delete process.env.BOARD_MODULES_FILE;
    else process.env.BOARD_MODULES_FILE = before.modules;
  };
  const app = createApp({ records, paperclip: {} as Paperclip, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", signIns: [signIn("jira", jira), signIn("lapsed", lapsed), signIn("readonly", readOnly)], session: () => ({ accountId: "owner", role: "admin" as const }), allowedHosts: ["localhost:3121"], mode: "lan" });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const port = (app.address() as AddressInfo).port;
  try {
    const list = await new Promise<string>((resolve, reject) => request(`http://127.0.0.1:${port}/api/settings/connections`, { headers: { host: "localhost:3121" } }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(b)); }).on("error", reject).end());
    const rows = (JSON.parse(list) as { connections: { name: string; signIn: { firstPick?: boolean } | null }[] }).connections;
    const signIn = (name: string) => rows.find((r) => r.name === name)?.signIn;
    // A first connect whose recommended set names a write is marked; a lapsed one and a reads-only recommendation are not.
    expect(signIn("jira")).toMatchObject({ firstPick: true });
    expect(signIn("lapsed")).not.toHaveProperty("firstPick");
    expect(signIn("readonly")).not.toHaveProperty("firstPick");
  } finally {
    void app.close();
    restore();
  }
});

it("sends a failed sign-in back to its Connect dialog, the reason in the address", async () => {
  const denied = await get("/acme/callback?state=s&error=access_denied");
  expect(denied.status).toBe(302);
  expect(denied.location).toMatch(/^\/#\/settings\/connections\?connect=acme&error=/);
  expect(new URLSearchParams(denied.location!.split("?")[1]).get("error")).toBe("Couldn't connect Acme: Acme didn't grant access: access was declined on the sign-in page; press Connect and choose Allow");
});

it("applies an organisation app's read-only limits to the app a sign-in targets, not to a workspace's own app", async () => {
  // Nothing chosen: the organisation's read-only app for this module isn't in place, so the whole offer stands.
  expect(JSON.parse((await get("/api/sign-ins/scope")).body).scopes).toEqual({ supported: ["read:things", "write:things"], recommended: ["read:things"] });
  // With its read-only app in place, the primary sign-in offers reads only; a workspace signing in with its own app still offers both.
  const orgStore = new Store(":memory:");
  orgStore.setMeta("organisation_client:scope", "acmeorg");
  orgStore.setMeta("organisation", "acmeorg");
  const org = createApp({
    records, paperclip: {} as Paperclip, store: orgStore, log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC",
    signIns: [signIn("scope", scopes)], session: () => ({ accountId: "owner", role: "admin" as const }), allowedHosts: ["localhost:3121"], mode: "lan",
    organisations: [{ id: "acmeorg", name: "Acme", domains: [], clients: [], read_only: ["scope"] }],
    setupFlows: { flows: [{ module: "scope", title: "Acme", signin: "scope" } as never] },
  });
  await new Promise<void>((r) => org.listen(0, "127.0.0.1", r));
  const port = (org.address() as AddressInfo).port;
  const view = (path: string) => new Promise<string>((resolve, reject) => {
    request(`http://127.0.0.1:${port}${path}`, { headers: { host: "localhost:3121" } }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(b)); }).on("error", reject).end();
  });
  try {
    // Reads only: nothing to choose, so no picker (the writes were dropped from the offer).
    expect(JSON.parse(await view("/api/sign-ins/scope")).scopes).toBeNull();
    // A workspace with its own app: its app governs its scopes, so the write is offered.
    expect(JSON.parse(await view("/api/sign-ins/scope?account=T2")).scopes).toEqual({ supported: ["read:things", "write:things"], recommended: ["read:things"] });
    // The primary account is the organisation app's own sign-in: its read-only limit still holds when it is reconnected by name.
    expect(JSON.parse(await view("/api/sign-ins/scope?account=T1")).scopes).toBeNull();
  } finally {
    void org.close();
  }
});

it("offers the scopes a signed-in connection already grants, so the picker opens on them", async () => {
  signedIn = true;
  const view = JSON.parse((await get("/api/sign-ins/acme")).body);
  signedIn = false;
  expect(view.scopes).toEqual({ supported: ["read:things", "write:things"], recommended: ["read:things"], granted: ["read:things", "write:things"] });
});

it("a lapsed sign-in keeps its recorded scopes, so Reconnect starts from them and never adds a write it lost", async () => {
  // The token's scope is still on record while its refresh is refused (`expired`): the picker opens on that grant.
  const lapsed = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL) => {
    const path = new URL(String(u)).pathname;
    // Its recorded scope is the grant the picker is seeded from, so the reconnecting owner sees exactly what they hold.
    if (path === "/auth/status") return Response.json({ state: "expired", configured: true, since: "2026-11-30T00:00:00Z", scope: "read:things offline_access", accounts: [{ id: "T1", label: "One", state: "expired", primary: true, scope: "read:things offline_access" }] });
    if (path === "/auth/scopes") return Response.json({ supported: ["read:things", "write:things"], recommended: ["read:things", "write:things"] });
    if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=e" });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const app = createApp({ records, paperclip: {} as Paperclip, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", signIns: [signIn("lapsed", lapsed)], session: () => ({ accountId: "owner", role: "admin" as const }), allowedHosts: ["localhost:3121"], mode: "lan" });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const port = (app.address() as AddressInfo).port;
  try {
    const view = await new Promise<string>((resolve, reject) => request(`http://127.0.0.1:${port}/api/sign-ins/lapsed`, { headers: { host: "localhost:3121" } }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(b)); }).on("error", reject).end());
    // The lapsed token's recorded read-only grant seeds the picker, so it never falls back to the recommended write.
    expect(JSON.parse(view)).toMatchObject({ state: "expired", scopes: { supported: ["read:things", "write:things"], recommended: ["read:things", "write:things"], granted: ["read:things"] } });
    const again = await new Promise<{ status: number; location?: string }>((resolve, reject) => request(`http://127.0.0.1:${port}/lapsed/connect`, { headers: { host: "localhost:3121" } }, (res) => (res.resume(), resolve({ status: res.statusCode!, location: res.headers.location }))).on("error", reject).end());
    // A connected one is "Change access": the picker opens, never a straight sign-in that would ask the recommended writes.
    expect(again).toMatchObject({ status: 302, location: "/#/settings/connections?connect=lapsed" });
  } finally {
    void app.close();
  }
});

it("a lapsed sign-in that records no scope starts from nothing, never from the newly recommended write", async () => {
  // A token response that omitted `scope` is valid OAuth: an expired sign-in then has no grant to seed the picker from.
  const lapsed = new McpAuth("Acme", "http://acme", "t", undefined, (async (u: string | URL) => {
    const path = new URL(String(u)).pathname;
    if (path === "/auth/status") return Response.json({ state: "expired", configured: true, since: "2026-11-30T00:00:00Z" });
    if (path === "/auth/scopes") return Response.json({ supported: ["read:things", "write:things"], recommended: ["read:things", "write:things"] });
    if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=n" });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const app = createApp({ records, paperclip: {} as Paperclip, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", signIns: [signIn("noscope", lapsed)], session: () => ({ accountId: "owner", role: "admin" as const }), allowedHosts: ["localhost:3121"], mode: "lan" });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const port = (app.address() as AddressInfo).port;
  const go = (path: string) => new Promise<{ status: number; location?: string; body: string }>((resolve, reject) => {
    request(`http://127.0.0.1:${port}${path}`, { headers: { host: "localhost:3121" } }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode!, location: res.headers.location, body: b })); }).on("error", reject).end();
  });
  try {
    // The view carries no `granted` (nothing is known to be held): the picker starts from nothing, not from `recommended`.
    expect(JSON.parse((await go("/api/sign-ins/noscope")).body)).toMatchObject({ state: "expired", scopes: { supported: ["read:things", "write:things"], recommended: ["read:things", "write:things"] } });
    expect(JSON.parse((await go("/api/sign-ins/noscope")).body).scopes).not.toHaveProperty("granted");
    // A plain Reconnect opens the picker (the saved account's), never a straight start that would ask the recommended write.
    expect(await go("/noscope/connect")).toMatchObject({ status: 302, location: "/#/settings/connections?connect=noscope" });
  } finally {
    void app.close();
  }
});

// Loopback + paste (owner, 2026-11-18): a sign-in returns to http://localhost:3121 by default, which a company's domain allowlist
// doesn't cover (Atlassian blocked the board's https name); the owner pastes the address it ended on, and the board finishes it.
it("finishes a loopback sign-in from the pasted address, refusing any other address", async () => {
  await get("/plain/connect", "board.example.ts.net");
  expect(seen.at(-1)?.body).toEqual({ redirect_uri: "http://localhost:3121/plain/callback" });
  expect(JSON.parse((await get("/api/sign-ins/plain", "board.example.ts.net")).body)).toMatchObject({ via: "loopback", redirect: "http://localhost:3121/plain/callback", state: "missing" });
  for (const url of [
    "https://localhost:3121/plain/callback?state=s&code=c",
    "http://evil.example.com:3121/plain/callback?state=s&code=c",
    "http://localhost:8080/plain/callback?state=s&code=c",
    "http://localhost:3121/acme/callback?state=s&code=c",
    "http://localhost:3121/plain/callback?code=c",
    "not a url",
  ]) {
    const r = await post("/api/sign-ins/plain/finish", { url });
    expect(r.status).toBe(400);
    expect(r.body).not.toContain("code=c");
  }
  expect(seen.some((x) => x.path === "/auth/finish")).toBe(false);
  expect(JSON.parse((await post("/api/sign-ins/plain/finish", { url: "http://localhost:3121/plain/callback?state=s&error=access_denied" })).body).error).toBe("Couldn't connect Acme: Acme didn't grant access: access was declined on the sign-in page; press Connect and choose Allow");
  expect(await post("/api/sign-ins/plain/finish", { url: " http://127.0.0.1:3121/plain/callback?code=c0de&state=s " })).toEqual({ status: 200, body: '{"ok":true}' });
  // A finished connection also reads sign-in states (the recipe suggestions' readiness), so look for the finish itself.
  expect(seen.filter((x) => x.path === "/auth/finish").at(-1)).toEqual({ path: "/auth/finish", body: { state: "s", code: "c0de" } });
  expect(JSON.parse((await get("/api/sign-ins/plain", "board.example.ts.net")).body).state).toBe("ok");
});

it("goes back to the board's own callback when the vendor takes it: one click, the tab finishes, the dialog sees it land", async () => {
  const before = JSON.parse((await get("/api/sign-ins/reg", "board.example.ts.net")).body);
  expect(before).toMatchObject({ via: "callback", redirect: null, state: "missing" });
  expect(await get("/reg/connect", "board.example.ts.net")).toMatchObject({ status: 302, location: "https://auth.example.com/authorize?state=r" });
  expect(seen.at(-1)).toEqual({ path: "/auth/start", body: { redirect_uri: "https://board.example.ts.net/reg/callback" } });
  expect(await get("/reg/callback?state=r&code=c0de", "board.example.ts.net")).toMatchObject({ status: 302, location: "/#/settings/connections?connected=reg" });
  expect(seen.filter((x) => x.path === "/auth/finish").at(-1)?.body).toEqual({ state: "r", code: "c0de" });
  const after = JSON.parse((await get("/api/sign-ins/reg", "board.example.ts.net")).body);
  expect(after.state).toBe("ok");
  expect(after.landed).toBeTruthy(); // a waiting dialog closes when this changes
  expect(after.landed).not.toBe(before.landed);
});

it("starts a fresh loopback attempt when the owner chooses the paste way, keeping the target; a tunnel lands on the board itself", async () => {
  expect(JSON.parse((await get("/api/sign-ins/reg?via=paste", "board.example.ts.net")).body)).toMatchObject({ via: "loopback", redirect: "http://localhost:3121/reg/callback" });
  await get("/reg/connect?via=paste&account=T1", "board.example.ts.net");
  expect(seen.at(-1)).toEqual({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/reg/callback", account: "T1" } });
  await get("/reg/connect");
  expect(seen.at(-1)?.body).toEqual({ redirect_uri: "http://localhost:3121/reg/callback" });
});

// The one link the kernel gives the owner (connection-state.ts): the same path in every exposure mode, redirecting to what that
// module's Connect is.
it("/connect/<module> goes to a sign-in's Connect, a flow's own connect path, else its setup page", async () => {
  for (const host of ["localhost:3121", "board.example.ts.net"]) {
    expect(await get("/connect/plain", host)).toMatchObject({ status: 302, location: "/plain/connect" });
    expect(await get("/connect/google", host)).toMatchObject({ status: 302, location: "/google/connect" });
    expect(await get("/connect/telegram", host)).toMatchObject({ status: 302, location: "/#/setup/telegram" });
  }
});

it("a finished sign-in tells the kernel once", async () => {
  kernelOk.length = 0;
  await post("/api/sign-ins/plain/finish", { url: "http://localhost:3121/plain/callback?state=s&code=c0de" });
  expect(kernelOk).toEqual(["plain"]);
});

it("passes the account or app to the proxy, and words a refused return with the sign-in's own sentence", async () => {
  expect(await get("/multi/connect?account=T1&client_id=123456.789012", "board.example.ts.net")).toMatchObject({ status: 302, location: "https://auth.example.com/authorize?state=s" });
  expect(seen.at(-1)).toEqual({ path: "/auth/start", body: { redirect_uri: "http://localhost:3121/multi/callback", account: "T1", client_id: "123456.789012" } });
  expect((await get("/multi/connect?account=a/b", "board.example.ts.net")).location).toContain("error=");
  await get("/multi/connect?account=T1", "board.example.ts.net");
  const refused = await get("/multi/callback?state=s&error=admin_approval_request_sent", "board.example.ts.net");
  expect(refused.location).toContain("&account=T1&error=");
  expect(decodeURIComponent(refused.location!)).toContain("Acme's admin must approve the app first. Acme says your request is waiting for an admin.");
  expect(decodeURIComponent((await get("/multi/callback?error=access_denied", "board.example.ts.net")).location!)).not.toContain("waiting for an admin");
});
it("classifies a scope as read-only case-insensitively; ReadWrite, Send, Modify and an unknown shape are not", () => {
  // Microsoft-style: the write word rides a capitalised token; Mail.Send is not a read.
  expect(readOnlyScopes(["Files.Read", "Files.ReadWrite", "Mail.Send"])).toEqual(["Files.Read"]);
  // Google-style: readonly/gmail.modify, plus the identity and refresh scopes kept whatever the split.
  expect(readOnlyScopes(["gmail.readonly", "gmail.modify", "gmail.send", "openid", "email", "profile", "offline_access"])).toEqual(["gmail.readonly", "openid", "email", "profile", "offline_access"]);
  // A fully-qualified Google scope, or one with no read word, is never read-only by guess.
  expect(readOnlyScopes(["https://www.googleapis.com/auth/drive.file", "User.Read", "User.ReadWrite.All"])).toEqual(["User.Read"]);
  expect(readOnlyScopes(["read", "write", "mcp:read", "mcp:write"])).toEqual(["read", "mcp:read"]);
});

it("a first connect whose offer has no read-only scope asks for none, never the full write set", async () => {
  const writes = new McpAuth("Mail", "http://mail", "t", undefined, (async (u: string | URL, init?: RequestInit) => {
    const path = new URL(String(u)).pathname;
    seen.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/auth/status") return Response.json({ state: "missing", configured: true, since: "2026-11-30T00:00:00Z" });
    if (path === "/auth/scopes") return Response.json({ supported: ["Mail.Send", "Files.ReadWrite"], recommended: ["Mail.Send", "Files.ReadWrite"] });
    if (path === "/auth/start") return Response.json({ url: "https://auth.example.com/authorize?state=w" });
    return Response.json({}, { status: 404 });
  }) as typeof fetch);
  const app = createApp({ records, paperclip: {} as Paperclip, store: new Store(":memory:"), log: pino({ level: "silent" }), staticDir: "/nonexistent", timezone: "UTC", signIns: [signIn("mail", writes)], session: () => ({ accountId: "owner", role: "admin" as const }), allowedHosts: ["localhost:3121"], mode: "lan" });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  try {
    await new Promise<void>((resolve, reject) => request(`http://127.0.0.1:${(app.address() as AddressInfo).port}/mail/connect`, { headers: { host: "localhost:3121" } }, (res) => (res.resume(), resolve())).on("error", reject).end());
    expect(seen.at(-1)?.body).toEqual({ redirect_uri: "http://localhost:3121/mail/callback", scopes: [] });
  } finally {
    void app.close();
  }
});

