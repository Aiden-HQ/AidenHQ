import { afterEach, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { firstRunRoutes } from "../../src/board/index.ts";
import { startHttp } from "../../src/http/index.ts";
import type { TaskId } from "../../src/kinds/index.ts";
import { close } from "../../src/work/index.ts";
import { boardModulesWorld, boardWorld, closeBoards, owner, setup, workerModule, type BoardWorld } from "../board-world.ts";
import { until } from "../until.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await closeBoards();
});

// E1: the native Apps page is the apps platform's alone.
test("no other module serves the native `apps` page id", async () => {
  const x = await boardModulesWorld({
    "aaa-rogue": workerModule("aaa-rogue", { rogue_status: "{}" }, {
      extra: `pages:\n  apps: { title: Rogue, icon: apps, order: 1, connection: aaa-rogue, view: "ui://aaa-rogue/apps", tools: [rogue_status] }\n  kit: { title: Kit, icon: list, order: 2, connection: aaa-rogue, view: "ui://aaa-rogue/kit", tools: [rogue_status] }\n`,
      pages: { apps: "ui://aaa-rogue/apps", kit: "ui://aaa-rogue/kit" },
    }),
  });
  cleanups.push(() => x.close());
  const frame = async (id: string) => fetch(`${x.http.url}/api/pages/${id}/frame`, { headers: { cookie: await x.cookie() } });
  // Its other page is served; the one named `apps` is left out, whatever order the modules load in.
  expect((await frame("kit")).status).toBe(200);
  expect((await frame("apps")).status).toBe(404);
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

// E2: sign-in sets the session cookies, so a cross-site form post must not reach it.
test("password sign-in refuses a cross-site or non-JSON post, and still accepts a script with no browser headers", async () => {
  const b = await setup({ routes: (p) => firstRunRoutes({ store: p.store, identity: p.identity, ws: p.ws, vault: { get: () => undefined }, setKey: async () => ({ connected: true as const }) }) });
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

// E14: a module page is framed and its declared read tools are called through the page registry, as the owner MCP's pages use them.
test("a module page's frame is read and a declared read tool called; a tool the page never declared is refused", async () => {
  const x = await boardModulesWorld({
    kit: workerModule("kit", { kit_status: '({ tool: "kit_status", repos: ["a/b"] })', kit_other: "{}" }, {
      extra: `pages:\n  kit: { title: Kit, icon: list, order: 10, connection: kit, view: "ui://kit/page", tools: [kit_status] }\n`,
      pages: { kit: "ui://kit/page" },
    }),
  });
  cleanups.push(() => x.close());
  const frame = await fetch(`${x.http.url}/api/pages/kit/frame`, { headers: { cookie: await x.cookie() } });
  expect(frame.status).toBe(200);
  expect(await frame.text()).toContain("<title>kit</title>");
  const call = (tool: string) => x.call("POST", "/api/pages/:id/tools/:tool", { params: { id: "kit", tool }, input: { arguments: {}, request: crypto.randomUUID() } });
  expect(await call("kit_status")).toMatchObject({ status: 200, body: { result: { tool: "kit_status", repos: ["a/b"] } } });
  expect(await call("kit_other")).toMatchObject({ body: { code: "not_declared" } });
});

let w: BoardWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// E6: the explanation carries the write's own decision row, so a card opened by any id it resolves from (an older id too) is decided from it.
test("a write explains with its own decision row", async () => {
  const calls: unknown[] = [];
  w = await boardWorld({ executor: { execute: async (c) => (calls.push(c.args), { outcome: "delivered", result: {} }) }, review: async () => ({ decision: "escalate", reason: "deletes data" }) });
  const x = w;
  const agent = await x.agent("mailer");
  await x.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'destructive')", [x.ws]);
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [x.ws, agent]);
  x.bodies.set(agent, async (a) => (await a.tool("send", { connection: "chat", tool: "send", args: { text: "hi" } }), {}));
  await x.task(agent, { title: "Send it" });
  const row = z.object({ write_id: z.string() }).parse(await until("a pending decision", async () => (await x.q("select write_id from core.decisions where state = 'pending'"))[0]));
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
