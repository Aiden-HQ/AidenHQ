import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { boardPart, declsOf } from "../../src/board/index.ts";
import { append } from "../../src/events/index.ts";
import type { Store } from "../../src/store/index.ts";
import { netPolicy, reportNeed, reportStatus, statusWriter } from "../../src/modhost/index.ts";
import { checkOwnerCall, type OwnerCall } from "../../src/work/index.ts";
import { providerSignin, type ProviderSignin } from "../../src/models/index.ts";
import { Subject } from "../../src/settings/index.ts";
import type { ClaudeRun } from "../../launcher/protocol.ts";
import { boardCaller } from "../board-world.ts";
import { fakeBox, success } from "../fake-claude-box.ts";
import { fakeServer } from "../fake-openrouter.ts";
import { oauthServer } from "../fakes/oauth-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// The Connections door through the real Board: tiles, status, sign-in, the organisation's shared apps, setup and the model providers'
// plan sign-in. Its connections are one module's, signing in to a fake OAuth vendor; the providers' sign-in is built on the Board's store.

let stop: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stop.splice(0).reverse()) await s();
});

const SECRET = "planted value NEVER RETURNED";

// Glean (a redirect sign-in with a write and an admin group, several accounts), Jira (a write group the manifest recommends), a pasted
// API token, one connection that only the module's own worker uses, an optional extra and a device sign-in; and the organisation
// catalogue beside the module (Acme's apps for Glean and Jira, Jira's read only).
function vendorsDir(base: string): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-vendors-"));
  mkdirSync(join(root, "vendors"));
  mkdirSync(join(root, "jira"));
  writeFileSync(
    join(root, "jira", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^2.0.0
name: jira
title: Jira
description: Jira, signed in to as the owner.
connections:
  jira: { title: Jira, tools: { read: [issues] }, transport: { kind: mcp, url: "${base}/mcp", auth: { oauth: { register: preregistered, client: { id_secret: jira_client_id }, scopes: { always: [read], optional: { write: [post] }, labels: { write: Change Jira issues as you }, recommended: [write] } } } } }
signins:
  - { id: jira, label: Jira, connection: jira, route: {}, missing: The agents can't read Jira until it is., stopped: The agents can't read Jira. }
`,
  );
  writeFileSync(
    join(root, "vendors", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^2.0.0
name: vendors
title: Vendors
description: Connections that sign in to a test vendor.
connections:
  glean: { title: Glean, accounts: many, tools: { read: [search], write: [post] }, sends: { post: { none: "a test write" } }, transport: { kind: mcp, url: "${base}/mcp", auth: { oauth: { register: preregistered, client: { id_secret: glean_client_id }, scopes: { always: [read], optional: { write: [post], admin: [root] }, labels: { write: Change things as you, admin: Administer }, recommended: [admin] } } } } }
  tv: { title: TV, accounts: many, tools: { read: [shows] }, transport: { kind: mcp, url: "${base}/mcp", auth: { oauth: { register: preregistered, device: true, client: { id_secret: tv_client_id }, scopes: { always: [read] } } } } }
  pasted: { title: Pasted, tools: { read: [items] }, transport: { kind: http, base: "https://api.vendor.test", auth: { header: authorization, secret: api_token, prefix: "Bearer " } } }
  extra: { title: Extra, optional: true, tools: { read: [items] }, transport: { kind: http, base: "https://api.vendor.test", auth: { header: authorization, secret: extra_token, prefix: "Bearer " } } }
  inner: { title: Inner, tools: { read: [items] }, transport: { kind: http, base: "https://api.vendor.test", auth: none } }
signins:
  - { id: glean, label: Glean, connection: glean, route: {}, callback_path: /callback, missing: The agents can't read Glean until it is., stopped: The agents can't read Glean. }
  - { id: tv, label: TV, connection: tv, route: {}, missing: not connected, stopped: stopped }
secrets:
  api_token: { header: authorization, prefix: "Bearer ", hosts: [api.vendor.test] }
  extra_token: { header: authorization, prefix: "Bearer ", hosts: [api.vendor.test] }
setup_flows:
  - id: app
    label: Connect
    steps:
      - { id: token, kind: paste, secret: api_token, title: Register, text: "Redirect \`{redirect_url}\`, then {callback_note}" }
  - id: extra
    label: Extra
    steps:
      - { id: token, kind: paste, secret: extra_token, title: Extra token }
  - id: glean-app
    label: Glean app
    steps:
      - { id: client, kind: paste, secret: glean_client_id, title: Client id }
`,
  );
  writeFileSync(
    join(root, "organisations.json"),
    JSON.stringify({ organisations: [{ id: "acme", name: "Acme", domains: ["acme.test"], clients: { glean_client_id: "acme-glean-public-id", jira_client_id: "acme-jira-public-id" }, read_only: ["jira"] }] }),
  );
  return root;
}

type Tile = { name: string; module: string; title: string; usedBy: { agent: { key: string; name: string }; writes: boolean }[]; bulkIngest?: boolean; setup?: { flow: string; done: boolean; skipped?: boolean }; lines?: { label: string }[]; signin: null | { id: string; mode: string; groups: { id: string; label: string; scopes: string[]; on: boolean }[]; granted: Record<string, string[]>; readOnly: boolean; many: boolean }; view: { state: string; label: string; why?: string; action?: { kind: string; label: string; href?: string } } };
type List = { tiles: Tile[]; added: Tile[]; organisation: { chosen: string | null; suggested: string | null }; organisations: { id: string; name: string; domains: string[]; connections: string[] }[]; model: { active: string; providers: { id: string; key: boolean; terms: string; account?: string | null; view: { state: string; why?: string; action?: { kind: string } } }[] } };

