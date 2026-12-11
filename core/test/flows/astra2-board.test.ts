import { afterEach, expect, spyOn, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { declaredPages, firstRunRoutes, mcpPagesPort, pageRoutes, type PageDecl, type PagesPort } from "../../src/board/index.ts";
import { startHttp } from "../../src/http/index.ts";
import type { InvokeResult } from "../../src/modhost/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import type { TaskId } from "../../src/kinds/index.ts";
import { close } from "../../src/work/index.ts";
import { boardHttp, boardWorld, type BoardWorld } from "../board-world.ts";
import { moduleFacts, settingsWorld } from "../settings-fixture.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// E1: the native Apps page is the apps platform's alone.
test("no other module serves the native `apps` page id, whatever the module order", () => {
  const mod = (name: string) => ({ name, manifest: { ...(name === "apps-platform" ? { powers: ["apps_host"] } : {}), pages: { apps: { title: name, icon: "grid", order: 1, connection: name, tools: ["app_list"] } } } });
  const pick = (names: string[]) => declaredPages(names.map(mod) as unknown as Parameters<typeof declaredPages>[0]).map((p) => p.module);
  // "aaa" sorts before "apps-platform": it used to win.
  expect(pick(["aaa-rogue", "apps-platform"])).toEqual(["apps-platform"]);
  expect(pick(["apps-platform", "aaa-rogue"])).toEqual(["apps-platform"]);
  expect(pick(["aaa-rogue"])).toEqual([]);
});

// E3: an interrupted upload's credential never reaches the log.
test("a failing one-time upload address is logged without its token", async () => {
  const http = startHttp({ port: 0, hostname: "127.0.0.1" });
  cleanups.push(() => http.stop());
  http.route("PUT", "/mcp/files/:token", async () => {
    throw new Error("client disconnected");
  });
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const token = "S3CRETtokenValue0123456789abcdefghijklmnopqrs";
    const res = await fetch(`${http.url}/mcp/files/${token}`, { method: "PUT", body: "x" });
    expect(res.status).toBe(500);
    const logged = err.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("/mcp/files/<token>");
    expect(logged).not.toContain(token);
  } finally {
    err.mockRestore();
  }
});

const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const KIT: PageDecl = { id: "kit", title: "Kit", icon: "list", order: 10, module: "kit", connection: "kit", view: "ui://kit/page", tools: ["kit_status"] };
const HTML = "<!doctype html><title>kit</title>";

async function setup() {
  const x = await settingsWorld({ executor: { execute: async () => ({ outcome: "delivered", result: {} }) } satisfies Executor });
  cleanups.push(() => x.close());
  await x.addModule(moduleFacts("kit", { settings: { kit_mode: { title: "Mode", default: "a" } } }), true);
  await x.tool("kit", "kit_status", "read");
  await x.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [x.ownerId]));
  const user = await x.core.identity.signUp(x.ws, owner);
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await x.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const port: PagesPort = {
    pages: () => [KIT],
    invoke: async (_m, op): Promise<InvokeResult> => ({ ok: true, value: { contents: [{ uri: "ui://kit/page", mimeType: "text/html;profile=mcp-app", text: op === "page:kit" ? HTML : "" }] } }),
    read: async (_c, tool) => ({ kind: "ok", result: { tool, repos: ["a/b"] } }),
  };
  const first = firstRunRoutes({ store: x.core.store, identity: x.core.identity, ws: x.ws, vault: { get: () => undefined }, setKey: async () => ({ connected: true as const }) });
  const routes = pageRoutes({ store: x.core.store, pages: port, settings: x.s, modules: () => x.facts, writes: x.core.writes, secrets: { keys: async () => [], putEntry: async () => ({ ok: true }) } });
  const http = boardHttp({
    store: x.core.store,
    identity: x.core.identity,
    writes: x.core.writes,
    ws: x.ws,
    settingOf: (ws, k) => x.core.view.get(ws, k),
    login: (tx, ws) => x.core.settings.login(tx, ws),
    secret: (n) => `${n}-test-secret-0123456789abcdef0123456789`,
    routes: [...routes, ...first],
    listen: { port: 0, hostname: "127.0.0.1" },
  });
  cleanups.push(() => http.stop());
  const totp = async () => createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  return { x, routes, port, base: http.url, totp, userId: user };
}

