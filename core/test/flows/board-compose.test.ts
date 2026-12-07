import { afterEach, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { firstRunRoutes, issueSetupLink } from "../../src/board/index.ts";
import { world } from "../fixture.ts";
import { hostWorld } from "../modhost-world.ts";

const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

test("startCore with the board serves sign-in, the session, Home, Settings and the live stream on its one listener", async () => {
  const w = await world({ board: { listen: { port: 0, hostname: "127.0.0.1" }, pingMs: 50 } });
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
  expect(await home.json()).toMatchObject({ since: { clamped: false }, needs: { total: 0 } });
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
  expect((await at("/c/glean/auth/status", { headers: { cookie } })).status).toBe(404);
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
  const h = await hostWorld({ withBoard: true });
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
  const h = await hostWorld({ withBoard: true, dirs: { official: "/nonexistent" }, net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], allowHttp: true }) });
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
name: kit
title: Kit
description: A setup flow written by a test.
worker: { entry: src/main.ts }
connections:
  kit_api:
    transport: { kind: mcp, url: "https://kit.example.test/mcp", auth: { oauth: { register: preregistered, client: { id_secret: kit_client_id }, scopes: { always: [] } } } }
    tools: { read: [] }
  kit_bot:
    transport: { kind: http, base: "https://kit.example.test", auth: { header: authorization, secret: kit_bot_token, prefix: "Bearer " } }
    tools: { read: [] }
setup_flows:
  - id: app
    label: App
    steps:
      - { id: way, kind: choose, values: [own, org], op: "setup:app.way" }
      - { id: kit_client_id, kind: paste, secret: kit_client_id }
`,
  );
  writeFileSync(join(root, "kit", "src", "main.ts"), `import { defineModule } from "@aidenhq/core-sdk";\nexport default defineModule({ setup: { app: { way: (input) => ({ chose: input.way }) } } });\n`);
  const h = await hostWorld({ withBoard: true, dirs: { official: root }, livenessMs: 10_000 });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const cookie = await signIn(h, http.url);
  const post = (path: string, body: unknown) => fetch(`${http.url}${path}`, { method: "POST", headers: { cookie, origin: http.url, "content-type": "application/json" }, body: JSON.stringify(body) });

  const flows = await fetch(`${http.url}/api/connections/setup/kit`, { headers: { cookie } });
  expect(await flows.json()).toEqual({ module: "kit", flows: [{ id: "app", label: "App", steps: [{ id: "way", kind: "choose", values: ["own", "org"] }, { id: "kit_client_id", kind: "paste", secret: "kit_client_id" }] }] });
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
  expect(await h.host.credentials.headers({ connection: "kit_bot", account: "default" })).toEqual({ authorization: "Bearer bot-token-NEVER-RETURNED" });
  expect((await h.q("select status from core.connections where name = 'kit_bot'"))[0]).toEqual({ status: "connected" });
  expect((await post("/api/secrets", { module: "kit", secret: "kit_bot_token", value: "" })).status).toBe(200);
  expect(await h.host.credentials.get("kit_bot")).toBeUndefined();
  expect((await h.q("select status from core.connections where name = 'kit_bot'"))[0]).toEqual({ status: "needs_connect" });
  expect(h.vault.vault.get("secrets/kit/kit_bot_token")).toBeUndefined();
  // A secret the module doesn't declare is never written.
  expect((await post("/api/secrets", { module: "kit", secret: "other_secret", value: "x" })).status).toBe(404);
  expect(h.vault.vault.get("secrets/kit/other_secret")).toBeUndefined();

  // An organisation's shared value goes over the owner's own and gives it back; a refused share writes nothing.
  const own = () => h.vault.vault.get("secrets/kit/kit_client_id");
  expect(await h.host.shareSecrets([{ module: "kit", secret: "kit_client_id", value: "org-a" }, { module: "kit", secret: "undeclared", value: "x" }], [])).toMatchObject({ code: "not_found" });
  expect(own()).toBe("client-pasted-NEVER-RETURNED");
  expect(await h.host.shareSecrets([{ module: "kit", secret: "kit_client_id", value: "org-a" }], [])).toEqual({ ok: true });
  expect(own()).toBe("org-a");
  expect(await h.host.shareSecrets([{ module: "kit", secret: "kit_client_id", value: "org-b" }], [])).toEqual({ ok: true });
  expect(await h.host.shareSecrets([], [{ module: "kit", secret: "kit_client_id" }])).toEqual({ ok: true });
  expect(own()).toBe("client-pasted-NEVER-RETURNED");
  // A value the owner pastes while an organisation is chosen is theirs, and stays on the way back.
  await h.host.shareSecrets([{ module: "kit", secret: "kit_client_id", value: "org-a" }], []);
  expect((await post("/api/secrets", { module: "kit", secret: "kit_client_id", value: "mine-later" })).status).toBe(200);
  await h.host.shareSecrets([], [{ module: "kit", secret: "kit_client_id" }]);
  expect(own()).toBe("mine-later");
}, 60_000);

test("first run is mounted on the Board's listener: a setup link makes the owner, a session and the vault key", async () => {
  const vault = new Map<string, string>();
  const w = await world({ board: { listen: { port: 0, hostname: "127.0.0.1" }, routes: (p) => firstRunRoutes({ store: p.store, identity: p.identity, ws: p.ws, vault: { put: (n, v) => void vault.set(n, v), get: (n) => vault.get(n) } }) } });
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
  const w = await world({ board: { listen: { port: 0, hostname: "127.0.0.1" } } });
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
  expect((await w.q("select title, body from core.tasks where workspace_id = $1 order by number desc limit 1", [w.ws]))[0]).toMatchObject({ title: "Note to self: renew the domain", body: "Note to self: renew the domain\nit lapses on the 12th" });
});