async function setup(o: { provider?: (store: Store) => ProviderSignin; providers?: boolean } = {}) {
  const vendor = oauthServer();
  stop.push(async () => void (await vendor.stop()));
  const w: HostWorld = await hostWorld({
    dirs: { official: vendorsDir(vendor.base) },
    net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] }),
    parts: { board: boardPart },
    withBoard: {
      listen: { port: 0, hostname: "127.0.0.1" },
      providers: [
        { id: "openrouter", label: "OpenRouter", terms: "Zero data retention applies.", key: true },
        { id: "chatgpt", label: "ChatGPT", terms: "Runs under your own plan's terms." },
        { id: "claude", label: "Claude", terms: "Runs under your own plan's terms." },
      ],
      ...(o.provider ? { provider: o.provider } : {}),
    },
  });
  stop.push(() => w.close());
  for (const [module, secret, value] of [["vendors", "glean_client_id", "own-glean"], ["jira", "jira_client_id", "own-jira"], ["vendors", "tv_client_id", "own-tv"]] as const) w.vault.put(`secrets/${module}/${secret}`, value);
  const { call, cookie, http } = boardCaller(w);
  const ok = async (method: "GET" | "POST", path: string, c: { input?: Record<string, unknown>; params?: Record<string, string> } = {}) => {
    const r = await call(method, path, c);
    expect(r.status).toBe(200);
    return r.body as Record<string, any>;
  };
  const list = async () => (await ok("GET", "/api/connections")) as unknown as List;
  const tile = async (name: string) => (await list()).tiles.find((t) => t.name === name);
  const view = async (name: string) => (await list()).tiles.find((t) => t.name === name)?.view;
  const report = (name: string, s: Parameters<typeof reportStatus>[3]) => w.core.store.tx((tx) => reportStatus(tx, w.ws, name, s));
  const row = async (name: string) => (await w.q("select status, problem, connected_at, last_ok_at from core.connections where workspace_id = $1 and name = $2", [w.ws, name]))[0];
  const banner = async () => (await ok("GET", "/api/connections/banner")).rows;
  // Signs in as the vendor would: Connect, the vendor approves, the browser lands back on the Board.
  const signIn = async (id: string, input: Record<string, unknown> = {}) => {
    const started = await ok("POST", "/api/connections/:id/connect", { params: { id }, input: { returnTo: "/#/connections", ...input } });
    const approved = await fetch(String(started.url), { redirect: "manual" });
    const back = new URL(approved.headers.get("location") ?? "");
    const landed = await fetch(`${http.url}${back.pathname}${back.search}`, { redirect: "manual" });
    expect([200, 303]).toContain(landed.status);
    return { started, authorize: new URL(String(started.url)) };
  };
  // The scopes an account's saved grant records, as a sign-in that reported them leaves them.
  const holdGrant = async (connection: string, account: string, scope: string) => {
    await w.q("insert into core.connection_accounts (workspace_id, connection, account, is_default) values ($1, $2, $3, $4) on conflict do nothing", [w.ws, connection, account, account === "default"]);
    w.vault.put(`connections/${w.ws}/${connection}/${account}.json`, JSON.stringify({ access_token: "seeded", refresh_token: "seeded-refresh", expires_at: Date.now() + 3_600_000, scope, client_id: `own-${connection}`, token_endpoint: `${vendor.base}/token`, issuer: vendor.base, endpoint: `${vendor.base}/mcp`, resource: `${vendor.base}/mcp`, auth: "oauth" }));
  };
  return { w, vendor, call, ok, list, tile, view, report, row, banner, signIn, holdGrant, cookie, http };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

// Reads an SSE body as text frames.
function tap(res: Response) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) return;
      text += dec.decode(value);
    }
  })();
  const frames = () => text.split("\n\n").filter((f) => f && !f.startsWith("event: ping")).map((f) => Object.fromEntries(f.split("\n").map((l) => [l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2)])));
  return { frames, stop: () => void reader.cancel() };
}


test("a tile names the agents that use it, and whether any of them writes", async () => {
  const c = await setup();
  const { w } = c;
  const agent = async (key: string, name: string) => (await w.q("insert into core.agents (workspace_id, key, name, model) values ($1, $2, $3, 'm') returning id", [w.ws, key, name]))[0]?.id;
  const rhea = await agent("researcher", "Rhea");
  const ada = await agent("engineer", "Ada");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'glean', 'search'), ($1, $3, 'glean', 'search'), ($1, $3, 'glean', 'post')", [w.ws, rhea, ada]);
  expect((await c.tile("glean"))?.usedBy).toEqual([
    { agent: { key: "engineer", name: "Ada" }, writes: true },
    { agent: { key: "researcher", name: "Rhea" }, writes: false },
  ]);
  expect((await c.tile("jira"))?.usedBy).toEqual([]);
});

test("a tile offers the scope groups the manifest declares, ticked as it recommends, then as the account's own grant holds them", async () => {
  const c = await setup();
  const write = { id: "write", label: "Change things as you", scopes: ["post"] };
  const admin = { id: "admin", label: "Administer", scopes: ["root"] };
  expect((await c.tile("glean"))?.signin).toMatchObject({ id: "glean", mode: "redirect", many: true, readOnly: false, granted: {}, groups: [{ ...write, on: false }, { ...admin, on: true }] });
  // Jira's manifest recommends its write group, so the picker starts with writes on and the owner can untick them.
  expect((await c.tile("jira"))?.signin).toMatchObject({ readOnly: false, many: false, groups: [{ id: "write", label: "Change Jira issues as you", scopes: ["post"], on: true }] });
  expect((await c.tile("tv"))?.signin).toMatchObject({ mode: "device", groups: [] });
  // A saved account's grant decides what the picker starts from, whatever the manifest recommends; another account holds none.
  await c.holdGrant("glean", "default", "read post");
  await c.holdGrant("glean", "work", "read");
  expect((await c.tile("glean"))?.signin).toMatchObject({ granted: { default: ["write"], work: [] }, groups: [{ ...write, on: true }, { ...admin, on: false }] });
  // A read-only grant leaves the recommended write group unticked: nothing is added that the account doesn't hold.
  await c.holdGrant("jira", "default", "read");
  expect((await c.tile("jira"))?.signin).toMatchObject({ readOnly: false, granted: { default: [] }, groups: [{ id: "write", on: false }] });
});

test("a need naming a manifest's optional scope group pages the owner, a borrowed sign-in by its lender's groups", async () => {
  const c = await setup();
  const route = (call: OwnerCall) => c.w.core.store.tx((tx) => checkOwnerCall(tx, c.w.ws, call));
  // Jira's manifest declares `write` and Glean's `admin`: each names a grant the owner gives under Change access.
  expect(await route({ class: "access", connection: "jira", need: "write" })).toBeUndefined();
  expect(await route({ class: "access", connection: "glean", need: "admin" })).toBeUndefined();
  // A need no manifest declares is not the owner's to act on.
  expect(await route({ class: "access", connection: "jira", need: "not-a-group" })).toMatchObject({ kind: "refused", code: "not_owner_only" });
  // A connection borrowing Glean's sign-in answers with Glean's groups, not its own empty declaration.
  await c.w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'borrower', 'vendors', '{\"kind\":\"http\",\"auth\":{\"kind\":\"credential\",\"credential\":\"glean\"}}', 'connected')", [c.w.ws]);
  expect(await route({ class: "access", connection: "borrower", need: "write" })).toBeUndefined();
  expect(await route({ class: "access", connection: "borrower", need: "not-a-group" })).toMatchObject({ kind: "refused", code: "not_owner_only" });
});

