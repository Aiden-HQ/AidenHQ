import { afterEach, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { z } from "zod";
import { join } from "node:path";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { boardPart, firstRunRoutes, issueSetupLink } from "../../src/board/index.ts";
import { createModels, createOpenRouter } from "../../src/models/index.ts";
import { fakeServer, listed } from "../fake-openrouter.ts";
import { world } from "../fixture.ts";
import { hostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

test("startCore with the board serves sign-in, the session, Home, Settings and the live stream on its one listener", async () => {
  const w = await world({ parts: { board: boardPart }, board: { listen: { port: 0, hostname: "127.0.0.1" }, pingMs: 50 } });
  cleanups.push(() => w.close());
  const http = w.core.http;
  if (!http) throw new Error("the board option starts the listener");
  // The fixture's owner has no password; this one signs in for real.
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  if (typeof (await w.core.identity.signUp(w.ws, owner)) !== "string") throw new Error("sign-up failed");
  const enrolled = await w.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const at = (path: string, init: RequestInit = {}) => fetch(`${http.url}${path}`, { redirect: "manual", ...init });

  expect((await at("/api/session")).status).toBe(401);
  const signed = await at("/api/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  expect(signed.status).toBe(200);
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");

  const session = await at("/api/session", { headers: { cookie } });
  expect(session.status).toBe(200);
  expect(await session.json()).toMatchObject({ role: "owner", ready: true, login: "password" });
  const home = await at("/api/home", { headers: { cookie } });
  expect(home.status).toBe(200);
  expect(await home.json()).toMatchObject({ needs: { total: 0 } });
  expect((await at("/api/settings", { headers: { cookie } })).status).toBe(200);
  // Get started finishes once, through the work module's after_setup runner.
  const finish = () => at("/api/get-started", { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: "{}" });
  expect((await finish()).status).toBe(200);
  expect((await w.q("select onboarded_at is not null as done from core.workspaces where id = $1", [w.ws]))[0]?.done).toBe(true);
  expect((await finish()).status).toBe(200);

  const ac = new AbortController();
  const events = await at("/api/events", { headers: { cookie }, signal: ac.signal });
  expect(events.status).toBe(200);
  expect(events.headers.get("content-type")).toStartWith("text/event-stream");
  const reader = events.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  // Its first frame names where it stands (an id-only checkpoint) or is a ping.
  expect(first).toMatch(/^(id|event): /);
  ac.abort();
  await reader.cancel().catch(() => undefined);
  // Nothing the Board doesn't serve is answered by it as a page.
  expect((await at("/c/glean/nothing", { headers: { cookie } })).status).toBe(404);
  // The owner MCP is mounted behind its bearer gate; the session cookie never opens it.
  const mcp = await at("/mcp", { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: "{}" });
  expect([mcp.status, mcp.headers.get("www-authenticate")?.startsWith("Bearer ")]).toEqual([401, true]);
  // Module pages answer from the session; no page is offered until manifests declare them.
  expect((await at("/api/pages/kit/frame", { headers: { cookie } })).status).toBe(404);
});

test("startCore without the board starts no listener", async () => {
  const w = await world();
  cleanups.push(() => w.close());
  expect(w.core.http).toBeUndefined();
});

test("with the module host, 3a's sign-in routes and the Board answer on the same origin", async () => {
  const h = await hostWorld({ parts: { board: boardPart }, withBoard: true });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  // 3a's own route, registered on the listener, answers before the Board's catch-all.
  const signin = await fetch(`${http.url}/c/probe/auth/status`);
  expect(signin.status).toBe(401);
  expect(await signin.json()).toMatchObject({ kind: "refused", code: "not_owner" });
  const session = await fetch(`${http.url}/api/session`);
  expect(session.status).toBe(401);
  expect(await session.json()).not.toHaveProperty("kind");
});

test("an owner-added connection saved through the mounted Board shows under Added by you", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
  cleanups.push(() => vendor.close());
  const h = await hostWorld({ parts: { board: boardPart }, withBoard: true, dirs: { official: "/nonexistent" }, net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }) });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const cookie = await signIn(h, http.url);
  const post = (path: string, body: unknown) => fetch(`${http.url}${path}`, { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: JSON.stringify(body) });

  const tried = await post("/api/connections/added/try", { kind: "mcp", url: vendor.url, auth: { mode: "none" } });
  expect(await tried.json()).toMatchObject({ ok: true, tools: [{ name: "search", proposed: "read" }] });
  const saved = await post("/api/connections/added", { name: "notes", label: "Notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: [{ name: "search", class: "read", on: true }] });
  expect(saved.status).toBe(200);
  const list = (await (await fetch(`${http.url}/api/connections`, { headers: { cookie } })).json()) as { added: { name: string; title: string }[]; tiles: { name: string }[] };
  expect(list.added).toEqual([expect.objectContaining({ name: "notes", title: "Notes" })]);
  expect(list.tiles.some((t) => t.name === "notes")).toBe(false);
  // A stale save is a conflict the web can tell apart.
  expect((await post("/api/connections/added", { name: "notes", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools: [] })).status).toBe(409);
}, 60_000);

test("an added connection's key stays out of every read and log, its grants save on each agent's revision, and removal takes them", async () => {
  const KEY = "Bearer sk-live-NEVER-STORED-IN-VIEWS";
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "post", inputSchema: { type: "object" } }], headers: true });
  cleanups.push(() => vendor.close());
  const h = await hostWorld({ parts: { board: boardPart }, withBoard: true, dirs: { official: "/nonexistent" }, net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }) });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const cookie = await signIn(h, http.url);
  const post = (path: string, body: unknown, c: string | undefined = cookie) => fetch(`${http.url}${path}`, { method: "POST", headers: { ...(c ? { cookie: c } : {}), origin: http.url, "content-type": "application/json" }, body: JSON.stringify(body) });
  const get = async (path: string): Promise<unknown> => (await fetch(`${http.url}${path}`, { headers: { cookie } })).json();
  const Grants = z.object({ grants: z.array(z.object({ id: z.string(), rev: z.number(), tools: z.array(z.object({ name: z.string(), granted: z.boolean() })) })) });
  const grantsOnPage = async () => Grants.parse(await get("/api/agents/alpha")).grants;
  const alpha = await h.agent("alpha");
  const def = { name: "vault", kind: "mcp", url: vendor.url, auth: { mode: "header", header: "authorization" }, tools: [{ name: "search", class: "read", on: true }, { name: "post", class: "write", on: true }] };

  // Only the owner's session adds one, tries one or removes one.
  expect((await post("/api/connections/added", { ...def, value: KEY }, "")).status).toBe(401);
  expect((await post("/api/connections/added/try", { kind: "mcp", url: vendor.url, auth: def.auth, value: KEY }, "")).status).toBe(401);

  // Try sends the key to the vendor for this try only; nothing is stored.
  const tried = await post("/api/connections/added/try", { kind: "mcp", url: vendor.url, auth: def.auth, value: KEY });
  expect(await tried.json()).toMatchObject({ ok: true, tools: [{ name: "search", proposed: "read" }, { name: "post" }] });
  expect(await h.q("select count(*)::int as n from core.added_connections")).toEqual([{ n: 0 }]);

  const saved = await post("/api/connections/added", { ...def, value: KEY });
  expect(saved.status).toBe(200);
  const first = z.object({ revision: z.number() }).parse(await saved.json()).revision;
  // The key is in the credential store, never in a response, a row the Board reads or the event log.
  const list = JSON.stringify(await get("/api/connections"));
  expect(list).not.toContain("NEVER-STORED");
  expect(await h.q("select 1 from core.added_connections where def::text like '%NEVER-STORED%'")).toEqual([]);
  expect(await h.q("select 1 from events.log where body::text like '%NEVER-STORED%'")).toEqual([]);
  expect((await h.host.credentials.headers({ connection: "vault", account: "default" }))?.headers.authorization).toBe(KEY);

  // Grants are settings saves on each agent's revision: the agent's page lists the new connection's tools before any grant.
  const Access = z.object({ agents: z.array(z.object({ id: z.string(), rev: z.number(), tools: z.array(z.object({ name: z.string(), class: z.string(), granted: z.boolean() })) })) });
  // The editor's one read: every agent's tools on this connection with the revision a save is on, held or not.
  const alphaAccess = async () => Access.parse(await get("/api/connections/added/vault/access")).agents.find((a) => a.id === alpha);
  expect(await alphaAccess()).toMatchObject({ rev: 0, tools: [{ name: "post", class: "write", granted: false }, { name: "search", class: "read", granted: false }] });
  const before = await grantsOnPage();
  expect(before.find((g) => g.id === "vault")).toMatchObject({ rev: 0, tools: [{ name: "post", granted: false }, { name: "search", granted: false }] });
  const grant = (value: string[], base: number) => post("/api/settings", { changes: [{ subject: { kind: "grant", agent: alpha, connection: "vault" }, value, base }] });
  expect((await grant(["search"], 0)).status).toBe(200);
  expect(await h.q("select tool from core.grants where connection = 'vault' order by tool")).toEqual([{ tool: "search" }]);
  expect(await alphaAccess()).toMatchObject({ rev: 1, tools: [{ name: "post", granted: false }, { name: "search", granted: true }] });
  // A stale save is refused, not applied over a newer one.
  expect((await grant(["search", "post"], 0)).status).toBe(409);
  // Taking the last grant away leaves the connection to edit again.
  expect((await grant([], 1)).status).toBe(200);
  expect((await grantsOnPage()).some((g) => g.id === "vault")).toBe(true);
  expect((await grant(["search"], 2)).status).toBe(200);

  // A replace sends no key, so the stored one stays; a stale revision is a conflict.
  const replaced = await post("/api/connections/added", { ...def, label: "Vault", revision: first });
  expect(replaced.status).toBe(200);
  const second = z.object({ revision: z.number() }).parse(await replaced.json()).revision;
  expect((await h.host.credentials.headers({ connection: "vault", account: "default" }))?.headers.authorization).toBe(KEY);
  expect((await post("/api/connections/added", { ...def, revision: first })).status).toBe(409);
  expect((await post("/api/connections/added/vault/remove", { revision: first })).status).toBe(409);

  // A tool served in another class loses its grants in the same step; the others keep theirs.
  expect((await grant(["post", "search"], 3)).status).toBe(200);
  const moved = await post("/api/connections/added", { ...def, tools: [{ name: "search", class: "read", on: true }, { name: "post", class: "destructive", on: true }], revision: second });
  expect(moved.status).toBe(200);
  expect(await h.q("select tool from core.grants where connection = 'vault' order by tool")).toEqual([{ tool: "search" }]);
  // An editor opened before still holds the old revision: its save is refused, not put back under the new class.
  expect((await grant(["post", "search"], 4)).status).toBe(409);
  const third = z.object({ revision: z.number() }).parse(await moved.json()).revision;
  // A connection with no tool on still carries each agent's revision, so its next grant is on the right base.
  const dark = await post("/api/connections/added", { ...def, tools: [{ name: "search", class: "read", on: false }, { name: "post", class: "destructive", on: false }], revision: third });
  expect(dark.status).toBe(200);
  const off = z.object({ revision: z.number() }).parse(await dark.json()).revision;
  expect(await alphaAccess()).toMatchObject({ rev: 6, tools: [] });

  // Removal takes the connection, its credential and every grant.
  expect((await post("/api/connections/added/vault/remove", { revision: off })).status).toBe(200);
  expect(await h.q("select 1 from core.grants where connection = 'vault'")).toEqual([]);
  expect(JSON.stringify(await get("/api/connections"))).not.toContain("vault");
}, 90_000);

