import { afterEach, expect, test } from "bun:test";
import { until } from "../until.ts";
import { boardHttp } from "../board-world.ts";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import type { z } from "zod";
import { startHttp } from "../../src/http/index.ts";
import { allowedKeysOf, boardListen, pageRoutes, reachRoutes, type PageDecl, type PagesPort, type SecretsPort } from "../../src/board/index.ts";
import { moduleSecretName, moduleSecrets, type LoadedModule } from "../../src/modhost/index.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InvokeResult } from "../../src/modhost/index.ts";
import type { Refusal } from "../../src/kinds/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { moduleFacts, settingsWorld, type SettingsWorld } from "../settings-fixture.ts";
import { fileVault } from "../file-vault.ts";

// Typed out, not imported: the frame's policy is the legacy board's, byte for byte.
const CSP =
  "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const HTML = "<!doctype html><title>kit</title><script>parent.postMessage({},'*')</script>";
const SENTINEL = "-----BEGIN SENTINEL KEY 7f3a9c-----";
const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const proposalOf = (changes: unknown[]) => ({ _aidenhq: { settings_change: changes } });

const page = (id: string, o: Partial<PageDecl> = {}): PageDecl => ({ id, title: id, icon: "list", order: 10, module: id, connection: id, view: `ui://${id}/page`, tools: [], ...o });
const KIT = page("kit", {
  tools: ["kit_status", "kit_save", "kit_delete", "kit_ghost"],
  settings: ["dep_mode", "other_mode", "autonomy"],
  secret_maps: [{ secret: "kit_keys", keys_from: "kit_hosts[].name", fields: [{ name: "private_key", label: "Private key", kind: "key", maxLength: 4096 }, { name: "seed", label: "TOTP seed", kind: "totp" }] }],
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// A stand-in for phase 3a's host: declared pages, a scripted `invoke`, and the registered op namespaces.
function fakeHost(pages: PageDecl[]) {
  const calls: { module: string; op: string; input: unknown }[] = [];
  const ops = new Map<string, z.ZodType>();
  const host = {
    pages,
    calls,
    // The loaded module's build digest, by module.
    digests: {} as Record<string, string>,
    // The deadline each call was given.
    deadlines: [] as number[],
    ops,
    serve: async (_module: string, op: string, _input: unknown): Promise<InvokeResult> => {
      const id = op.startsWith("page:") ? op.slice(5) : undefined;
      if (id) return { ok: true, value: { contents: [{ uri: `ui://${id}/page`, mimeType: "text/html;profile=mcp-app", text: HTML }] } };
      return { ok: true, value: proposalOf([{ key: "kit_mode", value: "b" }]) };
    },
  };
  const port: PagesPort = {
    pages: () => host.pages,
    digestOf: (module) => host.digests[module],
    invoke: (module, op, input, ms) => (calls.push({ module, op, input }), host.deadlines.push(ms), host.serve(module, op, input)),
    // The host's read path, scripted by the same `serve` (a test page's module and connection share a name).
    async read(connection, tool, input) {
      calls.push({ module: connection, op: `read:${connection}.${tool}`, input });
      const r = await host.serve(connection, `tool:${connection}.${tool}`, input);
      return "ok" in r ? { kind: "ok", result: r.value } : { kind: "failed", error: r.why };
    },
    registerOpNamespace: (prefix, schema) => void ops.set(prefix, schema),
  };
  return { host, port };
}

// The module host's secret store over a file vault, checked by the settings as the runtime composes it.
function hostSecrets(x: SettingsWorld) {
  const dir = mkdtempSync(join(tmpdir(), "page-secrets-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const vault = fileVault(dir);
  const registry = {
    get modules() {
      return new Map(x.facts.map((f) => [f.name, { name: f.name, manifest: { secrets: f.secrets } } as unknown as LoadedModule]));
    },
  };
  const s = moduleSecrets({ vault, registry, creds: { put: async () => true, accounts: async () => [], remove: async () => undefined }, check: (c) => x.s.checkSecret(x.ws, c), rebind: async () => {}, changed: async () => {} });
  const puts: { key: string; entry: Record<string, string> | null }[] = [];
  const port: Pick<SecretsPort, "keys" | "putEntry"> = {
    keys: async (_ws, module, secret) => s.keys(module, secret),
    async putEntry(_ws, module, secret, key, entry) {
      const r = await s.ownerSaveEntry(module, secret, key, entry);
      if ("ok" in r) puts.push({ key, entry });
      return r;
    },
  };
  const kitKeys = () => s.keys("kit", "kit_keys");
  // An entry stored as an earlier save left it.
  const store = (key: string, entry: Record<string, string>) => vault.put(moduleSecretName("kit", "kit_keys"), JSON.stringify({ ...JSON.parse(vault.get(moduleSecretName("kit", "kit_keys")) || "{}"), [key]: entry }));
  return { puts, port, kitKeys, store, vault };
}

async function setup(o: { frameMs?: number } = {}) {
  let executed = 0;
  const executor: Executor = { execute: async () => (executed++, { outcome: "delivered", result: proposalOf([{ key: "kit_mode", value: "c" }]) }) };
  const x = await settingsWorld({ executor });
  cleanups.push(() => x.close());
  await x.addModule(moduleFacts("dep", { settings: { dep_mode: { title: "Mode", default: "a" } } }), true);
  await x.addModule(moduleFacts("other", { settings: { other_mode: { title: "Mode", default: "a" } } }), true);
  await x.addModule(
    moduleFacts("kit", { requires: ["dep"], writeTools: ["kit.kit_save", "kit.kit_delete"], validates: true, secrets: { kit_keys: {} }, settings: { kit_mode: { title: "Mode", default: "a" }, kit_hosts: { title: "Hosts", type: "array", entry: "name", default: [] }, kit_agents: { title: "Agents with their own app", type: "array", entry: "agent", default: [] } } }),
    true,
  );
  for (const [tool, access] of [["kit_status", "read"], ["kit_save", "write"], ["kit_delete", "destructive"], ["kit_undeclared", "read"]] as const) await x.tool("kit", tool, access);
  await x.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [x.ownerId]));
  const user = await x.core.identity.signUp(x.ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await x.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const { host, port } = fakeHost([KIT]);
  const secrets = hostSecrets(x);
  let bot = false;
  const routes = [
    ...pageRoutes({ store: x.core.store, pages: port, settings: x.s, modules: () => x.facts, writes: x.core.writes, secrets: secrets.port, ...(o.frameMs ? { frameMs: o.frameMs } : {}) }),
    ...reachRoutes({ store: x.core.store, pages: port, settings: x.s, secrets: secrets.port, bot: async () => bot, status: async (_ws, _module, view, agent) => (view === "kit_status" && agent === "aria" ? { state: "needs", detail: "the bot token and the app-level token are from different apps" } : undefined) }),
  ];
  const http = boardHttp({
    store: x.core.store,
    identity: x.core.identity,
    writes: x.core.writes,
    ws: x.ws,
    settingOf: (ws, k) => x.core.view.get(ws, k),
    login: (tx, ws) => x.core.settings.login(tx, ws),
    secret: (n) => `${n}-test-secret-0123456789abcdef0123456789`,
    routes,
    listen: { port: 0, hostname: "127.0.0.1" },
  });
  cleanups.push(() => http.stop());
  const base = http.url;
  const at = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { redirect: "manual", ...init });
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  expect(signed.status).toBe(200);
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const post = (path: string, body: unknown, c = cookie) => at(path, { method: "POST", headers: { cookie: c, origin: base, "content-type": "application/json" }, body: JSON.stringify(body) });
  const get = (path: string, c = cookie) => at(path, { headers: { cookie: c } });
  const writes = () => x.q("select origin, connection, tool, state from core.writes where workspace_id = $1", [x.ws]);
  return { x, user, host, secrets, routes, at, post, get, writes, executed: () => executed, setBot: (b: boolean) => void (bot = b) };
}

test("no session, no page route", async () => {
  const b = await setup();
  for (const r of b.routes) {
    const res = await b.at(r.path.replace(":id", "kit").replace(":tool", "kit_status"), { method: r.method, headers: { "content-type": "application/json", origin: "http://x" }, ...(r.method === "GET" ? {} : { body: "{}" }) });
    expect([r.method, r.path, res.status]).toEqual([r.method, r.path, 401]);
  }
  expect(b.host.calls).toEqual([]);
});

test("frame CSP is exact", async () => {
  const b = await setup();
  expect(b.host.ops.has("page")).toBe(true);
  const r = await b.get("/api/pages/kit/frame");
  expect(r.status).toBe(200);
  expect(r.headers.get("content-security-policy")).toBe(CSP);
  expect(r.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  expect(r.headers.get("cache-control")).toBe("private, no-store");
  expect(r.headers.get("content-type")?.replace(/\s/g, "").startsWith("text/html;profile=mcp-app")).toBe(true);
  expect(await r.text()).toBe(HTML);
  expect(b.host.calls).toEqual([{ module: "kit", op: "page:kit", input: {} }]);
  // Without a session there is no frame; a view the module serves under another uri or type is never framed.
  expect((await b.at("/api/pages/kit/frame")).status).toBe(401);
  expect((await b.get("/api/pages/nope/frame")).status).toBe(404);
  b.host.serve = async () => ({ ok: true, value: { contents: [{ uri: "ui://kit/page", mimeType: "text/html", text: HTML }] } });
  const wrong = await b.get("/api/pages/kit/frame");
  expect(wrong.status).toBe(502);
  expect(wrong.headers.get("content-security-policy")).not.toBe(CSP);
  expect(await wrong.text()).not.toContain(HTML);
});

test("a static page's frame is asked of its module once per build of the module; any other page is asked every time", async () => {
  const b = await setup();
  b.host.pages = [KIT, page("fixed", { static: true })];
  b.host.digests = { fixed: "build-1", kit: "build-1" };
  const frames = (id: string) => b.host.calls.filter((c) => c.op === `page:${id}`).length;
  for (let i = 0; i < 3; i++) expect((await b.get("/api/pages/fixed/frame")).status).toBe(200);
  expect(frames("fixed")).toBe(1);
  for (let i = 0; i < 2; i++) await b.get("/api/pages/kit/frame");
  expect(frames("kit")).toBe(2);
  // The module's code changed: its page is asked for again, once.
  b.host.digests = { fixed: "build-2" };
  for (let i = 0; i < 2; i++) expect(await (await b.get("/api/pages/fixed/frame")).text()).toBe(HTML);
  expect(frames("fixed")).toBe(2);
  // A module that reports no build (one not loaded) is never kept.
  b.host.digests = {};
  await b.get("/api/pages/fixed/frame");
  await b.get("/api/pages/fixed/frame");
  expect(frames("fixed")).toBe(4);
});

test("the frame inlines the shared page kit where a view puts its markers, and nowhere else", async () => {
  const b = await setup();
  const view = "<!doctype html><style>/*kit:css*/ .x{}</style><script>/*kit:js*/ start()</script>";
  b.host.serve = async () => ({ ok: true, value: { contents: [{ uri: "ui://kit/page", mimeType: "text/html;profile=mcp-app", text: view }] } });
  const html = await (await b.get("/api/pages/kit/frame")).text();
  expect(html).not.toContain("/*kit:");
  // The kit's bridge (it answers the host's ui/flush and speaks tools/call) and its stylesheet are in the page, around the view's own parts.
  expect(html).toContain("ui/initialize");
  expect(html).toContain(".card {");
  expect(html).toContain(".x{}");
  expect(html).toContain("start()");
});

test("undeclared tool refused", async () => {
  const b = await setup();
  const call = (tool: string) => b.post(`/api/pages/kit/tools/${tool}`, { arguments: {}, request: "req-00000001" });
  // Not on the page's list, even though its connection serves it; on the list but not served.
  const cases: [string, string][] = [["kit_undeclared", "not_declared"], ["kit_ghost", "not_declared"]];
  for (const [tool, code] of cases) {
    const r = await call(tool);
    expect([tool, r.status, (await r.json()).code]).toEqual([tool, 422, code]);
  }
  // A page on the `core` connection never reaches the settings tools: those go through the Save bar.
  b.host.pages.push(page("core-page", { module: "kit", connection: "core", tools: ["change_settings"] }));
  await b.x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'core', 'change_settings', 'write') on conflict do nothing", [b.x.ws]);
  expect((await (await b.post("/api/pages/core-page/tools/change_settings", { arguments: {}, request: "req-00000001" })).json()).code).toBe("not_declared");
  // Nor a write of another module's connection, even one its page lists.
  b.host.pages.push(page("thief", { module: "kit", connection: "other", tools: ["other_send"] }));
  await b.x.tool("other", "other_send", "write");
  b.x.facts.find((m) => m.name === "other")?.writeTools.push("other.other_send");
  expect((await (await b.post("/api/pages/thief/tools/other_send", { arguments: {}, request: "req-00000001" })).json()).code).toBe("not_declared");
  expect(b.host.calls).toEqual([]);
  expect(b.executed()).toBe(0);
  expect(await b.writes()).toEqual([]);
});

test("a page's destructive tool is the owner's own press, sent with no review", async () => {
  const b = await setup();
  const r = await b.post("/api/pages/kit/tools/kit_delete", { arguments: {}, request: "req-00000002" });
  expect(r.status).toBe(200);
  expect(await b.writes()).toEqual([{ origin: { kind: "owner", user: b.user }, connection: "kit", tool: "kit_delete", state: "delivered" }]);
  expect(b.executed()).toBe(1);
  // A local or third-party module's frame could call it with no press: refused, nothing sent.
  const kit = b.x.facts.find((m) => m.name === "kit");
  if (kit) kit.tier = "third-party";
  const again = await b.post("/api/pages/kit/tools/kit_delete", { arguments: {}, request: "req-00000003" });
  expect((await again.json()).code).toBe("destructive");
  expect(b.executed()).toBe(1);
});

test("a read tool runs through the host's read path and its proposal is never stored", async () => {
  const b = await setup();
  const r = await b.post("/api/pages/kit/tools/kit_status", { arguments: { full: true } });
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ proposal: [{ key: "kit_mode", value: "b" }] });
  expect(b.host.calls).toEqual([{ module: "kit", op: "read:kit.kit_status", input: { full: true } }]);
  expect(await b.x.rev("setting:kit_mode")).toBe(0);
  expect(await b.x.value("kit_mode")).toBe("a");
});