test("Connect asks the scopes the picker named: groups, none, the manifest's own pick, another account", async () => {
  const c = await setup();
  const scope = (a: { authorize: URL }) => a.authorize.searchParams.get("scope");
  // A Connect that names no group, or none, asks the always scopes only (the vendor's offline access rides along); the picker's pick is what adds a group.
  expect(scope(await c.signIn("jira"))).toBe("read offline_access");
  expect(scope(await c.signIn("jira", { groups: [] }))).toBe("read offline_access");
  expect(scope(await c.signIn("jira", { groups: ["write"] }))).toBe("read post offline_access");
  // Another account, with the groups ticked for it.
  expect(scope(await c.signIn("glean", { account: "work", groups: ["write"] }))).toBe("read post offline_access");
  expect(await c.w.q("select 1 from core.connections where name = 'glean' and workspace_id = $1", [c.w.ws])).toHaveLength(1);
  expect((await c.tile("glean"))?.signin).toMatchObject({ many: true });
  // An origin outside the Board is refused, and so is a connection nobody declared.
  expect((await c.call("POST", "/api/connections/:id/connect", { params: { id: "glean" }, input: { returnTo: "https://evil.test/" } })).status).toBe(422);
  expect((await c.call("POST", "/api/connections/:id/connect", { params: { id: "nope" }, input: {} })).status).toBe(404);
});

test("the paste way finishes with Test; Disconnect signs an account out, or the default one", async () => {
  const c = await setup();
  const pasted = await c.ok("POST", "/api/connections/:id/connect", { params: { id: "glean" }, input: { paste: true } });
  expect(pasted).toMatchObject({ paste: "url" });
  const approved = await fetch(String(pasted.url), { redirect: "manual" });
  const back = new URL(approved.headers.get("location") ?? "");
  const test = (url: string) => c.call("POST", "/api/connections/:id/test", { params: { id: "glean" }, input: { url } });
  const done = await test(back.toString());
  expect(done).toMatchObject({ status: 200, body: { state: "connected" } });
  const stale = await test(back.toString());
  expect(stale.body).toMatchObject({ code: expect.any(String) });
  expect(stale.status).toBe(422);
  expect((await test("not an address")).body).toMatchObject({ code: "invalid" });
  expect((await c.call("POST", "/api/connections/:id/disconnect", { params: { id: "glean" }, input: { account: "nobody" } })).status).toBeLessThan(500);
  expect((await c.call("POST", "/api/connections/:id/disconnect", { params: { id: "glean" }, input: {} })).body).toMatchObject({ ok: true });
  expect((await c.view("glean"))?.state).toBe("not_connected");
});

test("choosing an organisation writes its apps' client values, records the choice, and can return to your own apps", async () => {
  const c = await setup();
  const { w } = c;
  const client = (module: string, secret: string) => w.vault.vault.get(`secrets/${module}/${secret}`);
  await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: "owner_email" }, value: "me@eng.acme.test", base: 0 }], "board");
  expect((await c.list()).organisation).toEqual({ chosen: null, suggested: "acme" });
  expect((await c.list()).organisations).toEqual([{ id: "acme", name: "Acme", domains: ["acme.test"], connections: ["vendors", "jira"] }]);

  const choose = (id: string | null) => c.call("POST", "/api/connections/organisation", { input: { id } });
  expect((await choose("nobody")).body).toMatchObject({ code: "not_found" });
  expect((await choose("acme")).body).toEqual({ ok: true, results: [{ module: "vendors", secret: "glean_client_id", ok: true }, { module: "jira", secret: "jira_client_id", ok: true }] });
  expect([client("vendors", "glean_client_id"), client("jira", "jira_client_id")]).toEqual(["acme-glean-public-id", "acme-jira-public-id"]);
  expect((await c.list()).organisation.chosen).toBe("acme");
  // The organisation's Jira app reads only: the tile has nothing to pick, and Connect asks the always scopes whatever was ticked.
  expect((await c.tile("jira"))?.signin).toMatchObject({ readOnly: true });
  expect((await c.tile("glean"))?.signin).toMatchObject({ readOnly: false });
  expect((await c.signIn("jira", { groups: ["write"] })).authorize.searchParams.get("scope")).toBe("read offline_access");

  // Back to your own apps: the organisation's values give way to the owner's own.
  expect((await choose(null)).body).toMatchObject({ ok: true });
  expect([client("vendors", "glean_client_id"), client("jira", "jira_client_id")]).toEqual(["own-glean", "own-jira"]);
  expect((await c.list()).organisation.chosen).toBeNull();
  expect((await c.tile("jira"))?.signin).toMatchObject({ readOnly: false });
});

test("status change reaches every surface", async () => {
  const c = await setup();
  const { w } = c;
  await c.report("glean", { status: "connected", account: "me@x.test" });
  expect((await c.view("glean"))?.state).toBe("connected");
  expect(await c.banner()).toEqual([]);

  const ac = new AbortController();
  const stream = await fetch(`${c.http.url}/api/events`, { headers: { cookie: await c.cookie() }, signal: ac.signal });
  expect(stream.status).toBe(200);
  const s = tap(stream);
  try {
    // The stream has joined once it says where it stands.
    await until("the stream's checkpoint", async () => (s.frames().length > 0 ? true : undefined));
    expect(await c.report("glean", { status: "needs_connect" })).toEqual({ changed: true });
    // A second report of the same state is not a change: no second event.
    expect(await c.report("glean", { status: "needs_connect" })).toEqual({ changed: false });
    expect(await c.report("glean", { status: "needs_connect" })).toEqual({ changed: false });
    const got = await until("the connections event", async () => (s.frames().some((f) => f["event"] === "connections") ? s.frames() : undefined));
    expect(got.filter((f) => f["event"] === "connections")).toHaveLength(1);
    // The frame names the connection and its module.
    expect(JSON.parse(got.find((f) => f["event"] === "connections")?.["data"] ?? "{}")).toEqual({ connection: "glean", module: "vendors" });
    expect(got.filter((f) => f["event"] === "home")).toHaveLength(1);
    // A second account's sign-in is an account event, not a status change: it reaches the page too, naming the account.
    await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: "glean:account:t1", kind: "connection.account", actor: { kind: "system" }, body: { connection: "glean", module: "vendors", account: "work", signedIn: true } }));
    const account = await until("the account event", async () => s.frames().find((f) => f["event"] === "connections" && (f["data"] ?? "").includes("work")));
    expect(JSON.parse(account["data"] ?? "{}")).toEqual({ connection: "glean", module: "vendors", account: "work" });
    // A connection's web hosts ride the board read, so a change refreshes it.
    await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: "glean:hosts:t1", kind: "connection.hosts", actor: { kind: "system" }, body: { connection: "glean", module: "vendors" } }));
    await until("the tasks event", async () => (s.frames().some((f) => f["event"] === "tasks") ? true : undefined));
  } finally {
    s.stop();
    ac.abort();
  }
  expect(await c.view("glean")).toMatchObject({ state: "needs_reconnect", label: "Needs reconnecting", action: { kind: "reconnect" } });
  expect(await c.banner()).toEqual([{ connection: "glean", name: "Glean" }]);
});

test("a module connection checks through its sign-in: never connected is not a problem", async () => {
  const c = await setup();
  expect(await c.ok("POST", "/api/connections/:id/test", { params: { id: "glean" }, input: {} })).toEqual({ state: "checked", status: "needs_connect", problem: null });
  expect((await c.call("POST", "/api/connections/:id/test", { params: { id: "nope" }, input: {} })).status).toBe(404);
});