// Signs the fixture's owner in for real on the mounted Board and returns the session cookie.
async function signIn(h: Awaited<ReturnType<typeof hostWorld>>, url: string): Promise<string> {
  await h.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [h.ownerId]));
  if (typeof (await h.core.identity.signUp(h.ws, owner)) !== "string") throw new Error("sign-up failed");
  const enrolled = await h.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${url}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  return signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
}

test("a module's setup flow and a pasted secret go through the mounted Board to its worker and the vault", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-setup-"));
  mkdirSync(join(root, "kit", "src"), { recursive: true });
  writeFileSync(
    join(root, "kit", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: kit
title: Kit
description: A setup flow written by a test.
worker: { entry: src/main.ts }
connections:
  kit_api:
    transport: { kind: mcp, url: "https://kit.example.test/mcp", auth: { kind: oauth, register: preregistered, client: { id_secret: kit_client_id }, scopes: { always: ["kit.read", "kit.write"] } } }
    tools: { read: [] }
  kit_bot:
    transport: { kind: http, base: "https://kit.example.test", auth: { kind: header, header: authorization, secret: kit_bot_token, prefix: "Bearer " } }
    tools: { read: [] }
signins:
  - { id: kit, label: Kit, connection: kit_api, route: {}, missing: Kit is not connected., stopped: Kit stopped. }
setup_flows:
  - id: app
    label: App
    steps:
      - { id: way, kind: choose, values: [own, org], op: "setup:app.way" }
      - id: kit_client_id
        kind: paste
        secret: kit_client_id
        title: Register the app
        text: "1. {#client} Register this redirect: \`{redirect_url}\`, with the scopes {scopes}. When allowed, {callback_note}"
      - { id: forget, kind: action, op: "setup:app.forget", forget: [kit_client_id] }
      - { id: kit_bot_token, kind: paste, secret: kit_bot_token, title: Bot token, text: Paste the bot token. }
      - { id: forget_bot, kind: action, op: "setup:app.forget_bot", forget: [kit_bot_token] }
`,
  );
  writeFileSync(join(root, "kit", "src", "main.ts"), `import { defineModule } from "@aidenhq/core-sdk";\nexport default defineModule({ setup: { app: { way: (input) => ({ chose: input.way }), forget: () => ({ forgot: true }), forget_bot: () => ({ forgot: true }) } }, hooks: { validate: (input) => (input.secret?.name === \"kit_client_id\" && input.secret.op === \"clear\" ? { ok: false, errors: [{ field: \"kit_client_id\", message: \"the app still uses it\" }] } : { ok: true }) } });\n`);
  const h = await hostWorld({ parts: { board: boardPart }, withBoard: true, dirs: { official: root }, livenessMs: 10_000 });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const cookie = await signIn(h, http.url);
  const post = (path: string, body: unknown) => fetch(`${http.url}${path}`, { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: JSON.stringify(body) });

  const flows = await fetch(`${http.url}/api/connections/setup/kit`, { headers: { cookie } });
  // The step's text arrives with the redirect address, the scopes and the callback note filled in; the sign-in's route rides beside it.
  expect(await flows.json()).toEqual({
    module: "kit",
    redirect: { url: "http://localhost:3121/kit/callback", via: "loopback" },
    flows: [
      {
        id: "app",
        label: "App",
        steps: [
          { id: "way", kind: "choose", values: ["own", "org"] },
          { id: "kit_client_id", kind: "paste", title: "Register the app", text: expect.stringMatching(/^1\. \{#client\} Register this redirect: `http:\/\/localhost:3121\/kit\/callback`, with the scopes `kit\.read`\n   `kit\.write`\. When allowed, the tab comes back to this board and connects by itself/), secret: "kit_client_id" },
          { id: "forget", kind: "action" },
          { id: "kit_bot_token", kind: "paste", title: "Bot token", text: "Paste the bot token.", secret: "kit_bot_token" },
          { id: "forget_bot", kind: "action" },
        ],
      },
    ],
  });
  const chose = await post("/api/connections/setup/kit", { flow: "app", step: "way", input: { way: "own" } });
  expect(await chose.json()).toEqual({ result: { chose: "own" } });
  const pasted = await post("/api/connections/setup/kit", { flow: "app", step: "kit_client_id", input: { value: "client-from-setup" } });
  expect(await pasted.json()).toEqual({ result: { saved: "kit_client_id" } });
  expect(h.vault.vault.get("secrets/kit/kit_client_id")).toBe("client-from-setup");

  const saved = await post("/api/secrets", { module: "kit", secret: "kit_client_id", value: "client-pasted-NEVER-RETURNED" });
  expect(saved.status).toBe(200);
  const body = await saved.text();
  expect(body).not.toContain("NEVER-RETURNED");
  expect(h.vault.vault.get("secrets/kit/kit_client_id")).toBe("client-pasted-NEVER-RETURNED");
  // A pasted token a connection signs with makes that connection usable and connected; an empty value clears it.
  expect((await post("/api/secrets", { module: "kit", secret: "kit_bot_token", value: "bot-token-NEVER-RETURNED" })).status).toBe(200);
  expect((await h.host.credentials.get("kit_bot"))?.value).toBe("bot-token-NEVER-RETURNED");
  expect((await h.host.credentials.headers({ connection: "kit_bot", account: "default" }))?.headers).toEqual({ authorization: "Bearer bot-token-NEVER-RETURNED" });
  expect((await h.q("select status from core.connections where name = 'kit_bot'"))[0]).toEqual({ status: "connected" });
  expect((await post("/api/secrets", { module: "kit", secret: "kit_bot_token", value: "" })).status).toBe(200);
  expect(await h.host.credentials.get("kit_bot")).toBeUndefined();
  expect((await h.q("select status from core.connections where name = 'kit_bot'"))[0]).toEqual({ status: "needs_connect" });
  expect(h.vault.vault.get("secrets/kit/kit_bot_token")).toBeUndefined();
  // A token too short to keep out of the vendor's answers is refused and never written.
  expect((await post("/api/secrets", { module: "kit", secret: "kit_bot_token", value: "abc" })).status).toBe(422);
  expect(h.vault.vault.get("secrets/kit/kit_bot_token")).toBeUndefined();
  expect(await h.host.credentials.get("kit_bot")).toBeUndefined();
  // One saved before keys had a floor reads as signed out, so the owner is asked for a new one.
  await h.host.credentials.put("kit_bot", "default", { access_token: "abc" });
  expect(await h.host.credentials.get("kit_bot")).toBeUndefined();
  expect(await h.host.credentials.unbound("kit_bot")).toBe(true);
  await h.host.credentials.remove("kit_bot", "default");
  // A secret the module doesn't declare is never written.
  expect((await post("/api/secrets", { module: "kit", secret: "other_secret", value: "x" })).status).toBe(404);
  expect(h.vault.vault.get("secrets/kit/other_secret")).toBeUndefined();

  // An organisation's shared value goes over the owner's own and gives it back; a refused share writes nothing.
  const own = () => h.vault.vault.get("secrets/kit/kit_client_id");
  expect(await h.host.secrets.shareSet([{ module: "kit", secret: "kit_client_id", value: "org-a" }, { module: "kit", secret: "undeclared", value: "x" }], [])).toMatchObject({ code: "not_found" });
  expect(own()).toBe("client-pasted-NEVER-RETURNED");
  expect(await h.host.secrets.shareSet([{ module: "kit", secret: "kit_client_id", value: "org-a" }], [])).toEqual({ ok: true });
  expect(own()).toBe("org-a");
  expect(await h.host.secrets.shareSet([{ module: "kit", secret: "kit_client_id", value: "org-b" }], [])).toEqual({ ok: true });
  expect(await h.host.secrets.shareSet([], [{ module: "kit", secret: "kit_client_id" }])).toEqual({ ok: true });
  expect(own()).toBe("client-pasted-NEVER-RETURNED");
  // A value the owner pastes while an organisation is chosen is theirs, and stays on the way back.
  await h.host.secrets.shareSet([{ module: "kit", secret: "kit_client_id", value: "org-a" }], []);
  expect((await post("/api/secrets", { module: "kit", secret: "kit_client_id", value: "mine-later" })).status).toBe(200);
  await h.host.secrets.shareSet([], [{ module: "kit", secret: "kit_client_id" }]);
  expect(own()).toBe("mine-later");
  // An action's `forget` clears secrets through the module's check, as /api/secrets does: the one its validate refuses stays, the other goes.
  expect((await post("/api/secrets", { module: "kit", secret: "kit_bot_token", value: "bot-token-again-123" })).status).toBe(200);
  const forgot = await post("/api/connections/setup/kit", { flow: "app", step: "forget", input: {} });
  expect(await forgot.json()).toEqual({ result: { forgot: true } });
  expect(own()).toBe("mine-later");
  expect(await (await post("/api/connections/setup/kit", { flow: "app", step: "forget_bot", input: {} })).json()).toEqual({ result: { forgot: true } });
  expect(h.vault.vault.get("secrets/kit/kit_bot_token")).toBeUndefined();
}, 60_000);

test("first run is mounted on the Board's listener: a setup link makes the owner, a session and the vault key", async () => {
  const vault = new Map<string, string>();
  const w = await world({ parts: { board: boardPart }, board: { listen: { port: 0, hostname: "127.0.0.1" }, routes: (p) => firstRunRoutes({ store: p.store, identity: p.identity, ws: p.ws, vault: { get: (n) => vault.get(n) }, setKey: async (key) => (vault.set("openrouter_key", key), { connected: true as const }) }) } });
  cleanups.push(() => w.close());
  const http = w.core.http;
  if (!http) throw new Error("the board option starts the listener");
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  const link = await issueSetupLink(w.core.store, w.ws, {});
  const token = new URL(`http://x${link.path}`).searchParams.get("token") ?? "";
  const post = (path: string, body: object) => fetch(`${http.url}/v1/firstrun/${path}`, { method: "POST", headers: { "content-type": "application/json", origin: http.url }, body: JSON.stringify({ token, ...body }) });
  expect((await (await fetch(`${http.url}/v1/firstrun/state?token=${token}`)).json())).toMatchObject({ step: "account" });
  expect((await post("account", { email: owner.email, name: owner.name, password: owner.password })).status).toBe(200);
  const t = (await (await post("totp", { password: owner.password })).json()) as { uri: string };
  const totp = await createOTP(base32.decode(new URL(t.uri).searchParams.get("secret") ?? "")).totp();
  const done = await post("finish", { password: owner.password, totp_code: totp, openrouter_key: "fake-openrouter-key" });
  expect(done.status).toBe(200);
  expect(vault.get("openrouter_key")).toBe("fake-openrouter-key");
  const cookie = done.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  expect((await fetch(`${http.url}/api/session`, { headers: { cookie } })).status).toBe(200);
});

test("Ask Aiden starts a task for the chief of staff: the first message of a fresh install has somewhere to go", async () => {
  const w = await world({ parts: { board: boardPart }, board: { listen: { port: 0, hostname: "127.0.0.1" } } });
  cleanups.push(() => w.close());
  const http = w.core.http;
  if (!http) throw new Error("the board option starts the listener");
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  if (typeof (await w.core.identity.signUp(w.ws, owner, "owner")) !== "string") throw new Error("sign-up failed");
  const enrolled = await w.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${http.url}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const chat = (text: string) => fetch(`${http.url}/api/chats`, { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: JSON.stringify({ text }) });
  expect((await chat("Note to self: renew the domain")).status).toBe(404);
  await w.agent("chief-of-staff");
  const ok = await chat("Note to self: renew the domain\nit lapses on the 12th");
  expect(ok.status).toBe(200);
  const { identifier } = (await ok.json()) as { identifier: string };
  expect(identifier).toMatch(/^[A-Z]+-\d+$/);
  // A new chat: the first line titles it, and the whole message is its first comment.
  const made = (await w.q("select id, title, chat_agent from core.tasks where workspace_id = $1 order by number desc limit 1", [w.ws]))[0];
  expect(made).toMatchObject({ title: "Note to self: renew the domain", chat_agent: expect.any(String) });
  expect((await w.q("select body from core.comments where task_id = $1", [made.id])).map((c) => c.body)).toEqual(["Note to self: renew the domain\nit lapses on the 12th"]);
});

test("Get started reads reach from a loaded owner channel and the model step from the selected provider", async () => {
  // A module whose connection declares `channel`: the owner channel. Needing no sign-in, it loads connected.
  const root = mkdtempSync(join(tmpdir(), "ahq-reach-"));
  mkdirSync(join(root, "chan"));
  writeFileSync(
    join(root, "chan", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: chan
title: Owner channel
description: Tells the owner things.
connections:
  chan_bot:
    transport: { kind: http, base: "https://chan.example.com", auth: { kind: none } }
    tools: { read: [], write: [send_notice] }
    sends: { send_notice: { none: notices to the owner } }
    channel: { send: send_notice }
    attests: true
setup_flows:
  - id: chat
    label: Chat
    steps:
      - { id: pair, kind: wait, pairs: chan_bot, title: Pair, text: Send the code. }
`,
  );
  const h = await hostWorld({ parts: { board: boardPart }, withBoard: true, dirs: { official: root } });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  await h.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [h.ownerId]));
  if (typeof (await h.core.identity.signUp(h.ws, owner, "owner")) !== "string") throw new Error("sign-up failed");
  const enrolled = await h.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${http.url}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const started = async () => {
    const body = (await (await fetch(`${http.url}/api/home`, { headers: { cookie } })).json()) as { getStarted: { steps: { id: string; state: string }[]; reach: unknown } };
    return { steps: Object.fromEntries(body.getStarted.steps.map((s) => [s.id, s.state])), reach: body.getStarted.reach };
  };
  const connect = (name: string) => h.db.owner.tx((tx) => tx.query("update core.connections set status = 'connected' where workspace_id = $1 and name = $2", [h.ws, name]));

  // Connected, but its setup pairs the owner and nobody has: there is no one to send to yet.
  expect(await started()).toMatchObject({ steps: { reach: "todo" }, reach: { set: false, transports: [] } });
  await h.db.owner.tx((tx) => tx.query("insert into core.connection_owners (workspace_id, connection, identity) values ($1, 'chan_bot', 'me')", [h.ws]));
  expect(await started()).toMatchObject({ steps: { reach: "done" }, reach: { set: true, transports: ["chan_bot"], channels: [{ connection: "chan_bot", title: "Owner channel" }] } });
  // Another provider connected is not the one the agents run on (openrouter, the default).
  await connect("claude");
  expect((await started()).steps.model).toBe("todo");
  await connect("openrouter");
  expect((await started()).steps.model).toBe("done");
});

test("the Board lists the active provider's models from its catalog", async () => {
  const or = fakeServer({ models: { data: ["~deepseek/deepseek-flash-latest", "~openai/gpt-sol-latest"].map((id) => listed(id)) } });
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: or.url })], active: () => undefined, log: () => undefined });
  cleanups.push(async () => {
    models.close();
    await or.stop();
  });
  await models.refresh();
  const w = await world({ parts: { board: boardPart }, board: { listen: { port: 0, hostname: "127.0.0.1" }, models } });
  cleanups.push(() => w.close());
  const http = w.core.http;
  if (!http) throw new Error("the board option starts the listener");
  await w.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [w.ownerId]));
  if (typeof (await w.core.identity.signUp(w.ws, owner, "owner")) !== "string") throw new Error("sign-up failed");
  const enrolled = await w.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${http.url}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const r = await fetch(`${http.url}/api/models`, { headers: { cookie } });
  expect(r.status).toBe(200);
  const body = (await r.json()) as { provider: string; models: { id: string }[] };
  expect(body.provider).toBe("openrouter");
  expect(body.models.map((m) => m.id)).toEqual(expect.arrayContaining(["~deepseek/deepseek-flash-latest", "~openai/gpt-sol-latest"]));
});

test("the Agents sidebar lists an enabled module's pages, and a module turned off takes its pages with it", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-pages-"));
  mkdirSync(join(root, "paged"));
  writeFileSync(
    join(root, "paged", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: paged
title: Paged
description: A module with one page.
connections:
  paged:
    transport: { kind: http, base: "https://paged.example.com", auth: { kind: none } }
    tools: { read: [look] }
pages:
  paged: { title: Paged view, icon: list, order: 30, connection: paged, tools: [look] }
`,
  );
  const h = await hostWorld({ parts: { board: boardPart }, withBoard: true, dirs: { official: root } });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  await h.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [h.ownerId]));
  const user = await h.core.identity.signUp(h.ws, owner, "owner");
  if (typeof user !== "string") throw new Error("sign-up failed");
  const enrolled = await h.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${http.url}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const pages = async () => ((await (await fetch(`${http.url}/api/pages`, { headers: { cookie } })).json()) as { pages: unknown[] }).pages;

  expect(await pages()).toEqual([{ id: "paged", title: "Paged view", icon: "list", order: 30, module: "paged", ready: true }]);
  const subject = { kind: "module" as const, module: "paged" };
  const cur = (await h.core.settings.read(h.ws, [subject]))[0];
  expect(await h.core.settings.ownerSave(h.ws, user, [{ subject, value: { on: false }, base: cur?.rev ?? 0 }], "board")).toMatchObject({ revision: expect.any(String) });
  await until("the module's page leaves the sidebar", async () => (await pages()).length === 0);
  // Open tabs refetch: the host says so once the module stopped, as a fleet view event.
  await until("the stop reaches the live view", async () => (await h.q("select body from events.log where workspace_id = $1 and kind = 'module.live'", [h.ws])).some((r) => JSON.stringify(r.body).includes("paged")));
});

test("an added connection listing a tool twice is refused, whatever the order of its classes", async () => {
  const vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object" } }] });
  cleanups.push(() => vendor.close());
  const h = await hostWorld({ parts: { board: boardPart }, withBoard: true, dirs: { official: "/nonexistent" }, net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }) });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const cookie = await signIn(h, http.url);
  const save = (tools: unknown[]) => fetch(`${http.url}/api/connections/added`, { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: JSON.stringify({ name: "twice", kind: "mcp", url: vendor.url, auth: { mode: "none" }, tools }) });
  const d = { name: "search", class: "destructive", on: true };
  const r = { name: "search", class: "read", on: true };
  expect([(await save([d, r])).status, (await save([r, d])).status]).toEqual([422, 422]);
  expect(await h.q("select count(*)::int as n from core.added_connections")).toEqual([{ n: 0 }]);
}, 60_000);