test("a page write is an owner write with a receipt", async () => {
  const b = await setup();
  const save = (body: unknown, cookie?: string) => b.post("/api/pages/kit/tools/kit_save", body, cookie);
  const first = await save({ arguments: { mode: "c" }, request: "req-00000001" });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ proposal: [{ key: "kit_mode", value: "c" }] });
  const rows = await b.writes();
  expect(rows).toEqual([{ origin: { kind: "owner", user: b.user }, connection: "kit", tool: "kit_save", state: "delivered" }]);
  // The executor sent it once, through the write record; the host's direct invoke was never used for it.
  expect(b.executed()).toBe(1);
  expect(b.host.calls).toEqual([]);
  // A retried press applies nothing twice; the same id with other arguments is refused.
  const again = await save({ arguments: { mode: "c" }, request: "req-00000001" });
  expect(again.status).toBe(200);
  expect(b.executed()).toBe(1);
  expect((await b.writes()).length).toBe(1);
  const other = await save({ arguments: { mode: "d" }, request: "req-00000001" });
  expect([other.status, (await other.json()).code]).toEqual([409, "duplicate"]);
  // A write without its press id, or without a session, is refused and records nothing.
  expect((await (await save({ arguments: {} })).json()).code).toBe("needs_request");
  expect((await save({ arguments: {}, request: "req-00000002" }, "")).status).toBe(401);
  expect((await b.writes()).length).toBe(1);
  expect(await b.x.rev("setting:kit_mode")).toBe(0);
});