test("never connected is not a banner", async () => {
  const c = await setup();
  expect(await c.view("glean")).toMatchObject({ state: "not_connected", action: { kind: "connect" } });
  expect(await c.banner()).toEqual([]);
  // Connected once, then explicitly disconnected: forgotten, so not owed either.
  await c.report("glean", { status: "connected" });
  await c.report("glean", { status: "needs_connect", account: null, forget: true });
  expect((await c.view("glean"))?.state).toBe("not_connected");
  expect(await c.banner()).toEqual([]);
});

test("a check that began before a newer connected write never lands signed out or failed", async () => {
  const c = await setup();
  const newer = new Date("2026-12-11T10:00:00.000Z");
  await c.report("glean", { status: "connected", at: newer });
  const stale = newer.getTime() - 1_000;
  expect(await c.report("glean", { status: "needs_connect", observedAt: stale })).toEqual({ changed: false });
  expect(await c.report("glean", { status: "problem", problem: "the health probe failed", observedAt: stale })).toEqual({ changed: false });
  const row = await c.row("glean");
  expect(row).toMatchObject({ status: "connected", problem: null });
  expect(new Date(row.connected_at).getTime()).toBe(newer.getTime());
  expect(new Date(row.last_ok_at).getTime()).toBe(newer.getTime());
  expect(await c.banner()).toEqual([]);
});

test("a successful check that began before a newer failure does not hide it", async () => {
  const c = await setup();
  const older = new Date("2026-12-11T10:00:00.000Z");
  const newer = new Date("2026-12-11T10:00:05.000Z");
  expect(await c.report("glean", { status: "problem", problem: "its health probe failed", observedAt: newer.getTime() })).toMatchObject({ changed: true });
  expect(await c.report("glean", { status: "connected", observedAt: older.getTime() })).toEqual({ changed: false });
  expect(await c.row("glean")).toMatchObject({ status: "problem", problem: "its health probe failed" });
});

test("a problem with no words, such as an error with an empty message, still lands as a problem", async () => {
  const c = await setup();
  await c.report("glean", { status: "connected" });
  expect(await c.report("glean", { status: "problem", problem: "", outage: true })).toMatchObject({ changed: true });
  expect(await c.row("glean")).toMatchObject({ status: "problem", problem: "it failed its last check" });
  await c.report("glean", { status: "connected" });
  await c.report("glean", { status: "problem", problem: null });
  expect(await c.row("glean")).toMatchObject({ status: "problem", problem: "it failed its last check" });
});

test("a connected report from an older observation leaves last_ok_at alone", async () => {
  const c = await setup();
  const newer = new Date("2026-12-11T10:00:00.000Z");
  const older = new Date(newer.getTime() - 5_000);
  await c.report("glean", { status: "connected", at: newer });
  expect(await c.report("glean", { status: "connected", at: older, observedAt: older.getTime() })).toEqual({ changed: false });
  const row = await c.row("glean");
  expect(row.status).toBe("connected");
  expect(new Date(row.last_ok_at).getTime()).toBe(newer.getTime());
});

test("a check that started later is not hidden by an earlier one that finished later", async () => {
  const c = await setup();
  const startA = new Date("2026-12-11T10:00:00.000Z");
  const startB = new Date("2026-12-11T10:00:01.000Z");
  const doneA = new Date("2026-12-11T10:00:05.000Z");
  const doneB = new Date("2026-12-11T10:00:06.000Z");
  // A began first and its success records when it finished; B began after A but answers later. Ordering by A's completion
  // would reject B as older even though it is the newer observation, leaving a connection connected after B failed.
  expect(await c.report("glean", { status: "connected", at: doneA, observedAt: startA.getTime() })).toMatchObject({ changed: true });
  expect(await c.report("glean", { status: "problem", problem: "its health probe failed", at: doneB, observedAt: startB.getTime() })).toMatchObject({ changed: true });
  const row = await c.row("glean");
  expect(row).toMatchObject({ status: "problem", problem: "its health probe failed" });
  expect(new Date(row.last_ok_at).getTime()).toBe(doneA.getTime());
});

test("forget and disabled apply whatever time the observation began", async () => {
  const c = await setup();
  const newer = new Date("2026-12-11T10:00:00.000Z");
  const stale = newer.getTime() - 1_000;
  await c.report("glean", { status: "connected", at: newer });
  expect(await c.report("glean", { status: "needs_connect", account: null, forget: true, observedAt: stale })).toMatchObject({ changed: true });
  expect(await c.row("glean")).toMatchObject({ status: "needs_connect", connected_at: null, last_ok_at: null });
  // A check that began before the disconnect cannot restore it: the row's own timestamps are gone, so the sign-out is the bound.
  expect(await c.report("glean", { status: "connected", observedAt: Date.now() - 1_000 })).toEqual({ changed: false });
  expect(await c.row("glean")).toMatchObject({ status: "needs_connect", connected_at: null, last_ok_at: null });
  await c.report("jira", { status: "connected", at: newer });
  expect(await c.report("jira", { status: "disabled", observedAt: stale })).toMatchObject({ changed: true });
  expect((await c.row("jira")).status).toBe("disabled");
});

test("a stored secret is never returned", async () => {
  const c = await setup();
  expect(await c.call("POST", "/api/secrets", { input: { module: "vendors", secret: "api_token", value: SECRET } })).toEqual({ status: 200, body: { ok: true } });
  expect(c.w.vault.vault.get("secrets/vendors/api_token")).toBe(SECRET);
  const bodies = [JSON.stringify(await c.call("GET", "/api/connections")), JSON.stringify(await c.call("GET", "/api/connections/banner")), JSON.stringify(await c.call("GET", "/api/connections/setup/:module", { params: { module: "vendors" } }))];
  for (const b of bodies) expect(b).not.toContain(SECRET);
});

