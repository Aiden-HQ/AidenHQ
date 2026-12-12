import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleSecretName, moduleSecrets, type LoadedModule } from "../../src/modhost/index.ts";
import { boardModulesWorld, boardWorld, closeBoards } from "../board-world.ts";
import { fileVault } from "../file-vault.ts";

// The Board's module pages through the running Board: each page's frame served by its module's worker under the sandbox CSP, the tools a
// page declares called as the owner's own press, a page's secret maps, and each teammate's "how to reach" card.

// Typed out, not imported: the frame's policy, byte for byte.
const CSP =
  "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const SENTINEL = "-----BEGIN SENTINEL KEY 7f3a9c-----";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await closeBoards();
});

// A module that serves a page, as a test writes it. `views` is the JavaScript expression the worker answers a page's frame with (`rest` is the page id, `n` how
// many frames it has served); `pages` is the manifest's `pages` block, `extra` more manifest, `tools` the worker's tools.
type Kit = { name?: string; pages?: string; extra?: string; read?: string[]; write?: string[]; destructive?: string[]; frame?: string; tools?: string };
function kit(o: Kit = {}) {
  const name = o.name ?? "kit";
  const reads = o.read ?? ["kit_status", "kit_undeclared"];
  const writes = o.write ?? ["kit_save"];
  const destructive = o.destructive ?? ["kit_delete"];
  const all = [...reads, ...writes, ...destructive];
  const frame = o.frame ?? `({ contents: [{ uri: "ui://${name}/page", mimeType: "text/html;profile=mcp-app", text: "<!doctype html><title>" + rest + "</title>" }] })`;
  const manifest = `protocol: 2
version: 1.0.0
core: ^2.0.0
name: ${name}
title: ${name}
description: A module written by a test.
requires:
  - board
worker: { entry: src/main.ts }
connections:
  ${name}:
    transport: { kind: worker }
    returns: untrusted
    tools: { read: [${reads.join(", ")}], write: [${writes.join(", ")}], destructive: [${destructive.join(", ")}] }
    sends: { ${[...writes, ...destructive].map((t) => `${t}: { none: "a test write" }`).join(", ")} }
${o.pages ?? `pages:\n  ${name}: { title: ${name}, icon: list, order: 10, connection: ${name}, view: "ui://${name}/page", tools: [${all.join(", ")}, kit_ghost] }\n`}${o.extra ?? ""}`;
  const proposal = (v: string) => `({ _aidenhq: { settings_change: [{ key: "kit_mode", value: "${v}" }] } })`;
  const impl = o.tools ?? `kit_status: async () => ${proposal("b")}, kit_undeclared: async () => ({}), kit_save: async () => ${proposal("c")}, kit_delete: async () => ({ ok: true })`;
  const described = all.map((t) => `${t}: { description: "A tool.", input_schema: { type: "object", additionalProperties: true } }`).join(", ");
  const worker = `import { defineModule } from "@aidenhq/core-sdk";
let n = 0;
export default defineModule({
  ops: { page: (rest) => { n++; return ${frame}; } },
  tools: { ${JSON.stringify(name)}: { ${impl} } },
  hooks: { tools: () => ({ ${JSON.stringify(name)}: { ${described} } }) },
});
`;
  return { manifest, worker };
}
const SETTINGS = `settings:
  kit_mode: { title: Mode, default: a }
  kit_hosts: { title: Hosts, type: array, entry: name, default: [] }
  kit_agents: { title: Agents with their own app, type: array, entry: agent, default: [] }
  kit_logins: { title: Logins, type: array, entry: name, default: [{ name: acme }] }
secrets:
  kit_keys: { header: authorization, hosts: [kit.invalid] }
  logins:
    header: authorization
    hosts: [kit.invalid]
    shape: { fields: [{ name: username, pattern: "^[a-z]+$" }, { name: password }] }
`;
const KIT_PAGE = (extra = "") => `pages:
  kit:
    title: kit
    icon: list
    order: 10
    connection: kit
    view: "ui://kit/page"
    tools: [kit_status, kit_save, kit_delete, kit_ghost]
    settings: [kit_mode, kit_hosts]
    secret_maps:
      - secret: kit_keys
        keys_from: "kit_hosts[].name"
        fields:
          - { name: private_key, label: Private key, kind: key, maxLength: 4096 }
          - { name: seed, label: TOTP seed, kind: totp }
      - secret: logins
        keys_from: "kit_logins[].name"
        fields:
          - { name: username, label: Username, kind: text }
          - { name: password, label: Password, kind: password }
${extra}`;
const REACH = `contributes:
  board.reach?:
    - { id: kit_app, label: Own app, kind: app, setting: kit_agents, secret_map: kit_keys }
`;