test("proposal outside the page's keys refused at save", async () => {
  const b = await setup();
  const keys = allowedKeysOf(KIT, b.x.s.catalog(b.x.ws), b.x.facts);
  // Its module's own keys and the listed key of a module it requires; never another module's or a core one.
  expect(keys.sort()).toEqual(["dep_mode", "kit_agents", "kit_hosts", "kit_mode"]);
  const set = (key: string, value: unknown) => ({ subject: { kind: "setting" as const, key }, value, base: 0 });
  for (const key of ["other_mode", "autonomy"]) expect(await b.x.s.ownerSave(b.x.ws, b.user, [set("kit_mode", "b"), set(key, "off")], "page", keys)).toMatchObject({ code: "outside_page" });
  expect(await b.x.value("kit_mode")).toBe("a");
  expect(await b.x.s.ownerSave(b.x.ws, b.user, [set("kit_mode", "b")], "page", keys)).toMatchObject({ revision: expect.any(String) });
  expect(await b.x.value("kit_mode")).toBe("b");
});

// The host holds every call to the deadline the route gives it (modhost.test.ts), so a page that missed it arrives as a timeout.
test("a module page waiting on its host leaves Board routes answering, and its timeout is a 504", async () => {
  const b = await setup({ frameMs: 400 });
  let late: (r: InvokeResult) => void = () => {};
  b.host.serve = () => new Promise<InvokeResult>((r) => (late = r));
  const frame = b.get("/api/pages/kit/frame");
  await until("the frame call reaches the host", async () => b.host.deadlines.length > 0, 5_000);
  expect((await b.get("/api/session")).status).toBe(200);
  late({ error: "timeout", why: "no answer before the call's deadline" });
  const r = await frame;
  expect(b.host.deadlines).toEqual([400]);
  expect(r.status).toBe(504);
  expect((await r.json()).code).toBe("page_timeout");
});