// E2: sign-in sets the session cookies, so a cross-site form post must not reach it.
test("password sign-in refuses a cross-site or non-JSON post, and still accepts a script with no browser headers", async () => {
  const b = await setup();
  const body = async () => JSON.stringify({ ...owner, totp: await b.totp() });
  const post = async (headers: Record<string, string>) => fetch(`${b.base}/api/sign-in`, { method: "POST", headers, body: await body() });
  const form = await post({ "content-type": "text/plain" });
  expect(form.status).toBe(403);
  expect(form.headers.getSetCookie()).toEqual([]);
  expect((await post({ "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
  // A script sends no browser headers: it signs in (a repeat of the one-time code is the sign-in's own 401, never this check's 403).
  expect((await post({ "content-type": "application/json" })).status).toBe(200);
  expect((await post({ "content-type": "application/json", origin: b.base })).status).not.toBe(403);
  // First run's finish signs in too: the same form post is refused before anything is read.
  const finish = (type: string) => fetch(`${b.base}/v1/firstrun/finish`, { method: "POST", headers: { "content-type": type }, body: JSON.stringify({ token: "x".repeat(20), password: "p", totp_code: "123456" }) });
  expect((await finish("text/plain")).status).toBe(403);
  expect((await finish("application/json")).status).not.toBe(403);
});

// E14: the production owner MCP serves module pages through the page registry, frame and checked tool route.
test("the owner MCP's page port lists the registry's pages, reads the frame and calls a declared read tool", async () => {
  const b = await setup();
  const mcp = mcpPagesPort(b.routes, b.port, () => b.base);
  expect(mcp.pages(b.x.ws)).toEqual([{ id: "kit", module: "kit", title: "Kit", view: "ui://kit/page", tools: ["kit_status"] }]);
  expect(await mcp.html(b.x.ws, b.userId, "kit")).toContain("<title>kit</title>");
  const ok = await mcp.call(b.x.ws, b.userId, "kit", "kit_status", {});
  expect(ok).toMatchObject({ structuredContent: { tool: "kit_status", repos: ["a/b"] } });
  // A tool the page never declared is the route's own refusal.
  expect(await mcp.call(b.x.ws, b.userId, "kit", "kit_other", {})).toMatchObject({ kind: "refused", code: "not_declared" });
});

let w: BoardWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// E6: the explanation carries the write's own decision row, so a card opened by any id it resolves from (a legacy one too) is decided from it.
test("a write explains with its own decision row", async () => {
  const calls: unknown[] = [];
  w = await boardWorld({ executor: { execute: async (c) => (calls.push(c.args), { outcome: "delivered", result: {} }) }, review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const x = w;
  const agent = await x.agent("mailer");
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'destructive')", [x.ws]);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [x.ws, agent]);
  x.bodies.set(agent, async (a) => (await a.tool("send", { connection: "chat", tool: "send", args: { text: "hi" } }), {}));
  await x.task(agent, { title: "Send it" });
  const row = await (async () => {
    for (let i = 0; i < 100; i++) {
      const r = (await x.q("select write_id from core.decisions where state = 'pending'"))[0];
      if (r) return z.object({ write_id: z.string() }).parse(r);
      await Bun.sleep(50);
    }
    throw new Error("no pending decision");
  })();
  const explained = await x.call("GET", "/api/writes/:id", { params: { id: row.write_id } });
  expect(explained.status).toBe(200);
  expect(explained.body).toMatchObject({ id: row.write_id, row: { id: row.write_id, decision: { state: "pending" } } });
});

// E16: the overview counts come from every task of the period, not the cut list.
test("flow totals count every task of the period past the journeys limit", async () => {
  w = await boardWorld();
  const x = w;
  const agent = await x.agent("scout");
  const tasks: TaskId[] = [];
  for (let i = 0; i < 4; i++) tasks.push(await x.task(agent, { title: `Task ${i}` }));
  await x.tx((c) => close(c, tasks[3]!, "done", x.owner));
  const r = await x.call("GET", "/api/flow", { input: { days: 1, limit: 2 } });
  expect(r.status).toBe(200);
  expect((r.body as { journeys: unknown[] }).journeys.length).toBeLessThanOrEqual(2);
  expect(r.body).toMatchObject({ totals: { started: 4, finished: 1, open: 3 } });
});

// E17: today's per-agent spend is today's whatever range is read.
test("an agent's Today spend survives a past cost range", async () => {
  w = await boardWorld();
  const x = w;
  const agent = await x.agent("spender");
  const task = await x.task(agent, { title: "Work" });
  await x.settled(task);
  const attempt = z.object({ id: z.string() }).parse((await x.q("select id from core.attempts where task_id = $1", [task]))[0]).id;
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, at, day) values ($1, $2, 'y1', 's', 'settled', 2, date_trunc('day', now()) - interval '1 hour', current_date - 1)", [x.ws, attempt]);
  await x.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd) values ($1, $2, 't1', 's', 'settled', 0.5)", [x.ws, attempt]);
  const midnight = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`).getTime();
  const r = await x.call("GET", "/api/costs", { input: { from: new Date(midnight - 86_400_000).toISOString(), to: new Date(midnight - 1000).toISOString() } });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ agents: [{ name: "spender", today: 0.5 }], overview: { todayByAgent: [{ name: "spender", usd: 0.5 }] } });
});

// E21: task references in text resolve through the board's own batch lookup.
test("task references answer their status and title, by this board's task number", async () => {
  w = await boardWorld();
  const x = w;
  const agent = await x.agent("scout");
  const t = await x.task(agent, { title: "Find the vendor" });
  const n = z.object({ number: z.coerce.number() }).parse((await x.q("select number from core.tasks where id = $1", [t]))[0]).number;
  const r = await x.call("GET", "/api/refs", { input: { ids: `T-${n},old-${n},T-99999,nonsense` } });
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ [`T-${n}`]: { status: expect.any(String), title: "Find the vendor" }, [`old-${n}`]: { status: expect.any(String), title: "Find the vendor" } });
});