// What the tile says for a connection's row: its status, when it last worked, what it reported, and what its declaration offers.
const at = new Date("2026-01-01T00:00:00Z");
const changed = "Your Vendor app changed since it was connected: Connect again";
describe("a tile's view", () => {
  const hour = 3_600_000;
  test.each<[string, string, "connected" | "needs_connect" | "problem" | "disabled", Date | null, string | null, { why?: string; action?: Record<string, string> | undefined; [k: string]: unknown }, { outageAgo?: number; appRefused?: true }?]>([
    // A sign-in that stopped fitting says why when it was given a reason, else the plain line; replaced before its first check passed, it still says why.
    ["a stopped sign-in says the reason it was given", "tv", "needs_connect", at, changed, { why: changed }],
    ["a stopped sign-in with no reason says the plain line", "tv", "needs_connect", at, null, { why: "The sign-in stopped working." }],
    ["a sign-in replaced before it ever worked says why", "tv", "needs_connect", null, changed, { state: "not_connected", why: changed }],
    ["never connected is Connect", "tv", "needs_connect", null, null, { state: "not_connected", action: { kind: "connect" } }],
    ["stopped is Reconnect", "tv", "needs_connect", at, null, { state: "needs_reconnect", action: { kind: "reconnect" } }],
    ["a connected sign-in carries Reconnect", "tv", "connected", at, null, { state: "connected", action: { kind: "reconnect", label: "Reconnect" } }],
    ["scope groups read Change access while connected", "glean", "connected", at, null, { action: { label: "Change access" } }],
    ["scope groups read Reconnect once stopped", "glean", "needs_connect", at, null, { action: { label: "Reconnect" } }],
    ["a problem never offers Reconnect", "glean", "problem", at, "x", { action: undefined }],
    ["connected from the start but never checked is not checked yet", "glean", "connected", null, null, { state: "unchecked", label: "Not checked yet" }],
    ["a failure on a sign-in that never worked offers no reconnect", "glean", "problem", null, "x", { action: undefined }],
    ["a failure on a sign-in that worked says Not working, and reconnecting is not the fix", "tv", "problem", at, "x", { state: "problem", label: "Not working", action: undefined }],
    // A vendor that stopped answering is retried by itself: it sits with the working ones for a day, then needs the owner.
    ["an outage under a day is retrying", "glean", "problem", at, "Glean is unavailable", { state: "retrying", label: "Not answering, retrying", action: undefined }, { outageAgo: hour }],
    ["an outage of a day needs the owner", "glean", "problem", at, "Glean is unavailable", { state: "problem", label: "Not answering", action: undefined }, { outageAgo: 24 * hour }],
    // A refused sign-in app is fixed in its settings, with Reconnect beside them; with no setup flow, Reconnect is the way.
    ["a refused sign-in app asks for its settings", "glean", "needs_connect", at, "x", { state: "needs_reconnect", label: "Sign-in app refused", action: { kind: "setup", label: "Fix app settings", href: "#/connections/setup/vendors?flow=glean-app" }, secondary: { kind: "reconnect", label: "Reconnect" } }, { appRefused: true }],
    ["a refused sign-in app with no setup flow reconnects", "tv", "needs_connect", at, "x", { state: "needs_reconnect", label: "Sign-in app refused", action: { kind: "reconnect" } }, { appRefused: true }],
    ["not set up yet asks for setup first", "pasted", "needs_connect", null, null, { state: "not_connected", label: "Not set up", action: { kind: "setup", href: "#/connections/setup/vendors?flow=app" } }],
    ["an optional connection never connected is Optional", "extra", "needs_connect", null, null, { state: "not_connected", label: "Optional", action: { kind: "setup" } }],
    ["an optional connection that lapsed is Optional, not Needs you", "extra", "needs_connect", at, null, { state: "not_connected", label: "Optional", action: { kind: "setup" } }],
    ["an optional connection with a real problem shows it", "extra", "problem", at, "x", { state: "problem" }],
    ["a failure with no sign-in of its own says why and has no reconnect", "inner", "problem", at, "health check answered HTTP 401", { state: "problem", why: "health check answered HTTP 401", action: undefined }],
    ["disabled is disabled", "tv", "disabled", null, null, { state: "disabled" }],
  ])("%s", async (_name, connection, status, lastOkAt, problem, want, cols = {}) => {
    const c = await setup();
    const outage = cols.outageAgo === undefined ? null : new Date(Date.now() - cols.outageAgo);
    await c.w.q("update core.connections set status = $3, problem = $4, last_ok_at = $5, outage_since = $6, app_refused = $7 where workspace_id = $1 and name = $2", [c.w.ws, connection, status, problem, lastOkAt, outage, cols.appRefused === true]);
    const view = await c.view(connection);
    // An expected `action: undefined` means the view carries none.
    const { action, ...rest } = want;
    expect(view).toMatchObject(rest);
    if ("action" in want) expect(view?.action).toEqual(action === undefined ? undefined : expect.objectContaining(action));
  }, 30_000);

  test("the banner names a connection once, for a sign-in the owner can redo from the banner, and skips what has no way back", async () => {
    const c = await setup();
    const row = (name: string, status: string, ok: Date | null, problem: string | null = null) => c.w.q("update core.connections set status = $3, problem = $4, last_ok_at = $5 where workspace_id = $1 and name = $2", [c.w.ws, name, status, problem, ok]);
    await row("glean", "needs_connect", at);
    await row("jira", "problem", at, "x");
    // A device sign-in, an optional extra that lapsed, and a connection never checked are no banner.
    await row("tv", "needs_connect", at);
    await row("extra", "needs_connect", at);
    await row("pasted", "connected", null);
    await row("inner", "problem", at, "x");
    // A problem is never a reconnect (only a refused sign-in is), so it has no banner row either.
    expect(await c.banner()).toEqual([{ connection: "glean", name: "Glean" }]);
  });
});

test("Test reads a device sign-in's own attempt for its account, and the connection itself for the tile", async () => {
  const c = await setup();
  const r = await c.call("POST", "/api/connections/:id/connect", { params: { id: "tv" }, input: { account: "work" } });
  const started = r.body;
  expect(started).toHaveProperty("device");
  const test = (input: Record<string, unknown>) => c.call("POST", "/api/connections/:id/test", { params: { id: "tv" }, input });
  // The vendor has not approved yet: a dialog reads its own account's attempt.
  expect((await test({ account: "work" })).body).toEqual({ state: "pending" });
  // A plain Test (the tile's) reads the connection, never an attempt's failure.
  expect((await test({})).body).toMatchObject({ state: "checked", status: "needs_connect" });
});

test("connect, ingest and setup are the owner's: ingest toggles once, the list carries organisations and model providers, setup flows run", async () => {
  const c = await setup();
  const events = async () => (await c.w.q("select body from events.log where kind = 'connection.status' order by position")).length;
  const before = await events();
  expect((await c.call("POST", "/api/connections/:id/ingest", { params: { id: "glean" }, input: { on: true } })).status).toBe(200);
  expect((await c.call("POST", "/api/connections/:id/ingest", { params: { id: "glean" }, input: { on: true } })).status).toBe(200);
  expect(await events()).toBe(before + 1);
  const list = await c.list();
  expect(list.tiles.find((t) => t.name === "glean")?.bulkIngest).toBe(true);
  expect(list.model.providers.map((p) => p.id)).toEqual(["openrouter", "chatgpt", "claude"]);
  expect(list.model.providers[1]?.terms).toMatch(/own plan/);
  expect(list.tiles.some((t) => t.name === "chatgpt")).toBe(false);

  const flows = await c.call("GET", "/api/connections/setup/:module", { params: { module: "vendors" } });
  expect(flows.body).toMatchObject({ module: "vendors", flows: [{ id: "app" }, { id: "extra" }, { id: "glean-app" }] });
  expect((await c.call("GET", "/api/connections/setup/:module", { params: { module: "zzz" } })).status).toBe(404);
  // A step's text carries the address the sign-in returns to for the host the page was opened by, and what the tab does after Allow.
  const redirect = (flows.body as { redirect: { url: string } }).redirect.url;
  expect(redirect).toEndWith("/callback");
  const text = (flows.body as { flows: { steps: { text: string }[] }[] }).flows[0]?.steps[0]?.text ?? "";
  expect(text).toStartWith(`Redirect \`${redirect}\`, then `);
  expect(text).not.toContain("{callback_note}");
  const ran = await c.call("POST", "/api/connections/setup/:module", { params: { module: "vendors" }, input: { flow: "app", step: "token", input: { value: "Bearer-token-value-0123456789" } } });
  expect(ran.status).toBe(200);
  expect(c.w.vault.vault.get("secrets/vendors/api_token")).toBe("Bearer-token-value-0123456789");
});