test("a cleared secret key goes to validate and fails closed", async () => {
  const b = await setup();
  expect(await b.x.s.ownerSave(b.x.ws, b.user, [{ subject: { kind: "setting", key: "kit_hosts" }, value: [{ name: "web-1" }, { name: "Bad Key" }], base: 0 }], "board")).toMatchObject({ revision: expect.any(String) });
  const bodies: string[] = [];
  const put = async (body: unknown) => {
    const r = await b.post("/api/pages/kit/secret-maps", body);
    bodies.push(await r.clone().text());
    return r;
  };
  // Set: every field but the TOTP one, for a key the setting lists; the value goes to the store and never comes back.
  expect((await put({ secret: "kit_keys", key: "web-2", values: { private_key: SENTINEL } })).status).toBe(422);
  expect((await put({ secret: "kit_keys", key: "web-1", values: { seed: "x" } })).status).toBe(422);
  expect((await put({ secret: "kit_keys", key: "web-1", values: { private_key: SENTINEL, extra: "x" } })).status).toBe(422);
  expect(b.secrets.puts).toEqual([]);
  const ok = await put({ secret: "kit_keys", key: "web-1", values: { private_key: `${SENTINEL}\n` } });
  expect(ok.status).toBe(200);
  expect(b.secrets.puts).toEqual([{ key: "web-1", entry: { private_key: `${SENTINEL}\n` } }]);
  const list = await b.get("/api/pages/kit/secret-maps");
  bodies.push(await list.clone().text());
  expect((await list.json()).maps).toEqual([{ secret: "kit_keys", fields: KIT.secret_maps?.[0]?.fields, keys: [{ key: "web-1", set: true, listed: true }] }]);
  // The module's check sees the name, key and operation, never the value; an unreachable check refuses the clear.
  expect(b.x.validateCalls.at(-1)).toEqual({ module: "kit", input: { secret: { name: "kit_keys", op: "set", key: "web-1" } } });
  b.x.setValidator(async () => {
    throw new Error("worker down");
  });
  const clear = await put({ secret: "kit_keys", key: "web-1", values: null });
  expect([clear.status, (await clear.json()).code]).toEqual([422, "invalid"]);
  expect(b.x.validateCalls.at(-1)).toEqual({ module: "kit", input: { secret: { name: "kit_keys", op: "clear", key: "web-1" } } });
  expect(b.secrets.puts.length).toBe(1);
  expect(b.secrets.kitKeys()).toEqual(["web-1"]);
  // The module says the key is free: the clear goes through.
  b.x.setValidator(async () => ({ ok: true }));
  expect((await put({ secret: "kit_keys", key: "web-1", values: null })).status).toBe(200);
  expect(b.secrets.puts.at(-1)).toEqual({ key: "web-1", entry: null });
  expect((await put({ secret: "other_keys", key: "web-1", values: null })).status).toBe(404);
  // A secret whose shape declares fields is checked entry by entry; the refusal names the field, never the value.
  await b.x.addModule(moduleFacts("design", { secrets: { logins: { shape: { fields: [{ name: "username", pattern: "^[a-z]+$" }, { name: "password" }] } } }, settings: { design_apps: { title: "Apps", type: "array", entry: "name", default: [{ name: "acme" }] } } }), true);
  b.host.pages.push(page("design", { secret_maps: [{ secret: "logins", keys_from: "design_apps[].name", fields: [{ name: "username", label: "Username", kind: "text" }, { name: "password", label: "Password", kind: "password" }] }] }));
  const login = (username: string) => b.post("/api/pages/design/secret-maps", { secret: "logins", key: "acme", values: { username, password: SENTINEL } });
  const badLogin = await login("Bad User");
  bodies.push(await badLogin.clone().text());
  expect([badLogin.status, (await badLogin.json()).errors]).toEqual([422, [{ field: "username", message: "doesn't have the expected format" }]]);
  expect((await login("ok")).status).toBe(200);
  expect(b.secrets.puts.at(-1)).toEqual({ key: "acme", entry: { username: "ok", password: SENTINEL } });
  expect(bodies.some((t) => t.includes("SENTINEL"))).toBe(false);
});

