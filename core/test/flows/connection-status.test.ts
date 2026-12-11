import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import {
  boardEventOf,
  bannerRows,
  Connections,
  SigninRoutes,
  connectionRoutes,
  connectionStatusPort,
  connectionView,
  isRefusal,
  providerSignin,
  refusalBody,
  startHub,
  statusOf,
  type ConnectionDecl,
  type ProviderSignin,
  type Route,
  type SetupPort,
  type StatusPort,
} from "../../src/board/index.ts";
import { append } from "../../src/events/index.ts";
import { declsOf } from "../../src/board/index.ts";
import { refuse, type UserId } from "../../src/kinds/index.ts";
import { reportNeed, reportStatus, type Signin } from "../../src/modhost/index.ts";
import { createChatGPT, createClaude, createModels, createOpenRouter, type Provider } from "../../src/models/index.ts";
import { NO_MODULES, Subject } from "../../src/settings/index.ts";
import { world } from "../fixture.ts";
import type { ClaudeRun } from "../../launcher/protocol.ts";
import { fakeBox, success } from "../fake-claude-box.ts";
import { fakeServer, listed } from "../fake-openrouter.ts";
import { until } from "../until.ts";

let stop: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stop) await s();
  stop = [];
});

const SECRET = "planted value NEVER RETURNED";
const orgs = [
  { id: "acme", name: "Acme", domains: ["acme.test"], clients: [{ module: "glean", secret: "glean_client_id", value: "acme-glean-public-id" }, { module: "jira", secret: "jira_client_id", value: "acme-jira-public-id" }] },
  { id: "broken", name: "Broken", domains: [], clients: [{ module: "glean", secret: "glean_client_id", value: "fine" }, { module: "jira", secret: "jira_client_id", value: "refused" }] },
];
const glean: ConnectionDecl = {
  name: "glean",
  module: "glean",
  title: "Glean",
  kind: "connection",
  signin: { id: "glean", label: "Glean", callbackPath: "/callback", mode: "redirect", route: { via: "callback", origin: "https://board.test", why: "the board's own address" } },
};
const jira: ConnectionDecl = { name: "jira", module: "jira", title: "Jira", kind: "connection", signin: { id: "jira", label: "Jira", callbackPath: "/jira/callback", mode: "redirect", route: { via: "loopback", origin: "http://localhost:3121", why: "an ssh tunnel" } } };

async function setup(decls: ConnectionDecl[] = [glean, jira], o: { provider?: (w: Awaited<ReturnType<typeof world>>) => ProviderSignin; setup?: SetupPort; access?: Record<string, Awaited<ReturnType<Signin["access"]>>> } = {}) {
  const shared: { set: { module: string; secret: string; value: string }[]; unset: { module: string; secret: string }[] }[] = [];
  const w = await world({
    settings: {
      ...NO_MODULES,
      organisations: () => orgs,
      shareSecrets: async (set, unset) => (set.some((c) => c.value === "refused") ? { kind: "refused", code: "invalid", why: "jira_client_id is not a client id" } : (shared.push({ set, unset }), { ok: true })),
    },
  });
  const status: StatusPort = connectionStatusPort(w.core.store, w.core.settings);
  const saved: { module: string; secret: string; value: string }[] = [];
  const signin = fakeSignin(o.access);
  const names = new Set(decls.map((d) => d.module).concat("models"));
  await w.db.owner.tx(async (tx) => {
    for (const m of names) await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'd', 'loaded') on conflict do nothing", [w.ws, m]);
    for (const d of decls) await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $3, '{\"kind\":\"http\"}', 'needs_connect')", [w.ws, d.name, d.module]);
    for (const p of ["openrouter", "chatgpt", "claude"]) await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, 'models', '{\"kind\":\"http\"}', 'needs_connect')", [w.ws, p]);
  });
  const routes = connectionRoutes({
    store: w.core.store,
    settings: { read: (ws, s) => w.core.settings.read(ws, s), checkSecret: async (_ws, s) => (s.value === "refused" ? { kind: "refused", code: "invalid", why: `${s.name} is not a client id` } : undefined), ownerSave: (...a) => w.core.settings.ownerSave(...a) },
    signin: signin.port,
    connections: { decls: () => decls, organisations: () => orgs },
    providers: [
      { id: "openrouter", label: "OpenRouter", terms: "Zero data retention applies.", key: true },
      { id: "chatgpt", label: "ChatGPT", terms: "Runs under your own plan's terms." },
      { id: "claude", label: "Claude", terms: "Runs under your own plan's terms." },
    ],
    secrets: { save: async (_ws, module, secret, value) => (value === "refused" ? { kind: "refused", code: "invalid", why: `${secret} is not a client id` } : (saved.push({ module, secret, value }), { ok: true })) },
    setup: o.setup ?? { flows: (_ws, module) => (module === "glean" ? [{ id: "app", label: "App", steps: [{ id: "id", kind: "paste", secret: "client_id" }] }] : undefined), run: async () => ({ ok: true, value: { done: true } }) },
    ...(o.provider ? { provider: o.provider(w) } : {}),
  });
  const find = (method: string, path: string): Route => {
    const r = routes.find((x) => x.method === method && x.path === path);
    if (!r) throw new Error(`no route ${method} ${path}`);
    return r;
  };
  async function call(method: "GET" | "POST", path: string, c: { input?: unknown; params?: Record<string, string>; user?: UserId | null } = {}) {
    const r = find(method, path);
    const user = c.user === null ? undefined : (c.user ?? w.ownerId);
    const out = await r.handle({ ws: w.ws, ...(user ? { user } : {}), via: "board", input: c.input ?? {}, params: c.params ?? {}, req: new Request("http://board.test/") });
    if (isRefusal(out)) return { status: statusOf(out.code), body: refusalBody(out) };
    return { status: 200, body: r.output.parse(JSON.parse(JSON.stringify(out))) };
  }
  const report = (name: string, s: Parameters<typeof reportStatus>[3]) => w.core.store.tx((tx) => reportStatus(tx, w.ws, name, s));
  stop.push(() => w.close());
  return { w, routes, find, call, report, saved, shared, signin, status };
}
// 3a's sign-in, faked: it records each call and answers as a redirect sign-in would.
function fakeSignin(overrides: Record<string, Awaited<ReturnType<Signin["access"]>>> = {}) {
  const calls: string[] = [];
  const none = async () => refuse("not_wired", "no pairing here");
  const device: { attempt?: Awaited<ReturnType<Signin["device"]>>; asked?: string | undefined } = {};
  const port: Pick<Signin, "start" | "callback" | "check" | "device" | "status" | "disconnect" | "pairStatus" | "submit" | "cancel" | "access" | "primary"> = {
    // The organisation's read-only app is Jira's client here, and glean's grant already holds the `write` group.
    access: async (connection) => overrides[connection] ?? (connection === "jira" ? { readOnly: true } : connection === "glean" ? { readOnly: false, granted: { default: ["write"], work: [] }, defaultAccount: "default" } : { readOnly: false }),
    // As 3a's status for a request to `host`: the board's own callback from the board's host, the loopback address from any other.
    async status(connection, host) {
      const board = host === "board.test";
      return { status: "needs_connect", problem: null, accounts: [], signin: { id: connection, callback_path: `/${connection}/callback`, via: board ? "callback" : "loopback", redirect: `${board ? "https://board.test" : "http://localhost:3121"}/${connection}/callback` } };
    },
    device: async (_c, account) => ((device.asked = account), device.attempt),
    pairStatus: none,
    submit: none,
    cancel: none,
    async start(connection, o) {
      calls.push(`start:${connection}:${o.host}:${o.returnTo ?? ""}${o.account ? `:account=${o.account}` : ""}${o.groups ? `:groups=${o.groups.join(",")}` : ""}${o.paste ? ":paste" : ""}`);
      if (o.paste) return { url: `https://vendor.test/authorize?c=${connection}`, route: { via: "loopback", origin: "http://127.0.0.1:1455", why: "pasted back" } };
      return { url: `https://vendor.test/authorize?c=${connection}`, route: { via: "callback", origin: "https://board.test", why: "the board's own address" } };
    },
    async callback(path, query, connection) {
      calls.push(`callback:${path}:${query.get("state") ?? ""}:${connection ?? ""}`);
      return query.get("state") === "good" ? { ok: true, connection: connection ?? "", account: "work" } : { kind: "refused", code: "expired", why: "this sign-in link expired or was already used" };
    },
    async check(connection) {
      calls.push(`check:${connection}`);
      return { ok: false, problem: `${connection} is not connected`, fix: "connect it" };
    },
    async disconnect(connection, account) {
      calls.push(`disconnect:${connection}:${account ?? "default"}`);
      return { ok: true };
    },
    async primary(connection, account) {
      calls.push(`primary:${connection}:${account}`);
      return { ok: true };
    },
  };
  return { port, calls, device };
}