test("a suggestion line is dismissed for good, and a module's setup is skipped and taken back", async () => {
  const c = await setup();
  const { w } = c;
  await w.core.store.tx((tx) => reportStatus(tx, w.ws, "glean", { status: "connected", lines: [{ label: "Rate limit", value: "ok", state: "ok" }, { label: "Review as an App", value: "Not set up", state: "warn", hint: "post as its own App", key: "app-review" }] }));
  expect((await c.tile("glean"))?.lines?.map((l) => l.label)).toEqual(["Rate limit", "Review as an App"]);
  expect((await c.call("POST", "/api/connections/:id/dismiss", { params: { id: "nope" }, input: { key: "app-review" } })).status).toBe(404);
  expect((await c.call("POST", "/api/connections/:id/dismiss", { params: { id: "glean" }, input: { key: "app-review" } })).status).toBe(200);
  // The row stays for the next report, which raises the same line again: it stays dismissed.
  await w.core.store.tx((tx) => reportStatus(tx, w.ws, "glean", { status: "connected", lines: [{ label: "Review as an App", value: "Not set up", state: "warn", key: "app-review" }] }));
  expect((await c.tile("glean"))?.lines).toEqual([]);
  // A dismissed need that clears and comes back raises no new notice for the owner.
  const notices = async () => Number((await w.q("select count(*)::int as n from events.log where source = 'connections' and source_id like $1", ["need:glean:app-review:%"]))[0]?.n);
  const need = (on: boolean) => w.core.store.tx((tx) => reportNeed(tx, w.ws, "glean", "app-review", on ? { label: "Review as an App", value: "Not set up" } : null));
  await need(false);
  await need(true);
  expect(await notices()).toBe(0);

  expect((await c.tile("pasted"))?.setup).toEqual({ flow: "app", done: false, skipped: false });
  expect((await c.call("POST", "/api/connections/setup/:module/skip", { params: { module: "zzz" }, input: {} })).status).toBe(404);
  expect((await c.call("POST", "/api/connections/setup/:module/skip", { params: { module: "vendors" }, input: {} })).status).toBe(200);
  expect((await c.tile("pasted"))?.setup).toEqual({ flow: "app", done: false, skipped: true });
  expect((await c.call("POST", "/api/connections/setup/:module/skip", { params: { module: "vendors" }, input: { skipped: false } })).status).toBe(200);
  expect((await c.tile("pasted"))?.setup?.skipped).toBe(false);
});

test("the list holds only connections a person can act on, each with its own name, a reason and an action", async () => {
  const c = await setup();
  const { tiles } = await c.list();
  const names = tiles.map((t) => t.name);
  // A module's own connection has no tile while it works.
  expect(names).not.toContain("inner");
  expect(names.sort()).toEqual(["extra", "glean", "jira", "pasted", "tv"]);
  expect(new Set(tiles.map((t) => t.title)).size).toBe(tiles.length);
  for (const t of tiles) expect({ name: t.name, action: t.view.action ? "set" : "missing" }).toEqual({ name: t.name, action: "set" });
  // A pasted-credential connection has a Set up tile whose flow is the module's and pastes that connection's secret.
  for (const [name, flow] of [["pasted", "app"], ["extra", "extra"]] as const) {
    const t = tiles.find((x) => x.name === name);
    expect(t?.setup).toEqual({ flow, done: false, skipped: false });
    expect(t?.view).toMatchObject({ state: "not_connected", action: { kind: "setup", href: `#/connections/setup/vendors?flow=${flow}` } });
  }
  // An internal connection shows, under its module's title, once it has a problem the owner should hear of.
  await c.report("inner", { status: "problem", problem: "the worker stopped answering" });
  expect((await c.list()).tiles.find((t) => t.name === "inner")?.view).toMatchObject({ state: "problem", why: "the worker stopped answering" });
  // A row no manifest declares (an owner-added or leftover connection) stays listed.
  await c.w.db.owner.tx((tx) => tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'owner_added', 'vendors', '{\"kind\":\"http\"}', 'needs_connect')", [c.w.ws]));
  expect((await c.list()).tiles.map((t) => t.name)).toContain("owner_added");
});

// --- ChatGPT and Claude plan sign-in, against fakes ---
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (account: string, sub: string, exp: number, email?: string) =>
  `${b64({ alg: "none" })}.${b64({ sub, exp, ...(email ? { email } : {}), "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_plan_type: "plus" } })}.sig`;
const ISSUER = "http://issuer.test";

function vault(init: Record<string, string> = {}) {
  const v = new Map(Object.entries(init));
  return { secret: (n: string) => v.get(n) || undefined, saveSecret: (n: string, x: string) => void v.set(n, x), v };
}

// Reads the child's stdin lines and answers like `claude auth login`, `auth status`, `auth logout`.
const script = (body: string) => ["-e", body];
const LOGIN = `console.log("Open https://claude.ai/oauth/authorize?code=true to sign in"); let b=""; process.stdin.on("data",d=>{b+=d; if(b.includes("\\n")){ if(b.trim()==="GOODCODE12"){process.exit(0)} console.error("Invalid code. It wasn't accepted"); process.exit(1)}});`;
const STATUS = `console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",email:"me@x.test",subscriptionType:"max"}))`;
function claudeBox(o: { probes?: number } = {}) {
  const probes = fakeBox(Array.from({ length: o.probes ?? 4 }, () => ({ lines: success({ result: "ok" }) })));
  const runs: ClaudeRun[] = [];
  return {
    runs,
    spawn(run: ClaudeRun): ChildProcessWithoutNullStreams {
      runs.push(run);
      if (run.op === "login") return spawn(process.execPath, script(LOGIN), { stdio: "pipe" });
      if (run.op === "status") return spawn(process.execPath, script(STATUS), { stdio: "pipe" });
      if (run.op === "logout") return spawn(process.execPath, script("process.exit(0)"), { stdio: "pipe" });
      return probes.spawn(run);
    },
  };
}