test("a new module's own page works with no kernel change", async () => {
  const b = await setup();
  // A module the kernel has never seen, as third-party and as local: its declaration alone makes the page work.
  for (const [name, tier] of [["fresh", "third-party"], ["mine", "local"]] as const) {
    await b.x.addModule(moduleFacts(name, { tier, settings: { [`${name}_mode`]: { title: "Mode", default: "a" } } }), true);
    await b.x.tool(name, `${name}_status`, "read");
    const decl = page(name, { tools: [`${name}_status`] });
    b.host.pages.push(decl);
    b.host.serve = async (_m, op) =>
      op === `page:${name}` ? { ok: true, value: { contents: [{ uri: `ui://${name}/page`, mimeType: "text/html;profile=mcp-app", text: HTML }] } } : { ok: true, value: proposalOf([{ key: `${name}_mode`, value: "z" }]) };
    const frame = await b.get(`/api/pages/${name}/frame`);
    expect([frame.status, frame.headers.get("content-security-policy")]).toEqual([200, CSP]);
    const r = await b.post(`/api/pages/${name}/tools/${name}_status`, { arguments: {} });
    const [change] = (await r.json()).proposal;
    expect(change).toEqual({ key: `${name}_mode`, value: "z" });
    const saved = await b.x.s.ownerSave(b.x.ws, b.user, [{ subject: { kind: "setting", key: `${name}_mode` }, value: "z", base: 0 }], "page", allowedKeysOf(decl, b.x.s.catalog(b.x.ws), b.x.facts));
    expect(saved).toMatchObject({ revision: expect.any(String) });
    expect(await b.x.value(`${name}_mode`)).toBe("z");
  }
});