const listed_ = async (c: Awaited<ReturnType<typeof setup>>) => Connections.parse((await c.call("GET", "/api/connections")).body);
const view = async (c: Awaited<ReturnType<typeof setup>>, name: string) => {
  const r = await listed_(c);
  return [...r.tiles, ...r.added].find((t) => t.name === name)?.view;
};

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
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'glean', 'search', 'read'), ($1, 'glean', 'post', 'write')", [w.ws]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'glean', 'search'), ($1, $3, 'glean', 'search'), ($1, $3, 'glean', 'post')", [w.ws, rhea, ada]);
  const tiles = (await listed_(c)).tiles;
  expect(tiles.find((t) => t.name === "glean")?.usedBy).toEqual([
    { agent: { key: "engineer", name: "Ada" }, writes: true },
    { agent: { key: "researcher", name: "Rhea" }, writes: false },
  ]);
  expect(tiles.find((t) => t.name === "jira")?.usedBy).toEqual([]);
});

test("a tile says when the organisation's read-only app is the client, so the picker has nothing to ask, and starts the picker from what the grant holds", async () => {
  const group = { id: "write", label: "Change things as you", scopes: ["post"], on: false };
  const c = await setup([{ ...glean, signin: { ...glean.signin!, groups: [group], offer: true } }, { ...jira, signin: { ...jira.signin!, groups: [group], offer: true } }]);
  const tiles = (await listed_(c)).tiles;
  // Glean's grant holds the group already, so the picker starts ticked; Jira's organisation app is read only: nothing to pick, a plain Reconnect.
  expect(tiles.find((t) => t.name === "glean")?.signin).toMatchObject({ readOnly: false, groups: [{ ...group, on: true }], granted: { default: ["write"], work: [] } });
  expect(tiles.find((t) => t.name === "jira")?.signin).toMatchObject({ readOnly: true });
});

test("a Jira-shaped manifest whose write group is recommended reaches the tile ticked, and Connect with no group asks the always scopes only", async () => {
  const write = { id: "write", label: "Change Jira issues and Confluence pages as you", scopes: ["write:jira:agent-interface", "write:confluence:agent-interface"], on: true };
  const jiraWrite: ConnectionDecl = { ...jira, signin: { ...jira.signin!, groups: [write], offer: true } };
  // No read-only organisation app here: Jira is the owner's own app and offers the write group.
  const c = await setup([glean, jiraWrite], { access: { jira: { readOnly: false } } });
  // The manifest's recommended group is ticked on the tile, so the picker starts with writes on and the owner can untick them.
  expect((await listed_(c)).tiles.find((t) => t.name === "jira")?.signin).toMatchObject({ readOnly: false, groups: [write] });
  // A Connect that names no group never asks a write: the kernel gets `groups: []` and starts with the always scopes only.
  const started = await c.call("POST", "/api/connections/:id/connect", { params: { id: "jira" }, input: { groups: [], returnTo: "/#/connections" } });
  expect(started.body).toEqual({ url: "https://vendor.test/authorize?c=jira" });
  expect(c.signin.calls.at(-1)).toBe("start:jira:board.test:/#/connections:groups=");
});

test("a Reconnect starts the picker from the saved grant: a read-only grant leaves the recommended write group unticked", async () => {
  const write = { id: "write", label: "Change Jira issues and Confluence pages as you", scopes: ["write:jira:agent-interface", "write:confluence:agent-interface"], on: true };
  const jiraReadOnly = { ...jira, signin: { ...jira.signin!, groups: [write], offer: true } };
  // The account's grant records only the always scopes, so no optional group is ticked: nothing is added that it doesn't hold.
  const c = await setup([jiraReadOnly], { access: { jira: { readOnly: false, granted: { default: [] }, defaultAccount: "default" } } });
  expect((await listed_(c)).tiles.find((t) => t.name === "jira")?.signin).toMatchObject({ readOnly: false, granted: { default: [] }, groups: [{ ...write, on: false }] });
  const started = await c.call("POST", "/api/connections/:id/connect", { params: { id: "jira" }, input: { groups: [], returnTo: "/#/connections" } });
  expect(started.body).toEqual({ url: "https://vendor.test/authorize?c=jira" });
  expect(c.signin.calls.at(-1)).toBe("start:jira:board.test:/#/connections:groups=");
});

test("a saved account whose grant records no scopes starts with nothing ticked, never the newly recommended writes", async () => {
  const write = { id: "write", label: "Change Jira issues and Confluence pages as you", scopes: ["write:jira:agent-interface", "write:confluence:agent-interface"], on: true };
  const jiraWrite = { ...jira, signin: { ...jira.signin!, groups: [write], offer: true } };
  // The token records no `scope`, so `access` reports the account without a `granted` entry: it is not a first connect, and
  // nothing is known to be held.
  const c = await setup([jiraWrite], { access: { jira: { readOnly: false, defaultAccount: "default" } } });
  const tile = (await listed_(c)).tiles.find((t) => t.name === "jira");
  expect(tile?.signin).toMatchObject({ readOnly: false, groups: [{ ...write, on: false }] });
});

