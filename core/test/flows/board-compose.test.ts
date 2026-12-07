import { afterEach, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardEventOf, firstRunRoutes, issueSetupLink } from "../../src/board/index.ts";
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

test("Get started reads reach from a loaded owner channel and the model step from the selected provider", async () => {
  // A module whose connection declares `channel`: the owner channel. Needing no sign-in, it loads connected.
  const root = mkdtempSync(join(tmpdir(), "ahq-reach-"));
  mkdirSync(join(root, "chan"));
  writeFileSync(
    join(root, "chan", "manifest.yaml"),
    `protocol: 2
name: chan
title: Owner channel
description: Tells the owner things.
connections:
  chan_bot:
    transport: { kind: http, base: "https://chan.example.com", auth: none }
    tools: { read: [], write: [send_notice] }
    sends: { send_notice: { none: notices to the owner } }
    channel: { send: send_notice }
`,
  );
  const h = await hostWorld({ withBoard: true, dirs: { official: root } });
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

  expect(await started()).toMatchObject({ steps: { reach: "done" }, reach: { set: true, transports: ["chan_bot"] } });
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
  const w = await world({ board: { listen: { port: 0, hostname: "127.0.0.1" }, models } });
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
name: paged
title: Paged
description: A module with one page.
connections:
  paged:
    transport: { kind: http, base: "https://paged.example.com", auth: none }
    tools: { read: [look] }
pages:
  paged: { title: Paged view, icon: list, order: 30, connection: paged, tools: [look] }
`,
  );
  const h = await hostWorld({ withBoard: true, dirs: { official: root } });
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

  expect(await pages()).toEqual([{ id: "paged", title: "Paged view", icon: "list", order: 30, module: "paged" }]);
  const subject = { kind: "module" as const, module: "paged" };
  const cur = (await h.core.settings.read(h.ws, [subject]))[0];
  expect(await h.core.settings.ownerSave(h.ws, user, [{ subject, value: { on: false }, base: cur?.rev ?? 0 }], "board")).toMatchObject({ revision: expect.any(String) });
  await until("the module's page leaves the sidebar", async () => (await pages()).length === 0);
  // Open tabs refetch: the host says so once the module stopped, as a fleet view event.
  await until("the stop reaches the live view", async () => (await h.q("select body from events.log where workspace_id = $1 and kind = 'module.live'", [h.ws])).some((r) => JSON.stringify(r.body).includes("paged")));
  expect(boardEventOf("module.live")).toContain("fleet");
});