async function providers(o: { box?: ReturnType<typeof claudeBox> } = {}) {
  const codex = fakeServer({ prefix: "/backend-api/codex", models: { models: [{ slug: "gpt-6-luna", priority: 1 }] } });
  const clock = { t: Date.now() };
  const polls = { n: 0, refreshes: 0 };
  let refresh: "ok" | "revoked" = "ok";
  let hold: Promise<void> | undefined;
  const issuer = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin !== ISSUER) return fetch(input, init);
      const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init?.body ? JSON.parse(String(init.body)) : {};
      const exp = Math.floor(clock.t / 1000) + 3600;
      switch (url.pathname) {
        case "/api/accounts/deviceauth/usercode":
          polls.n = 0;
          return Response.json({ user_code: "ABCD-1234", device_auth_id: "dev-1", interval: 3 });
        case "/api/accounts/deviceauth/token":
          return ++polls.n < 2 ? new Response("", { status: 403 }) : Response.json({ authorization_code: "ac", code_verifier: "cv" });
        case "/oauth/token":
          if (body["grant_type"] === "refresh_token") (polls.refreshes++, await hold);
          if (body["grant_type"] === "refresh_token") return refresh === "revoked" ? Response.json({ error: "invalid_grant" }, { status: 400 }) : Response.json({ access_token: jwt("acct-1", "user-1", exp + 3600, "me@x.test"), refresh_token: "rt-2" });
          return Response.json({ access_token: jwt("acct-1", "user-1", exp), refresh_token: "rt-1", id_token: jwt("acct-1", "user-1", exp, "me@x.test") });
        default:
          return new Response("", { status: 404 });
      }
    },
    { preconnect: () => undefined },
  );
  const creds = vault();
  const box = o.box ?? claudeBox();
  const signin = (extra: Partial<Parameters<typeof providerSignin>[0]> = {}) => (store: Store): ProviderSignin =>
    providerSignin({ store, report: statusWriter(store, () => clock.t), credentials: creds, now: () => clock.t, log: () => undefined, fetch: issuer, issuer: ISSUER, apiBase: codex.url, claude: { spawn: box.spawn, urlWaitMs: 3_000, exitWaitMs: 5_000 }, ...extra });
  stop.push(() => codex.stop());
  return { codex, clock, creds, box, signin, polls, revoke: (until?: Promise<void>) => void ((refresh = "revoked"), (hold = until)), issuer };
}


const providerView = async (c: Ctx, id: string) => (await c.list()).model.providers.find((x) => x.id === id);