test("reconnecting an account that holds the write group starts the picker ticked from that account's own grant", async () => {
  const write = { id: "write", label: "Change Jira issues and Confluence pages as you", scopes: ["write:jira:agent-interface", "write:confluence:agent-interface"], on: true };
  const jiraMany = { ...jira, many: true, signin: { ...jira.signin!, groups: [write], offer: true } };
  const c = await setup([jiraMany], { access: { jira: { readOnly: false, granted: { one: [], work: ["write"] }, defaultAccount: "one", accounts: ["one", "work"] } } });
  const tile = (await listed_(c)).tiles.find((t) => t.name === "jira");
  expect(tile?.signin).toMatchObject({ granted: { one: [], work: ["write"] }, groups: [{ ...write, on: false }] });
  const reconnected = await c.call("POST", "/api/connections/:id/connect", { params: { id: "jira" }, input: { account: "work", groups: ["write"], returnTo: "/#/connections" } });
  expect(reconnected.body).toEqual({ url: "https://vendor.test/authorize?c=jira" });
  expect(c.signin.calls.at(-1)).toBe("start:jira:board.test:/#/connections:account=work:groups=write");
});

test("Connect passes the chosen scope groups, another account and the paste way; Test finishes a pasted sign-in", async () => {
  const many: ConnectionDecl = { ...glean, many: true, signin: { ...glean.signin!, groups: [{ id: "write", label: "Change things as you", scopes: ["post"], on: false }, { id: "admin", label: "Administer", scopes: ["root"], on: true }], offer: true } };
  const c = await setup([many, jira]);
  const tile = (await listed_(c)).tiles.find((t) => t.name === "glean");
  // Glean's grant holds `write` only, so that is what the picker starts from, whatever the manifest recommends.
  expect(tile?.signin).toEqual({ id: "glean", mode: "redirect", offer: true, phone: false, groups: [{ id: "write", label: "Change things as you", scopes: ["post"], on: true }, { id: "admin", label: "Administer", scopes: ["root"], on: false }], granted: { default: ["write"], work: [] }, readOnly: false, many: true });
  expect((await listed_(c)).tiles.find((t) => t.name === "jira")?.signin).toMatchObject({ groups: [], readOnly: false, many: false });

  const started = await c.call("POST", "/api/connections/:id/connect", { params: { id: "glean" }, input: { account: "work", groups: ["write"], returnTo: "/#/connections" } });
  expect(started.body).toEqual({ url: "https://vendor.test/authorize?c=glean" });
  const pasted = await c.call("POST", "/api/connections/:id/connect", { params: { id: "glean" }, input: { paste: true } });
  expect(pasted.body).toEqual({ url: "https://vendor.test/authorize?c=glean", paste: "url" });
  expect(c.signin.calls).toEqual(["start:glean:board.test:/#/connections:account=work:groups=write", "start:glean:board.test:/:paste"]);

  const test = (url: string) => c.call("POST", "/api/connections/:id/test", { params: { id: "glean" }, input: { url } });
  expect(await test("http://127.0.0.1:1455/callback?state=good&code=c")).toEqual({ status: 200, body: { state: "connected", account: "work" } });
  expect(c.signin.calls.at(-1)).toBe("callback:/callback:good:glean");
  expect((await test("http://127.0.0.1:1455/callback?state=old&code=c")).body).toMatchObject({ code: "expired" });
  expect((await test("not an address")).body).toMatchObject({ code: "invalid" });

  expect((await c.call("POST", "/api/connections/:id/disconnect", { params: { id: "glean" }, input: { account: "work" } })).body).toEqual({ ok: true });
  expect((await c.call("POST", "/api/connections/:id/disconnect", { params: { id: "glean" }, input: {} })).body).toEqual({ ok: true });
  expect(c.signin.calls.slice(-2)).toEqual(["disconnect:glean:work", "disconnect:glean:default"]);
});

test("choosing an organisation writes its apps' client values, records the choice, and can return to your own apps", async () => {
  const c = await setup();
  const { w } = c;
  await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key: "owner_email" }, value: "me@eng.acme.test", base: 0 }], "board");
  expect((await listed_(c)).organisation).toEqual({ chosen: null, suggested: "acme" });

  const choose = (id: string | null) => c.call("POST", "/api/connections/organisation", { input: { id } });
  // A value the writer refuses writes nothing (the share is all or nothing) and leaves the choice as it was.
  const broken = await choose("broken");
  expect(broken.body).toMatchObject({ code: "invalid", why: "jira_client_id is not a client id" });
  expect(c.shared).toEqual([]);
  expect((await listed_(c)).organisation.chosen).toBeNull();

  expect((await choose("acme")).body).toEqual({ ok: true, results: [{ module: "glean", secret: "glean_client_id", ok: true }, { module: "jira", secret: "jira_client_id", ok: true }] });
  expect(c.shared).toEqual([{ set: [{ module: "glean", secret: "glean_client_id", value: "acme-glean-public-id" }, { module: "jira", secret: "jira_client_id", value: "acme-jira-public-id" }], unset: [] }]);
  expect((await listed_(c)).organisation.chosen).toBe("acme");

  // Back to your own apps: the organisation's values give way to the owner's own.
  c.shared.length = 0;
  expect((await choose(null)).body).toMatchObject({ ok: true });
  expect(c.shared).toEqual([{ set: [], unset: [{ module: "glean", secret: "glean_client_id" }, { module: "jira", secret: "jira_client_id" }] }]);
  expect((await listed_(c)).organisation.chosen).toBeNull();
  expect((await choose("nobody")).body).toMatchObject({ code: "not_found" });
  expect((await c.call("POST", "/api/connections/organisation", { input: { id: "acme" }, user: null })).status).toBe(403);
});