test("the reach card reads each way's setting and stored keys, never a value", async () => {
  const b = await setup();
  await b.x.q("insert into core.module_contributions (workspace_id, point, contributor, id, entry) values ($1, 'board.reach', 'kit', 'kit_app', $2)", [b.x.ws, JSON.stringify({ id: "kit_app", label: "Own app", kind: "app", setting: "kit_agents", secret_map: "kit_keys" })]);
  const reach = async (key: string) => {
    const r = await b.get(`/api/teammates/${key}/reach`);
    expect(r.status).toBe(200);
    return r.json();
  };
  // Not listed: off. Listed without tokens: waiting. Listed with its key stored: on. Manage opens the page keeping the map.
  expect(await reach("aria")).toEqual({ rows: [{ id: "kit:kit_app", label: "Own app", kind: "app", state: "off", detail: "Not set up", manage: { module: "kit", page: "kit" } }], address: false, bot: false });
  expect(await b.x.s.ownerSave(b.x.ws, b.user, [{ subject: { kind: "setting", key: "kit_agents" }, value: [{ agent: "aria" }], base: 0 }], "board")).toMatchObject({ revision: expect.any(String) });
  expect((await reach("aria")).rows[0]).toMatchObject({ state: "needs", detail: "Waiting for its app tokens" });
  await b.secrets.store("aria", { private_key: SENTINEL });
  b.setBot(true);
  const on = await reach("aria");
  expect([on.rows[0].state, on.bot, JSON.stringify(on).includes(SENTINEL)]).toEqual(["on", true, false]);
  expect((await b.at("/api/teammates/aria/reach")).status).toBe(401);
});