async function world(mods: Record<string, { manifest: string; worker?: string }> = { kit: kit({ pages: KIT_PAGE(), extra: SETTINGS + REACH }) }, local?: Record<string, { manifest: string; worker?: string }>) {
  const w = await boardModulesWorld(mods, local ? { local } : {});
  cleanups.push(() => w.close());
  const cookie = await w.cookie();
  const at = (path: string, init: RequestInit = {}) => fetch(`${w.http.url}${path}`, { redirect: "manual", ...init });
  const get = (path: string, c = cookie) => at(path, { headers: { cookie: c } });
  const post = (path: string, body: unknown, c = cookie) => at(path, { method: "POST", headers: { cookie: c, origin: w.http.url, "content-type": "application/json" }, body: JSON.stringify(body) });
  const writes = () => w.q("select origin, connection, tool, state from core.writes where workspace_id = $1 order by created_at", [w.ws]);
  const save = (key: string, value: unknown, base = 0) => w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "setting", key }, value, base }], "board");
  const value = async (key: string) => (await w.core.settings.read(w.ws, [{ kind: "setting", key }]))[0];
  return { w, at, get, post, writes, save, value, cookie };
}

test("no session, no page route", async () => {
  const b = await world();
  const routes: [string, string][] = [["GET", "/api/pages"], ["GET", "/api/pages/kit/frame"], ["POST", "/api/pages/kit/tools/kit_status"], ["GET", "/api/pages/kit/secret-maps"], ["POST", "/api/pages/kit/secret-maps"], ["GET", "/api/teammates/aria/reach"]];
  for (const [method, path] of routes) {
    const res = await b.at(path, { method, headers: { "content-type": "application/json", origin: "http://x" }, ...(method === "GET" ? {} : { body: "{}" }) });
    expect([method, path, res.status]).toEqual([method, path, 401]);
  }
  expect(await b.writes()).toEqual([]);
});