test("status change reaches every surface", async () => {
  const c = await setup();
  const { w } = c;
  await c.report("glean", { status: "connected", account: "me@x.test" });
  expect((await view(c, "glean"))?.state).toBe("connected");
  expect((await c.call("GET", "/api/connections/banner")).body).toEqual({ rows: [] });
  // Home's Get started reads the same row through the status port.
  const connected = async () => (await c.status.facts(w.ws)).connected;
  expect(await connected()).toEqual(["glean"]);

  const hub = startHub(w.core.store, { pingMs: 50 });
  const ac = new AbortController();
  const s = tap(hub.stream(new Request("http://x/api/events", { signal: ac.signal }), w.ws, async () => true));
  try {
    await hub.ready;
    // The stream has joined once it says where it stands.
    await until("the stream's checkpoint", async () => (s.frames().length > 0 ? true : undefined));
    const out = await c.report("glean", { status: "needs_connect" });
    expect(out).toEqual({ changed: true });
    // A second report of the same state is not a change: no second event.
    expect(await c.report("glean", { status: "needs_connect" })).toEqual({ changed: false });
    expect(await c.report("glean", { status: "needs_connect" })).toEqual({ changed: false });
    const got = await until("the connections event", async () => (s.frames().some((f) => f["event"] === "connections") ? s.frames() : undefined));
    expect(got.filter((f) => f["event"] === "connections")).toHaveLength(1);
    // The frame names the connection and its module.
    expect(JSON.parse(got.find((f) => f["event"] === "connections")?.["data"] ?? "{}")).toEqual({ connection: "glean", module: "glean" });
    expect(got.filter((f) => f["event"] === "home")).toHaveLength(1);
    // A second account's sign-in is an account event, not a status change: it reaches the page too, naming the account.
    await w.core.store.tx((tx) => append(tx, w.ws, { source: "connections", sourceId: "glean:account:t1", kind: "connection.account", actor: { kind: "system" }, body: { connection: "glean", module: "glean", account: "work", signedIn: true } }));
    const account = await until("the account event", async () => s.frames().find((f) => f["event"] === "connections" && (f["data"] ?? "").includes("work")));
    expect(JSON.parse(account["data"] ?? "{}")).toEqual({ connection: "glean", module: "glean", account: "work" });
  } finally {
    s.stop();
    ac.abort();
    await hub.close();
  }
  expect(boardEventOf("connection.status")).toEqual(["connections", "home"]);
  // A connection's web hosts ride the board read, so a change refreshes it.
  expect(boardEventOf("connection.hosts")).toEqual(["tasks"]);
  const v = await view(c, "glean");
  expect(v).toMatchObject({ state: "needs_reconnect", label: "Needs reconnecting", action: { kind: "reconnect", label: "Reconnect" } });
  expect((await c.call("GET", "/api/connections/banner")).body).toEqual({ rows: [{ connection: "glean", name: "Glean" }] });
  expect(await connected()).toEqual([]);
});

test("a module connection connects, checks and disconnects through 3a's sign-in", async () => {
  const c = await setup();
  expect((await c.call("POST", "/api/connections/:id/connect", { params: { id: "glean" }, input: { returnTo: "/#/connections" } })).body).toEqual({ url: "https://vendor.test/authorize?c=glean" });
  expect((await c.call("POST", "/api/connections/:id/connect", { params: { id: "glean" }, input: { returnTo: "https://evil.test/" } })).status).toBe(422);
  // What the check found is read back from the row: never connected is not a problem.
  expect((await c.call("POST", "/api/connections/:id/test", { params: { id: "glean" }, input: {} })).body).toEqual({ state: "checked", status: "needs_connect", problem: null });
  expect((await c.call("POST", "/api/connections/:id/disconnect", { params: { id: "glean" }, input: {} })).body).toEqual({ ok: true });
  expect((await c.call("POST", "/api/connections/:id/connect", { params: { id: "nope" }, input: {} })).status).toBe(404);
  expect(c.signin.calls).toEqual(["start:glean:board.test:/#/connections", "check:glean", "disconnect:glean:default"]);
});

test("never connected is not a banner", async () => {
  const c = await setup([glean, { name: "jira", module: "jira", title: "Jira", kind: "connection" }]);
  expect(await view(c, "glean")).toMatchObject({ state: "not_connected", action: { kind: "connect" } });
  expect((await view(c, "jira"))?.action).toBeUndefined();
  expect((await c.call("GET", "/api/connections/banner")).body).toEqual({ rows: [] });
  // Connected once, then explicitly disconnected: forgotten, so not owed either.
  await c.report("glean", { status: "connected" });
  await c.report("glean", { status: "needs_connect", account: null, forget: true });
  expect((await view(c, "glean"))?.state).toBe("not_connected");
  expect((await c.call("GET", "/api/connections/banner")).body).toEqual({ rows: [] });
});

test("a check that began before a newer connected write never lands signed out or failed", async () => {
  const c = await setup();
  const newer = new Date("2026-12-11T10:00:00.000Z");
  await c.report("glean", { status: "connected", at: newer });
  const stale = newer.getTime() - 1_000;
  expect(await c.report("glean", { status: "needs_connect", observedAt: stale })).toEqual({ changed: false });
  expect(await c.report("glean", { status: "problem", problem: "the health probe failed", observedAt: stale })).toEqual({ changed: false });
  const [row] = await c.w.q("select status, problem, connected_at, last_ok_at from core.connections where workspace_id = $1 and name = 'glean'", [c.w.ws]);
  expect(row).toMatchObject({ status: "connected", problem: null });
  expect(new Date(row.connected_at).getTime()).toBe(newer.getTime());
  expect(new Date(row.last_ok_at).getTime()).toBe(newer.getTime());
  expect((await c.call("GET", "/api/connections/banner")).body).toEqual({ rows: [] });
});

test("a successful check that began before a newer failure does not hide it", async () => {
  const c = await setup();
  const older = new Date("2026-12-11T10:00:00.000Z");
  const newer = new Date("2026-12-11T10:00:05.000Z");
  expect(await c.report("glean", { status: "problem", problem: "its health probe failed", observedAt: newer.getTime() })).toMatchObject({ changed: true });
  expect(await c.report("glean", { status: "connected", observedAt: older.getTime() })).toEqual({ changed: false });
  const [row] = await c.w.q("select status, problem from core.connections where workspace_id = $1 and name = 'glean'", [c.w.ws]);
  expect(row).toEqual({ status: "problem", problem: "its health probe failed" });
});

test("a connected report from an older observation leaves last_ok_at alone", async () => {
  const c = await setup();
  const newer = new Date("2026-12-11T10:00:00.000Z");
  const older = new Date(newer.getTime() - 5_000);
  await c.report("glean", { status: "connected", at: newer });
  expect(await c.report("glean", { status: "connected", at: older, observedAt: older.getTime() })).toEqual({ changed: false });
  const [row] = await c.w.q("select status, last_ok_at from core.connections where workspace_id = $1 and name = 'glean'", [c.w.ws]);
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
  const [row] = await c.w.q("select status, problem, last_ok_at from core.connections where workspace_id = $1 and name = 'glean'", [c.w.ws]);
  expect(row).toMatchObject({ status: "problem", problem: "its health probe failed" });
  expect(new Date(row.last_ok_at).getTime()).toBe(doneA.getTime());
});

test("forget and disabled apply whatever time the observation began", async () => {
  const c = await setup();
  const newer = new Date("2026-12-11T10:00:00.000Z");
  const stale = newer.getTime() - 1_000;
  await c.report("glean", { status: "connected", at: newer });
  expect(await c.report("glean", { status: "needs_connect", account: null, forget: true, observedAt: stale })).toMatchObject({ changed: true });
  const [forgotten] = await c.w.q("select status, connected_at, last_ok_at from core.connections where workspace_id = $1 and name = 'glean'", [c.w.ws]);
  expect(forgotten).toEqual({ status: "needs_connect", connected_at: null, last_ok_at: null });
  // A check that began before the disconnect cannot restore it: the row's own timestamps are gone, so the sign-out is the bound.
  expect(await c.report("glean", { status: "connected", observedAt: Date.now() - 1_000 })).toEqual({ changed: false });
  const [still] = await c.w.q("select status, connected_at, last_ok_at from core.connections where workspace_id = $1 and name = 'glean'", [c.w.ws]);
  expect(still).toEqual({ status: "needs_connect", connected_at: null, last_ok_at: null });
  await c.report("jira", { status: "connected", at: newer });
  expect(await c.report("jira", { status: "disabled", observedAt: stale })).toMatchObject({ changed: true });
  const [disabled] = await c.w.q("select status from core.connections where workspace_id = $1 and name = 'jira'", [c.w.ws]);
  expect(disabled.status).toBe("disabled");
});