test("the reach card shows an app's own problem from the module's status view, and waits for a first connection without one", async () => {
  const b = await setup();
  await b.x.q("insert into core.module_contributions (workspace_id, point, contributor, id, entry) values ($1, 'board.reach', 'kit', 'kit_app', $2)", [b.x.ws, JSON.stringify({ id: "kit_app", label: "Own app", kind: "app", setting: "kit_agents", secret_map: "kit_keys", status_view: "kit_status" })]);
  expect(await b.x.s.ownerSave(b.x.ws, b.user, [{ subject: { kind: "setting", key: "kit_agents" }, value: [{ agent: "aria" }, { agent: "bo" }], base: 0 }], "board")).toMatchObject({ revision: expect.any(String) });
  await b.secrets.store("aria", { private_key: SENTINEL });
  await b.secrets.store("bo", { private_key: SENTINEL });
  const row = async (key: string) => ((await (await b.get(`/api/teammates/${key}/reach`)).json()) as { rows: { state: string; detail: string }[] }).rows[0];
  expect(await row("aria")).toMatchObject({ state: "needs", detail: "the bot token and the app-level token are from different apps" });
  // The list setting accepts bare keys too: the card knows such an entry.
  expect(await b.x.s.ownerSave(b.x.ws, b.user, [{ subject: { kind: "setting", key: "kit_agents" }, value: ["aria", "bo"], base: await b.x.rev("setting:kit_agents") }], "board")).toMatchObject({ revision: expect.any(String) });
  expect(await row("aria")).toMatchObject({ state: "needs", detail: "the bot token and the app-level token are from different apps" });
  // The module has said nothing of this one yet: tokens are stored, but nothing proves they work.
  expect(await row("bo")).toMatchObject({ state: "needs", detail: "Waiting for its first connection" });
});

test("a JSON-map secret lists its keys and writes one entry at a time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "maps-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const vault = fileVault(dir);
  const registry = { modules: new Map([["kit", { name: "kit", manifest: { secrets: { kit_keys: {} } } } as unknown as LoadedModule]]) };
  const maps = moduleSecrets({ vault, registry, creds: { put: async () => true, accounts: async () => [], remove: async () => undefined }, check: async () => undefined, rebind: async () => {}, changed: async () => {} });
  expect(maps.keys("kit", "kit_keys")).toEqual([]);
  await maps.ownerSaveEntry("kit", "kit_keys", "aria", { private_key: SENTINEL });
  await maps.ownerSaveEntry("kit", "kit_keys", "bob", { private_key: "b" });
  expect(maps.keys("kit", "kit_keys")).toEqual(["aria", "bob"]);
  await maps.ownerSaveEntry("kit", "kit_keys", "aria", null);
  expect([maps.keys("kit", "kit_keys"), JSON.parse(vault.get("secrets/kit/kit_keys") ?? "{}")]).toEqual([["bob"], { bob: { private_key: "b" } }]);
  expect(await maps.ownerSaveEntry("kit", "kit_keys", "Bad Key", null)).toMatchObject({ code: "invalid" });
});

test("the board's page may frame its own host name on any port (the module door), and no other", async () => {
  const web = mkdtempSync(join(tmpdir(), "ahq-board-web-"));
  writeFileSync(join(web, "index.html"), "<!doctype html><title>board</title>");
  const http = startHttp(boardListen({ port: 0, hostname: "127.0.0.1", webDir: web }));
  try {
    const csp = async (host: string) => (await fetch(`http://${host}:${new URL(http.url).port}/`)).headers.get("content-security-policy") ?? "";
    expect(await csp("localhost")).toContain("frame-src 'self' localhost:*;");
    expect(await csp("127.0.0.1")).toContain("frame-src 'self' 127.0.0.1:*;");
    expect(await csp("localhost")).toContain("frame-ancestors 'none'");
  } finally {
    await http.stop();
    rmSync(web, { recursive: true, force: true });
  }
});