test("frame CSP is exact, and a view served under another type is never framed", async () => {
  const b = await world({ kit: kit({ pages: KIT_PAGE(), extra: SETTINGS }), odd: kit({ name: "odd", read: ["odd_status"], write: [], destructive: [], frame: `({ contents: [{ uri: "ui://odd/page", mimeType: "text/html", text: "<!doctype html><title>odd</title>" }] })`, tools: "odd_status: async () => ({})" }) });
  const r = await b.get("/api/pages/kit/frame");
  expect(r.status).toBe(200);
  expect(r.headers.get("content-security-policy")).toBe(CSP);
  expect(r.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  expect(r.headers.get("cache-control")).toBe("private, no-store");
  expect(r.headers.get("content-type")?.replace(/\s/g, "").startsWith("text/html;profile=mcp-app")).toBe(true);
  expect(await r.text()).toBe("<!doctype html><title>kit</title>");
  // Without a session there is no frame; an unknown page is not found.
  expect((await b.at("/api/pages/kit/frame")).status).toBe(401);
  expect((await b.get("/api/pages/nope/frame")).status).toBe(404);
  const wrong = await b.get("/api/pages/odd/frame");
  expect(wrong.status).toBe(502);
  expect(wrong.headers.get("content-security-policy")).not.toBe(CSP);
  expect(await wrong.text()).not.toContain("<title>odd</title>");
});

test("a static page's frame is asked of its module once; any other page is asked every time", async () => {
  const counted = `({ contents: [{ uri: "ui://${"fixed"}/page", mimeType: "text/html;profile=mcp-app", text: "<!doctype html><title>" + rest + " " + n + "</title>" }] })`;
  const b = await world({
    fixed: kit({ name: "fixed", read: ["fixed_status"], write: [], destructive: [], frame: counted, tools: "fixed_status: async () => ({})", pages: `pages:\n  fixed: { title: Fixed, icon: list, order: 5, connection: fixed, view: "ui://fixed/page", static: true, tools: [fixed_status] }\n  moving: { title: Moving, icon: list, order: 6, connection: fixed, view: "ui://fixed/page", tools: [fixed_status] }\n` }),
  });
  // The text carries how many frames the module has served: the static page's never moves, the other's grows by one each time.
  const served = async (id: string) => Number(/(\d+)<\/title>/.exec(await (await b.get(`/api/pages/${id}/frame`)).text())?.[1]);
  const first = await served("fixed");
  expect([await served("fixed"), await served("fixed")]).toEqual([first, first]);
  const moving = await served("moving");
  expect([await served("moving"), await served("moving")]).toEqual([moving + 1, moving + 2]);
  expect(await served("fixed")).toBe(first);
});

test("the frame inlines the shared page kit where a view puts its markers, and nowhere else", async () => {
  const view = "<!doctype html><style>/*kit:css*/ .x{}</style><script>/*kit:js*/ start()</script>";
  const b = await world({ kit: kit({ pages: KIT_PAGE(), extra: SETTINGS, frame: `({ contents: [{ uri: "ui://kit/page", mimeType: "text/html;profile=mcp-app", text: ${JSON.stringify(view)} }] })` }) });
  const html = await (await b.get("/api/pages/kit/frame")).text();
  expect(html).not.toContain("/*kit:");
  // The kit's bridge (it answers the host's ui/flush and speaks tools/call) and its stylesheet are in the page, around the view's own parts.
  expect(html).toContain("ui/initialize");
  expect(html).toContain(".card {");
  expect(html).toContain(".x{}");
  expect(html).toContain("start()");
});

test("a tool the page doesn't list, or lists and its module doesn't serve, is refused", async () => {
  const b = await world();
  const call = (tool: string) => b.post(`/api/pages/kit/tools/${tool}`, { arguments: {}, request: "req-00000001" });
  // Not on the page's list, even though its connection serves it; on the list but not served.
  for (const tool of ["kit_undeclared", "kit_ghost"]) {
    const r = await call(tool);
    expect([tool, r.status, (await r.json()).code]).toEqual([tool, 422, "not_declared"]);
  }
  expect(await b.writes()).toEqual([]);
});

test("a page's destructive tool is the owner's own press, sent with no review", async () => {
  const b = await world();
  const r = await b.post("/api/pages/kit/tools/kit_delete", { arguments: {}, request: "req-00000002" });
  expect(r.status).toBe(200);
  expect(await b.writes()).toEqual([{ origin: { kind: "owner", user: b.w.ownerId }, connection: "kit", tool: "kit_delete", state: "delivered" }]);
});

test("a destructive page tool is refused for a module that is not official: no press sends it", async () => {
  const b = await world({}, { kit: kit({ pages: KIT_PAGE() }) });
  const r = await b.post("/api/pages/kit/tools/kit_delete", { arguments: {}, request: "req-00000003" });
  expect([r.status, (await r.json()).code]).toEqual([422, "destructive"]);
  expect(await b.writes()).toEqual([]);
});

test("a read tool's settings proposal is answered, never stored", async () => {
  const b = await world();
  const r = await b.post("/api/pages/kit/tools/kit_status", { arguments: { full: true } });
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ proposal: [{ key: "kit_mode", value: "b" }] });
  expect(await b.value("kit_mode")).toMatchObject({ rev: 0, value: "a" });
  expect(await b.writes()).toEqual([]);
});

test("a page write is an owner write with a receipt", async () => {
  const b = await world();
  const save = (body: unknown, cookie?: string) => b.post("/api/pages/kit/tools/kit_save", body, cookie);
  const first = await save({ arguments: { mode: "c" }, request: "req-00000001" });
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ proposal: [{ key: "kit_mode", value: "c" }] });
  expect(await b.writes()).toEqual([{ origin: { kind: "owner", user: b.w.ownerId }, connection: "kit", tool: "kit_save", state: "delivered" }]);
  // A retried press applies nothing twice; the same id with other arguments is refused.
  const again = await save({ arguments: { mode: "c" }, request: "req-00000001" });
  expect(again.status).toBe(200);
  expect((await b.writes()).length).toBe(1);
  const other = await save({ arguments: { mode: "d" }, request: "req-00000001" });
  expect([other.status, (await other.json()).code]).toEqual([409, "duplicate"]);
  // A write without its press id, or without a session, is refused and records nothing.
  expect((await (await save({ arguments: {} })).json()).code).toBe("needs_request");
  expect((await save({ arguments: {}, request: "req-00000002" }, "")).status).toBe(401);
  expect((await b.writes()).length).toBe(1);
  expect(await b.value("kit_mode")).toMatchObject({ rev: 0, value: "a" });
});