test("a stored secret is never returned", async () => {
  const c = await setup();
  const saved = await c.call("POST", "/api/secrets", { input: { module: "glean", secret: "api_token", value: SECRET } });
  expect(saved).toEqual({ status: 200, body: { ok: true } });
  expect(c.saved).toEqual([{ module: "glean", secret: "api_token", value: SECRET }]);
  const bodies = [
    JSON.stringify(saved),
    JSON.stringify(await c.call("GET", "/api/connections")),
    JSON.stringify(await c.call("GET", "/api/connections/banner")),
    JSON.stringify(await c.call("GET", "/api/connections/setup/:module", { params: { module: "glean" } })),
    JSON.stringify(await c.call("GET", "/v1/signin/routes", { user: null })),
    JSON.stringify(await c.call("POST", "/api/secrets", { input: { module: "glean", secret: "api_token", value: SECRET }, user: null })),
  ];
  for (const b of bodies) expect(b).not.toContain(SECRET);
  expect((await c.call("POST", "/api/secrets", { input: { module: "glean", secret: "api_token", value: SECRET }, user: null })).status).toBe(403);
  // A member's session is not the owner's.
  const member = (await w2(c)).member;
  expect((await c.call("POST", "/api/secrets", { input: { module: "glean", secret: "api_token", value: SECRET }, user: member })).status).toBe(403);
  expect(c.saved).toHaveLength(1);
});
const w2 = async (c: Awaited<ReturnType<typeof setup>>) => {
  const rows = await c.w.q("insert into core.users (workspace_id, email, name, role) values ($1, 'm@x.test', 'Member', 'member') returning id", [c.w.ws]);
  return { member: rows[0].id as UserId };
};

describe("connectionView", () => {
  const at = new Date("2026-01-01T00:00:00Z");
  const redirect = { id: "g", label: "G", callbackPath: "/g/callback", mode: "redirect" as const, route: { via: "callback" as const, why: "" } };
  const picks = { ...redirect, groups: [{ id: "write", label: "Change things as you", scopes: ["post"], on: false }] };
  const changed = "Your Microsoft 365 app changed since it was connected: Connect again";
  // An extra the module works without (Slack's 12-hour app setup token, an agent's own app) never needs the owner, even once it lapsed.
  const optional = { optional: true, setup: { flow: "slack", done: false }, module: "slack" };
  type Status = "connected" | "needs_connect" | "problem" | "disabled";
  test.each<[string, Status, Date | null, Parameters<typeof connectionView>[1], string | null, { action?: Record<string, string> | undefined; [k: string]: unknown }]>([
    // A sign-in that stopped fitting says why when it was given a reason, else the plain line; replaced before its first check passed, it still says why.
    ["a stopped sign-in says the reason it was given", "needs_connect", at, { signin: redirect }, changed, { why: changed }],
    ["a stopped sign-in with no reason says the plain line", "needs_connect", at, { signin: redirect }, null, { why: "The sign-in stopped working." }],
    ["a sign-in replaced before it ever worked says why", "needs_connect", null, { signin: redirect }, changed, { state: "not_connected", why: changed }],
    ["an optional connection never connected is Optional", "needs_connect", null, optional, null, { state: "not_connected", label: "Optional", action: { kind: "setup" } }],
    ["an optional connection that lapsed is Optional, not Needs you", "needs_connect", at, optional, null, { state: "not_connected", label: "Optional", action: { kind: "setup" } }],
    ["an optional connection with a real problem shows it", "problem", at, { optional: true }, null, { state: "problem" }],
    ["never connected is Connect", "needs_connect", null, { signin: redirect }, null, { state: "not_connected", action: { kind: "connect" } }],
    ["stopped is Reconnect", "needs_connect", at, { signin: redirect }, null, { state: "needs_reconnect", action: { kind: "reconnect" } }],
    ["a sign-in to nothing never connected offers no action", "needs_connect", null, { signin: { ...redirect, mode: "none" } }, null, { action: undefined }],
    ["a connected sign-in carries Reconnect", "connected", at, { signin: redirect }, null, { state: "connected", action: { kind: "reconnect", label: "Reconnect" } }],
    ["a connected sign-in that offers scopes carries Change access", "connected", at, { signin: { ...redirect, offer: true } }, null, { action: { label: "Change access" } }],
    ["scope groups read Change access while connected", "connected", at, { signin: picks }, null, { action: { label: "Change access" } }],
    ["scope groups read Reconnect once stopped", "needs_connect", at, { signin: picks }, null, { action: { label: "Reconnect" } }],
    ["scope groups read Reconnect on a problem", "problem", at, { signin: picks }, "x", { action: { label: "Reconnect" } }],
    ["a connection with no sign-in has no action", "connected", at, {}, null, { action: undefined }],
    ["a built-in connection reads Built in", "connected", at, { builtin: true }, null, { label: "Built in" }],
    ["connected from the start but never checked is not checked yet", "connected", null, {}, null, { state: "unchecked", label: "Not checked yet" }],
    ["a built-in connection is connected though never checked", "connected", null, { builtin: true }, null, { state: "connected" }],
    ["a failure with no sign-in of its own says why and has no reconnect", "problem", at, {}, "health check answered HTTP 401", { state: "problem", why: "health check answered HTTP 401", action: undefined }],
    ["a failure on a sign-in that never worked offers no reconnect", "problem", null, { signin: redirect }, "x", { action: undefined }],
    ["a failure on a sign-in that worked offers reconnect", "problem", at, { signin: redirect }, "x", { action: { kind: "reconnect" } }],
    // Local Grafana's token: fixed where it lives.
    ["a failure on a sign-in to nothing offers no reconnect", "problem", at, { signin: { ...redirect, mode: "none" } }, "401", { action: undefined }],
    ["not set up yet asks for setup first, with the declared note", "needs_connect", null, { module: "slack", setup: { flow: "app", done: false }, signin: redirect, why: "Aiden's bot is a separate connection." }, null, { state: "not_connected", label: "Not set up", why: "Aiden's bot is a separate connection.", action: { kind: "setup", href: "#/connections/setup/slack?flow=app" } }],
    ["set up but never connected is not connected", "needs_connect", null, { setup: { flow: "app", done: true }, signin: redirect }, null, { state: "not_connected" }],
    ["disabled is disabled", "disabled", null, {}, null, { state: "disabled" }],
  ])("%s", (_name, status, lastOkAt, d, problem, want) => {
    const view = connectionView({ status, problem, lastOkAt }, d);
    // An expected `action: undefined` means the view carries none.
    const { action, ...rest } = want;
    expect(view).toMatchObject(rest);
    if ("action" in want) expect(view.action).toEqual(action === undefined ? undefined : expect.objectContaining(action));
  });

  test("the banner names one row per short name and skips what has no way back", () => {
    const row = (name: string, status: "connected" | "needs_connect" | "problem", ok: Date | null, decl?: ConnectionDecl) => ({ name, row: { status, problem: status === "problem" ? "x" : null, account: null, lines: null, accounts: null, connected_at: null, last_ok_at: ok }, decl });
    const d = (name: string, short?: string, signin = true): ConnectionDecl => ({ name, module: name, title: `${name} long`, ...(short ? { short } : {}), kind: "connection", ...(signin ? { signin: redirect } : {}) });
    const rows = [
      row("slack", "needs_connect", at, d("slack", "Slack")),
      row("slack_live", "needs_connect", at, d("slack_live", "Slack")),
      row("jira", "needs_connect", null, d("jira")),
      row("lightdash", "connected", at, d("lightdash")),
      row("github_official", "problem", at, d("github_official", undefined, false)),
      row("glean", "problem", at, d("glean")),
      // Device and QR sign-ins and optional extra access are reconnected from their tile.
      row("tv", "needs_connect", at, { ...d("tv"), signin: { ...redirect, mode: "device" } }),
      row("phone", "needs_connect", at, { ...d("phone"), signin: { ...redirect, mode: "qr" } }),
      row("drive", "needs_connect", at, { ...d("drive"), signin: { ...redirect, offer: true } }),
      // A lapsed optional extra, and a connection never checked, are no banner; a lapsed sign-in with optional scope groups is.
      row("slack_config", "needs_connect", at, { name: "slack_config", title: "Slack (app setup)", kind: "connection", ...optional }),
      row("x", "connected", null),
      row("gw", "needs_connect", at, { name: "gw", module: "gw", title: "Google", kind: "connection", signin: { ...redirect, groups: [{ id: "calendar", label: "Calendar", scopes: ["cal"], on: false }] } }),
    ];
    expect(bannerRows(rows)).toEqual([{ connection: "slack", name: "Slack" }, { connection: "glean", name: "glean long" }, { connection: "gw", name: "Google" }]);
  });
});