describe("model provider sign-in", () => {
  test("ChatGPT signs in with a device code, lapses to reconnect, reconnects and disconnects", async () => {
    const p = await providers();
    const c = await setup({ provider: p.signin() });
    const connect = () => c.call("POST", "/api/connections/:id/connect", { params: { id: "chatgpt" }, input: {} });
    const check = () => c.call("POST", "/api/connections/:id/test", { params: { id: "chatgpt" }, input: {} });

    expect((await connect()).body).toMatchObject({ device: { code: "ABCD-1234", verifyUrl: `${ISSUER}/codex/device` } });
    expect((await providerView(c, "chatgpt"))?.view.state).toBe("not_connected");
    // The vendor hasn't approved yet; its interval holds however often the page asks.
    expect((await check()).body).toEqual({ state: "pending" });
    expect((await check()).body).toEqual({ state: "pending" });
    p.clock.t += 4_000;
    expect(await check()).toEqual({ status: 200, body: { state: "connected", account: "me@x.test" } });
    const saved = p.creds.v.get("chatgpt_tokens") ?? "";
    expect(saved).toContain("rt-1");
    expect(p.codex.requests.filter((r) => r.path === "/responses")).toHaveLength(1);
    expect(await providerView(c, "chatgpt")).toMatchObject({ account: "me@x.test", view: { state: "connected" } });
    // The install's first working model is the one it runs on: nothing left to choose.
    expect((await c.list()).model.active).toBe("chatgpt");

    // The access token ends and its refresh is refused: the login reads as needing a reconnect, and the banner stays off
    // the Connections door (it names outside systems only).
    p.clock.t += 2 * 3_600_000;
    p.revoke();
    expect((await check()).status).toBe(422);
    expect(await providerView(c, "chatgpt")).toMatchObject({ view: { state: "needs_reconnect", action: { kind: "reconnect" } } });

    // A check that began before a newer sign-in finished never lands over it.
    await p.creds.saveSecret("chatgpt_tokens", saved);
    let release!: () => void;
    p.revoke(new Promise<void>((resolve) => (release = resolve)));
    const before = p.polls.refreshes;
    const older = check();
    await until("the older check reached the vendor", async () => p.polls.refreshes > before);
    p.clock.t += 1_000;
    await c.w.core.store.tx((tx) => reportStatus(tx, c.w.ws, "chatgpt", { status: "connected", account: "me@x.test", at: new Date(p.clock.t) }));
    release();
    expect((await older).status).toBe(422);
    expect(await providerView(c, "chatgpt")).toMatchObject({ view: { state: "connected" } });

    // Reconnect is the same connect again, and a new login replaces the saved one.
    expect((await connect()).body).toHaveProperty("device");
    p.clock.t += 4_000;
    expect((await check()).body).toEqual({ state: "pending" });
    p.clock.t += 4_000;
    expect((await check()).body).toMatchObject({ state: "connected" });
    expect(await providerView(c, "chatgpt")).toMatchObject({ view: { state: "connected" } });

    expect((await c.call("POST", "/api/connections/:id/disconnect", { params: { id: "chatgpt" }, input: {} })).body).toEqual({ ok: true });
    expect(p.creds.secret("chatgpt_tokens")).toBeUndefined();
    expect(await providerView(c, "chatgpt")).toMatchObject({ account: null, view: { state: "not_connected" } });
  });

  test("a sign-in leaves the chosen provider alone once that one has worked, even while it is down", async () => {
    const p = await providers();
    const c = await setup({ provider: p.signin() });
    await c.report("openrouter", { status: "connected" });
    await c.report("openrouter", { status: "problem", problem: "OpenRouter couldn't be reached" });
    await c.call("POST", "/api/connections/:id/connect", { params: { id: "claude" }, input: {} });
    expect((await c.call("POST", "/api/connections/:id/test", { params: { id: "claude" }, input: { code: "GOODCODE12" } })).body).toMatchObject({ state: "connected" });
    expect((await c.list()).model.active).toBe("openrouter");
  });

  test("Claude signs in through the box, keeps only the account address, and refuses a wrong code", async () => {
    const p = await providers();
    const c = await setup({ provider: p.signin() });
    const connect = () => c.call("POST", "/api/connections/:id/connect", { params: { id: "claude" }, input: {} });
    const check = (code?: string) => c.call("POST", "/api/connections/:id/test", { params: { id: "claude" }, input: code ? { code } : {} });

    expect((await connect()).body).toEqual({ url: "https://claude.ai/oauth/authorize?code=true", paste: "code" });
    const wrong = await check("BADCODE123");
    expect(wrong.status).toBe(422);
    expect(JSON.stringify(wrong.body)).toMatch(/didn.t accept that code/);
    expect(await providerView(c, "claude")).toMatchObject({ view: { state: "not_connected" } });

    expect((await connect()).body).toHaveProperty("url");
    expect(await check("GOODCODE12")).toEqual({ status: 200, body: { state: "connected", account: "me@x.test" } });
    expect(p.creds.v.get("claude_account")).toBe("me@x.test");
    expect([...p.creds.v.keys()]).toEqual(["claude_account"]);
    expect(await providerView(c, "claude")).toMatchObject({ account: "me@x.test", view: { state: "connected" } });

    // A reconnect after a lost login with nothing pasted checks what the box holds.
    expect((await check()).body).toMatchObject({ state: "connected" });
    expect((await c.call("POST", "/api/connections/:id/disconnect", { params: { id: "claude" }, input: {} })).body).toEqual({ ok: true });
    expect(p.box.runs.some((r) => r.op === "logout")).toBe(true);
    expect(await providerView(c, "claude")).toMatchObject({ view: { state: "not_connected" } });
  });

  test("the OpenRouter key check reports through the same record", async () => {
    let answer: true | { kind: "auth" | "transient"; message: string } = true;
    const p = await providers();
    const c = await setup({ provider: p.signin({ keys: { openrouter: { secret: "openrouter_key", check: async () => answer } } }) });
    const check = () => c.call("POST", "/api/connections/:id/test", { params: { id: "openrouter" }, input: {} });
    expect((await check()).body).toEqual({ state: "connected" });
    answer = { kind: "transient", message: "OpenRouter answered 503" };
    expect((await check()).status).toBe(422);
    expect(await providerView(c, "openrouter")).toMatchObject({ view: { state: "problem", why: "OpenRouter answered 503" } });
    answer = { kind: "auth", message: "the key was rejected" };
    await check();
    expect((await providerView(c, "openrouter"))?.view.state).toBe("needs_reconnect");
    // The key the vendor refused once and takes again is back with nobody pressing Test, and with no paid call.
    let accepts = false;
    const auto = p.signin({ keys: { openrouter: { secret: "openrouter_key", check: async () => Promise.reject(new Error("a paid call")), accepts: async () => accepts } } })(c.w.core.store);
    await p.creds.saveSecret("openrouter_key", "sk-saved");
    const now = Date.now();
    const state = async (at: number) => (await auto.recheck(c.w.ws, "openrouter", at), (await providerView(c, "openrouter"))?.view.state);
    expect(await state(now)).toBe("needs_reconnect");
    accepts = true;
    expect(await state(now + 30_000)).toBe("needs_reconnect");
    expect(await state(now + 61_000)).toBe("connected");
    // Back once, its next refusal is looked at again at once.
    await c.report("openrouter", { status: "needs_connect" });
    p.clock.t = Date.now() + 1_000;
    expect(await state(now + 62_000)).toBe("connected");
  });

  test("a pasted provider key is saved where the provider reads it, checked, and never echoed", async () => {
    const p = await providers();
    // The candidate is checked on its own, before it is saved.
    const verdict = (k: string | undefined): true | { kind: "auth" | "quota"; message: string } => (k === "sk-good" ? true : k === "sk-broke" ? { kind: "quota", message: "the key has no credit" } : { kind: "auth", message: "rejected" });
    const c = await setup({ provider: p.signin({ keys: { openrouter: { secret: "openrouter_key", check: async (key) => verdict(key) } } }) });
    const put = (key: string, id = "openrouter") => c.call("POST", "/api/models/providers/:id/key", { params: { id }, input: { key } });
    expect(await providerView(c, "openrouter")).toMatchObject({ key: true });
    expect(await providerView(c, "chatgpt")).toMatchObject({ key: false });

    // A refused key is never kept, and the answer never carries it.
    const bad = await put("sk-wrong");
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).not.toContain("sk-wrong");
    expect(p.creds.v.get("openrouter_key") ?? "").toBe("");
    // One without credit is kept, so the next check needs no paste, and the tile says why.
    expect((await put("sk-broke")).status).toBe(422);
    expect(p.creds.v.get("openrouter_key")).toBe("sk-broke");
    expect(await providerView(c, "openrouter")).toMatchObject({ view: { state: "problem", why: "the key has no credit" } });

    const ok = await put("sk-good");
    expect(ok).toEqual({ status: 200, body: { state: "connected" } });
    expect(await providerView(c, "openrouter")).toMatchObject({ view: { state: "connected" } });
    // A working key stays until its replacement works.
    expect((await put("sk-broke")).status).toBe(422);
    expect(p.creds.v.get("openrouter_key")).toBe("sk-good");
    expect((await put("sk-wrong")).status).toBe(422);
    expect(p.creds.v.get("openrouter_key")).toBe("sk-good");
    expect(await providerView(c, "openrouter")).toMatchObject({ view: { state: "connected" } });

    // A provider that signs in another way takes no key.
    expect((await put("sk-good", "chatgpt")).body).toMatchObject({ code: "no_key" });
  });

  test("switching provider: a disconnected one is refused, a connected one is chosen", async () => {
    const p = await providers();
    const c = await setup({ provider: p.signin() });
    const { w } = c;
    const subject = Subject.parse({ kind: "setting", key: "model_provider" });
    const choose = async (value: string, base: number) => w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value, base }], "board");
    const rev = async () => (await w.q("select rev from core.subject_revs where workspace_id = $1 and subject_key = 'setting:model_provider'", [w.ws]))[0]?.rev ?? 0;

    expect(await choose("chatgpt", await rev())).toMatchObject({ kind: "refused", code: "not_connected" });
    expect(await choose("claude", await rev())).toMatchObject({ kind: "refused", code: "not_connected" });

    await c.call("POST", "/api/connections/:id/connect", { params: { id: "chatgpt" }, input: {} });
    for (let i = 0; i < 2; i++) {
      p.clock.t += 4_000;
      await c.call("POST", "/api/connections/:id/test", { params: { id: "chatgpt" }, input: {} });
    }
    expect(await providerView(c, "chatgpt")).toMatchObject({ view: { state: "connected" } });
    expect(await choose("chatgpt", await rev())).not.toMatchObject({ kind: "refused" });
    expect(z.string().parse((await w.core.settings.read(w.ws, [subject]))[0]?.value)).toBe("chatgpt");
  });
});

test("a connection's setup flow follows the setting that changes how it connects", () => {
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(new URL("../../modules/slack/manifest.yaml", import.meta.url), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const modules = [{ name: "slack", manifest: parsed.manifest }];
  const at = (mode: string) => (module: string, key: string) => (module === "slack" && key === "slack_events" ? mode : undefined);
  const bot = (mode: string) => declsOf(modules, undefined, at(mode)).find((d) => d.name === "slack_bot");
  // Socket Mode's app-level token and the Events API's URLs are two ways to connect Slack, each with the bot.
  expect(bot("socket")?.setup?.flow).toBe("slack");
  expect(bot("http")?.setup?.flow).toBe("slack-http");
});