test("a cleared secret key is stored as an entry at a time, and the value never comes back", async () => {
  const b = await world();
  expect(await b.save("kit_hosts", [{ name: "web-1" }, { name: "Bad Key" }])).toMatchObject({ revision: expect.any(String) });
  const bodies: string[] = [];
  const put = async (body: unknown) => {
    const r = await b.post("/api/pages/kit/secret-maps", body);
    bodies.push(await r.clone().text());
    return r;
  };
  const stored = () => JSON.parse(b.w.vault.vault.get(moduleSecretName("kit", "kit_keys")) || "{}");
  // Set: every field but the TOTP one, for a key the setting lists; the value goes to the store and never comes back.
  expect((await put({ secret: "kit_keys", key: "web-2", values: { private_key: SENTINEL } })).status).toBe(422);
  expect((await put({ secret: "kit_keys", key: "web-1", values: { seed: "x" } })).status).toBe(422);
  expect((await put({ secret: "kit_keys", key: "web-1", values: { private_key: SENTINEL, extra: "x" } })).status).toBe(422);
  expect(stored()).toEqual({});
  const ok = await put({ secret: "kit_keys", key: "web-1", values: { private_key: `${SENTINEL}\n` } });
  expect(ok.status).toBe(200);
  expect(stored()).toEqual({ "web-1": { private_key: `${SENTINEL}\n` } });
  const list = await b.get("/api/pages/kit/secret-maps");
  bodies.push(await list.clone().text());
  expect(((await list.json()) as { maps: { secret: string; keys: unknown[] }[] }).maps.find((m) => m.secret === "kit_keys")?.keys).toEqual([{ key: "web-1", set: true, listed: true }]);
  // A clear works for any stored key; a secret the page doesn't keep is not found.
  expect((await put({ secret: "kit_keys", key: "web-1", values: null })).status).toBe(200);
  expect(stored()).toEqual({});
  expect((await put({ secret: "other_keys", key: "web-1", values: null })).status).toBe(404);
  // A secret whose shape declares fields is checked entry by entry; the refusal names the field, never the value.
  const login = (username: string) => b.post("/api/pages/kit/secret-maps", { secret: "logins", key: "acme", values: { username, password: SENTINEL } });
  const badLogin = await login("Bad User");
  bodies.push(await badLogin.clone().text());
  expect([badLogin.status, ((await badLogin.json()) as { errors: unknown }).errors]).toEqual([422, [{ field: "username", message: "doesn't have the expected format" }]]);
  expect((await login("ok")).status).toBe(200);
  expect(JSON.parse(b.w.vault.vault.get(moduleSecretName("kit", "logins")) || "{}")).toEqual({ acme: { username: "ok", password: SENTINEL } });
  expect(bodies.some((t) => t.includes("SENTINEL"))).toBe(false);
});

test("the reach card reads each way's setting and stored keys, never a value", async () => {
  const b = await world();
  const reach = async (key: string) => {
    const r = await b.get(`/api/teammates/${key}/reach`);
    expect(r.status).toBe(200);
    return r.json();
  };
  // Not listed: off. Listed without tokens: waiting. Listed with its key stored: on. Manage opens the page keeping the map.
  expect(await reach("aria")).toEqual({ rows: [{ id: "kit:kit_app", label: "Own app", kind: "app", state: "off", detail: "Not set up", manage: { module: "kit", page: "kit" } }], address: false, bot: false });
  expect(await b.save("kit_agents", [{ agent: "aria" }])).toMatchObject({ revision: expect.any(String) });
  expect((await reach("aria")).rows[0]).toMatchObject({ state: "needs", detail: "Waiting for its app tokens" });
  // A bare key lists the teammate too.
  expect(await b.save("kit_hosts", [{ name: "aria" }])).toMatchObject({ revision: expect.any(String) });
  expect((await b.post("/api/pages/kit/secret-maps", { secret: "kit_keys", key: "aria", values: { private_key: SENTINEL } })).status).toBe(200);
  const on = await reach("aria");
  expect([on.rows[0].state, JSON.stringify(on).includes(SENTINEL)]).toEqual(["on", false]);
  expect((await b.at("/api/teammates/aria/reach")).status).toBe(401);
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
  const w = await boardWorld({ board: { listen: { port: 0, hostname: "127.0.0.1", webDir: web } } });
  try {
    const csp = async (host: string) => (await fetch(`http://${host}:${new URL(w.http.url).port}/`)).headers.get("content-security-policy") ?? "";
    expect(await csp("localhost")).toContain("frame-src 'self' localhost:*;");
    expect(await csp("127.0.0.1")).toContain("frame-src 'self' 127.0.0.1:*;");
    expect(await csp("localhost")).toContain("frame-ancestors 'none'");
  } finally {
    await w.close();
    rmSync(web, { recursive: true, force: true });
  }
});