test("the sign-in routes read needs no cookie", async () => {
  const c = await setup();
  expect(c.find("GET", "/v1/signin/routes").auth).toBe("none");
  const r = await c.call("GET", "/v1/signin/routes", { user: null });
  expect(r.status).toBe(200);
  const routes = SigninRoutes.parse(r.body).routes;
  expect(routes.find((x) => x.id === "glean")).toEqual({ id: "glean", connection: "glean", label: "Glean", callback_path: "/callback", route: { via: "callback", origin: "https://board.test", why: "the board's own address" } });
  expect(routes.find((x) => x.id === "jira")?.callback_path).toBe("/jira/callback");
  // Declarations and routes only: no account name appears.
  await c.report("glean", { status: "connected", account: "someone@x.test" });
  expect(JSON.stringify((await c.call("GET", "/v1/signin/routes", { user: null })).body)).not.toContain("someone@x.test");
});

test("Test reports a device sign-in that ended once, then reads the connection itself", async () => {
  const c = await setup();
  const test = (input: object) => c.call("POST", "/api/connections/:id/test", { params: { id: "glean" }, input });
  // A dialog reads its own account's attempt.
  c.signin.device.attempt = { state: "pending" };
  expect((await test({ account: "work" })).body).toEqual({ state: "pending" });
  expect(c.signin.device.asked).toBe("work");
  c.signin.device.attempt = { state: "ended", why: "the code expired before it was entered" };
  expect((await test({ account: "work" })).body).toEqual({ state: "ended", problem: "the code expired before it was entered" });
  // A plain Test (the tile's) reads the connection, never an attempt's failure.
  c.signin.device.asked = undefined;
  expect((await test({})).body).toMatchObject({ state: "checked", status: "needs_connect" });
  expect(c.signin.device.asked).toBeUndefined();
});

test("Test shows the vendor's outage sentence without a reconnect, and leaves needs_connect alone", async () => {
  const c = await setup();
  await c.report("glean", { status: "connected" });
  c.signin.port.check = async () => ({ ok: false, problem: "Glean is unavailable: its token endpoint answered 503 after 3 tries", fix: "try again when the vendor is back; no need to reconnect", outage: true });
  const r = await c.call("POST", "/api/connections/:id/test", { params: { id: "glean" }, input: {} });
  expect(r.body).toEqual({ state: "checked", status: "connected", problem: "Glean is unavailable: its token endpoint answered 503 after 3 tries" });
});

test("a connection removed mid-Test answers unknown_connection", async () => {
  const c = await setup();
  c.signin.port.check = async () => {
    await c.w.db.owner.tx((tx) => tx.query("delete from core.connections where name = 'glean'"));
    return { ok: true };
  };
  const r = await c.call("POST", "/api/connections/:id/test", { params: { id: "glean" }, input: {} });
  expect(r.status).toBe(404);
  expect(r.body).toMatchObject({ code: "unknown_connection" });
});

test("connect, ingest and setup are the owner's", async () => {
  const c = await setup();
  const started = await c.call("POST", "/api/connections/:id/connect", { params: { id: "glean" }, input: { returnTo: "/#/connections" } });
  expect(started.status).toBe(200);
  expect(started.body).toHaveProperty("url");
  expect((await c.call("POST", "/api/connections/:id/connect", { params: { id: "glean" }, input: { returnTo: "https://evil.test/" } })).status).toBe(422);
  expect((await c.call("POST", "/api/connections/:id/connect", { params: { id: "nope" }, input: {} })).status).toBe(404);
  expect((await c.call("POST", "/api/connections/:id/connect", { params: { id: "glean" }, input: {}, user: null })).status).toBe(403);

  const events = async () => (await c.w.q("select body from events.log where kind = 'connection.status' order by position")).length;
  const before = await events();
  expect((await c.call("POST", "/api/connections/:id/ingest", { params: { id: "glean" }, input: { on: true } })).status).toBe(200);
  expect((await c.call("POST", "/api/connections/:id/ingest", { params: { id: "glean" }, input: { on: true } })).status).toBe(200);
  expect(await events()).toBe(before + 1);
  const list = await listed_(c);
  expect(list.tiles.find((t) => t.name === "glean")?.bulkIngest).toBe(true);
  expect(list.organisations).toEqual([
    { id: "acme", name: "Acme", domains: ["acme.test"], connections: ["glean", "jira"] },
    { id: "broken", name: "Broken", domains: [], connections: ["glean", "jira"] },
  ]);
  expect(list.model.providers.map((p) => p.id)).toEqual(["openrouter", "chatgpt", "claude"]);
  expect(list.model.providers[1]?.terms).toMatch(/own plan/);
  expect(list.tiles.some((t) => t.name === "chatgpt")).toBe(false);
  expect((await c.call("POST", "/api/connections/:id/ingest", { params: { id: "glean" }, input: { on: false }, user: null })).status).toBe(403);

  const flows = await c.call("GET", "/api/connections/setup/:module", { params: { module: "glean" } });
  expect(flows.body).toMatchObject({ module: "glean", flows: [{ id: "app" }] });
  expect((await c.call("GET", "/api/connections/setup/:module", { params: { module: "zzz" } })).status).toBe(404);
  // A step's text carries the address the sign-in returns to for the host the page was opened by, and what the tab does after Allow.
  const guided = await setup([glean, jira], { setup: { flows: (_ws, module) => [{ id: "app", label: "App", steps: [{ id: "id", kind: "paste", secret: "client_id", title: "Register", text: `Redirect \`{redirect_url}\`: ${module}, then {callback_note}` }] }], run: async () => ({ ok: true, value: {} }) } });
  const own = await guided.call("GET", "/api/connections/setup/:module", { params: { module: "glean" } });
  expect(own.body).toMatchObject({ redirect: { url: "https://board.test/glean/callback", via: "callback" }, flows: [{ steps: [{ title: "Register", text: expect.stringContaining("Redirect `https://board.test/glean/callback`: glean, then the tab comes back to this board") }] }] });
  expect((await c.call("POST", "/api/connections/setup/:module", { params: { module: "glean" }, input: { flow: "app", step: "id", input: { client_id: "x" } } })).body).toEqual({ result: { done: true } });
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
  const polls = { n: 0 };
  let refresh: "ok" | "revoked" = "ok";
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
  const signin = (w: Awaited<ReturnType<typeof world>>, extra: Partial<Parameters<typeof providerSignin>[0]> = {}) =>
    providerSignin({ store: w.core.store, credentials: creds, now: () => clock.t, log: () => undefined, fetch: issuer, issuer: ISSUER, apiBase: codex.url, claude: { spawn: box.spawn, urlWaitMs: 3_000, exitWaitMs: 5_000 }, ...extra });
  stop.push(() => codex.stop());
  return { codex, clock, creds, box, signin, revoke: () => void (refresh = "revoked"), issuer };
}
const providerView = async (c: Awaited<ReturnType<typeof setup>>, id: string) => {
  return (await listed_(c)).model.providers.find((x) => x.id === id);
};

describe("model provider sign-in", () => {
  test("ChatGPT signs in with a device code, lapses to reconnect, reconnects and disconnects", async () => {
    const p = await providers();
    const c = await setup([glean], { provider: (w) => p.signin(w) });
    const connect = () => c.call("POST", "/api/connections/:id/connect", { params: { id: "chatgpt" }, input: {} });
    const check = () => c.call("POST", "/api/connections/:id/test", { params: { id: "chatgpt" }, input: {} });

    expect((await connect()).body).toMatchObject({ device: { code: "ABCD-1234", verifyUrl: `${ISSUER}/codex/device` } });
    expect((await providerView(c, "chatgpt"))?.view.state).toBe("not_connected");
    // The vendor hasn't approved yet; its interval holds however often the page asks.
    expect((await check()).body).toEqual({ state: "pending" });
    expect((await check()).body).toEqual({ state: "pending" });
    p.clock.t += 4_000;
    expect(await check()).toEqual({ status: 200, body: { state: "connected", account: "me@x.test" } });
    expect(p.creds.v.get("chatgpt_tokens")).toContain("rt-1");
    expect(p.codex.requests.filter((r) => r.path === "/responses")).toHaveLength(1);
    expect(await providerView(c, "chatgpt")).toMatchObject({ account: "me@x.test", view: { state: "connected" } });

    // The access token ends and its refresh is refused: the login reads as needing a reconnect, and the banner stays off
    // the Connections door (it names outside systems only).
    p.clock.t += 2 * 3_600_000;
    p.revoke();
    expect((await check()).status).toBe(422);
    expect(await providerView(c, "chatgpt")).toMatchObject({ view: { state: "needs_reconnect", action: { kind: "reconnect" } } });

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

  test("Claude signs in through the box, keeps only the account address, and refuses a wrong code", async () => {
    const p = await providers();
    const c = await setup([glean], { provider: (w) => p.signin(w) });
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
    const c = await setup([glean], { provider: (w) => p.signin(w, { keys: { openrouter: { secret: "openrouter_key", check: async () => answer } } }) });
    const check = () => c.call("POST", "/api/connections/:id/test", { params: { id: "openrouter" }, input: {} });
    expect((await check()).body).toEqual({ state: "connected" });
    answer = { kind: "transient", message: "OpenRouter answered 503" };
    expect((await check()).status).toBe(422);
    expect(await providerView(c, "openrouter")).toMatchObject({ view: { state: "problem", why: "OpenRouter answered 503" } });
    answer = { kind: "auth", message: "the key was rejected" };
    await check();
    expect((await providerView(c, "openrouter"))?.view.state).toBe("needs_reconnect");
  });

  test("a pasted provider key is saved where the provider reads it, checked, and never echoed", async () => {
    const p = await providers();
    // The candidate is checked on its own, before it is saved.
    const verdict = (k: string | undefined): true | { kind: "auth" | "quota"; message: string } => (k === "sk-good" ? true : k === "sk-broke" ? { kind: "quota", message: "the key has no credit" } : { kind: "auth", message: "rejected" });
    const c = await setup([glean], { provider: (w) => p.signin(w, { keys: { openrouter: { secret: "openrouter_key", check: async (key) => verdict(key) } } }) });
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

    // A provider that signs in another way takes no key, and only the owner may paste one.
    expect((await put("sk-good", "chatgpt")).body).toMatchObject({ code: "no_key" });
    expect((await c.call("POST", "/api/models/providers/:id/key", { params: { id: "openrouter" }, input: { key: "sk-good" }, user: null })).status).toBe(403);
  });

  test("switching provider: a disconnected one is refused, a connected one takes the next model call", async () => {
    const p = await providers();
    const c = await setup([glean], { provider: (w) => p.signin(w) });
    const { w } = c;
    const or = fakeServer({ models: { data: [listed("~deepseek/deepseek-flash-latest")] } });
    stop.push(() => or.stop());
    const provs: Provider[] = [
      createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: or.url }),
      createChatGPT({ store: p.creds, log: () => undefined, now: () => p.clock.t, apiBase: p.codex.url, issuer: ISSUER, fetch: p.issuer }),
      createClaude({ spawn: p.box.spawn, log: () => undefined, now: () => p.clock.t }),
    ];
    let active = "openrouter";
    const models = createModels({ providers: provs, active: () => ({ provider: active }), log: () => undefined });
    stop.push(async () => models.close());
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
    const out = await choose("chatgpt", await rev());
    expect(isRefusal(out)).toBe(false);
    active = z.string().parse((await w.core.settings.read(w.ws, [subject]))[0]?.value);
    expect(active).toBe("chatgpt");

    const before = p.codex.requests.filter((r) => r.path === "/responses").length;
    await models.refresh();
    await models.turn({ model: "gpt-6-luna", effort: "", instructions: "be brief", input: [{ role: "user", content: "hi" }], tools: [], affinity: "a1", maxOutput: 4096 }, { signal: new AbortController().signal, effectKey: "k", stamp: async () => undefined, release: async () => undefined });
    expect(p.codex.requests.filter((r) => r.path === "/responses")).toHaveLength(before + 1);
    expect(or.requests.filter((r) => r.path === "/chat/completions" || r.path === "/responses")).toHaveLength(0);
  });
});

test("a suggestion line is dismissed for good, and a module's setup is skipped and taken back", async () => {
  const withSetup: ConnectionDecl = { ...glean, setup: { flow: "app", done: false } };
  const c = await setup([withSetup, jira]);
  const tile = async (name: string) => (await listed_(c)).tiles.find((t) => t.name === name);
  await c.w.core.store.tx((tx) => reportStatus(tx, c.w.ws, "glean", { status: "connected", lines: [{ label: "Rate limit", value: "ok", state: "ok" }, { label: "Review as an App", value: "Not set up", state: "warn", hint: "post as its own App", key: "app-review" }] }));
  expect((await tile("glean"))?.lines?.map((l) => l.label)).toEqual(["Rate limit", "Review as an App"]);
  expect((await c.call("POST", "/api/connections/:id/dismiss", { params: { id: "glean" }, input: { key: "app-review" }, user: null })).status).toBe(403);
  expect((await c.call("POST", "/api/connections/:id/dismiss", { params: { id: "nope" }, input: { key: "app-review" } })).status).toBe(404);
  expect((await c.call("POST", "/api/connections/:id/dismiss", { params: { id: "glean" }, input: { key: "app-review" } })).status).toBe(200);
  // The row stays for the next report, which raises the same line again: it stays dismissed.
  await c.w.core.store.tx((tx) => reportStatus(tx, c.w.ws, "glean", { status: "connected", lines: [{ label: "Review as an App", value: "Not set up", state: "warn", key: "app-review" }] }));
  expect((await tile("glean"))?.lines).toEqual([]);
  // A dismissed need that clears and comes back raises no new notice for the owner.
  const notices = async () => Number((await c.w.q("select count(*)::int as n from events.log where source = 'connections' and source_id like $1", ["need:glean:app-review:%"]))[0]?.n);
  const need = (on: boolean) => c.w.core.store.tx((tx) => reportNeed(tx, c.w.ws, "glean", "app-review", on ? { label: "Review as an App", value: "Not set up" } : null));
  await need(false);
  await need(true);
  expect(await notices()).toBe(0);

  expect((await tile("glean"))?.setup).toEqual({ flow: "app", done: false, skipped: false });
  expect((await c.call("POST", "/api/connections/setup/:module/skip", { params: { module: "glean" }, input: {}, user: null })).status).toBe(403);
  expect((await c.call("POST", "/api/connections/setup/:module/skip", { params: { module: "zzz" }, input: {} })).status).toBe(404);
  expect((await c.call("POST", "/api/connections/setup/:module/skip", { params: { module: "glean" }, input: {} })).status).toBe(200);
  expect((await tile("glean"))?.setup).toEqual({ flow: "app", done: false, skipped: true });
  expect((await c.call("POST", "/api/connections/setup/:module/skip", { params: { module: "glean" }, input: { skipped: false } })).status).toBe(200);
  expect((await tile("glean"))?.setup?.skipped).toBe(false);
});

test("the list holds only connections a person can act on, each with its own name, a reason and an action", async () => {
  const dir = new URL("../../modules/", import.meta.url).pathname;
  const modules = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap(({ name }) => {
    const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(dir, name, "manifest.yaml"), "utf8")), "official");
    return parsed.ok ? [{ name, manifest: parsed.manifest }] : [];
  });
  // The setup port as the board wires it: the manifests' own flows; a step's run is answered ok.
  const flows = (module: string) => modules.find((m) => m.name === module)?.manifest.setup_flows?.map((f) => ({ id: f.id, label: f.label, steps: f.steps.map((x) => ({ id: x.id, kind: x.kind, ...(x.secret ? { secret: x.secret } : {}) })) }));
  const c = await setup(declsOf(modules, undefined), { setup: { flows: (_ws, module) => flows(module), run: async () => ({ ok: true, value: { saved: true } }) } });
  const { tiles } = await listed_(c);
  const names = tiles.map((t) => t.name);
  // Internal connections (a module's own worker, a token the kernel holds) have no tile while they work.
  for (const internal of ["slack_live", "github_report_link", "github_official", "mcp_grafana", "monitoring", "security", "google_docs", "ci", "intake", "voice", "server_manager", "library_hub", "aria", "meetings"]) expect(names).not.toContain(internal);
  // A module's connection carries its own title.
  expect(tiles.filter((t) => t.module === "slack").map((t) => t.title).sort()).toEqual(["Slack (Aiden's bot)", "Slack (app setup)", "Slack (your account)"]);
  expect(new Set(tiles.map((t) => t.title)).size).toBe(tiles.length);
  for (const t of tiles) {
    expect({ name: t.name, why: t.view.why ? "set" : "missing", action: t.view.action ? "set" : "missing" }).toEqual({ name: t.name, why: "set", action: "set" });
  }
  // A pasted-credential connection has a Set up tile whose flow is the module's and pastes that connection's secret.
  for (const [name, flow] of [["slack_bot", "slack"], ["app_auditor", "app-auditor"], ["telegram_bot", "phone"]] as const) {
    const t = tiles.find((x) => x.name === name);
    expect(t?.setup).toEqual({ flow, done: false, skipped: false });
    // Never started is not "Needs you": the owner has not asked for it, and the tile only offers Set up, on its own flow.
    expect(t?.view).toMatchObject({ state: "not_connected", label: "Not set up", action: { kind: "setup", href: `#/connections/setup/${t?.module}?flow=${flow}` } });
    const f = await c.call("GET", "/api/connections/setup/:module", { params: { module: t?.module ?? "" } });
    expect(f.status).toBe(200);
    expect(JSON.stringify(f.body)).toContain(`"id":"${flow}"`);
  }
  // An internal connection shows, under its module's title, once it has a problem the owner should hear of.
  await c.report("monitoring", { status: "problem", problem: "the worker stopped answering" });
  const after = (await listed_(c)).tiles.find((t) => t.name === "monitoring");
  expect(after?.view).toMatchObject({ state: "problem", why: "the worker stopped answering" });
  // A row no manifest declares (an owner-added or leftover connection) stays listed.
  await c.w.db.owner.tx((tx) => tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'owner_added', 'slack', '{\"kind\":\"http\"}', 'needs_connect')", [c.w.ws]));
  expect((await listed_(c)).tiles.map((t) => t.name)).toContain("owner_added");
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
