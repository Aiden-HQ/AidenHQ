import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../src/modhost/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeHttp } from "../fakes/http-vendor.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// A `sweep` read named with no account runs once per connected account: the kernel binds each account's credential to
// its own invocation, and every account answers in the merged result, a failure as its labelled error.

// One world and one mail vendor for the file: each test files its own agent and clears the vendor's record first.
let w: HostWorld;
let v: Awaited<ReturnType<typeof fakeHttp>>;
let setupDone: Promise<void>;
afterAll(async () => {
  await setupDone.catch(() => undefined);
  await w?.close();
  await v?.close();
}, 30_000);

const WORKER = (base: string) => `import { defineModule } from "@aidenhq/core-sdk";
const ask = async (input, ctx) => {
  const r = await ctx.http.fetch({ url: "${base}/inbox", credential: true });
  if (r.status !== 200) throw new Error("vendor answered " + r.status);
  return { seen: JSON.parse(r.body), bound: ctx.call.bound.account };
};
export default defineModule({
  tools: { mail: { search: ask, read_one: ask } },
  hooks: { tools: () => ({ mail: { search: { input_schema: { type: "object", properties: { account: { type: "string" } } } }, read_one: { input_schema: { type: "object", properties: { account: { type: "string" } } } } } }) },
});
`;

async function boot() {
  v = await fakeHttp();
  // Each account's token answers its own mailbox; the second account's sign-in has lapsed.
  const root = mkdtempSync(join(tmpdir(), "ahq-sweep-"));
  const dir = join(root, "mail");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^2.0.0
name: mail
title: Mail
description: A mailbox per account, written by a test.
worker: { entry: src/main.ts }
connections:
  mail:
    transport: { kind: http, base: "${v.url}", auth: { header: authorization, secret: token, prefix: "Bearer " } }
    accounts: many
    tools: { read: [search, read_one], sweep: [search] }
`,
  );
  writeFileSync(join(dir, "src", "main.ts"), WORKER(v.url));
  w = await hostWorld({ dirs: { official: root }, livenessMs: 10_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }),
    credentials: { "mail/work": { authorization: "Bearer token-work" }, "mail/home": { authorization: "Bearer token-home" } },
  });
  await w.host.credentials.put("mail", "work", { access_token: "token-work" });
  await w.host.credentials.put("mail", "home", { access_token: "token-home" });
  await w.host.refresh();
}

beforeAll(() => (setupDone = boot()), 60_000);

async function setup() {
  await setupDone;
  v.seen.length = 0;
  v.state.answer = (r) => (r.headers.authorization === "Bearer token-work" ? { status: 200, body: { mailbox: "work" } } : { status: 401, body: { error: "expired" } });
  const agent = await w.agent(`reader-${randomUUID().slice(0, 8)}`);
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'mail', 'search'), ($1, $2, 'mail', 'read_one')", [w.ws, agent]);
  const call = async (tool: string, args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    w.bodies.set(agent, async (a) => ((result = await a.tool(tool, { connection: "mail", tool, args })), {}));
    await w.task(agent);
    return until(`mail.${tool} to answer`, async () => result, 15_000);
  };
  return { w, v, call };
}

test("a sweep with no account asks every account with its own credential, and a failing account is a labelled error", async () => {
  const { v, call } = await setup();
  const r = await call("search", {});
  expect(r.kind).toBe("ok");
  const rows = r.kind === "ok" ? (r.result as { accounts: { account: string; result?: unknown; error?: string }[] }).accounts : [];
  expect(rows.map((x) => x.account).sort()).toEqual(["home", "work"]);
  expect(rows.find((x) => x.account === "work")).toEqual({ account: "work", result: { seen: { mailbox: "work" }, bound: "work" } });
  expect(rows.find((x) => x.account === "home")?.error).toContain("401");
  // One request per account, each carrying only that account's token.
  expect(v.seen.map((s) => s.headers.authorization).sort()).toEqual(["Bearer token-home", "Bearer token-work"]);
}, 30_000);

test("a named account, or a read not declared a sweep, runs once as one account", async () => {
  const { v, call } = await setup();
  expect(await call("search", { account: "work" })).toEqual({ kind: "ok", result: { seen: { mailbox: "work" }, bound: "work" } });
  expect(v.seen).toHaveLength(1);
  const one = await call("read_one", {});
  expect(one.kind).toBe("ok");
  expect(v.seen).toHaveLength(2);
}, 30_000);

test("a merged sweep too long for the model keeps every account's label and says how to read each alone", async () => {
  const { v, call } = await setup();
  v.state.answer = () => ({ status: 200, body: { mailbox: "x".repeat(12_000) } });
  const r = await call("search", {});
  const rows = r.kind === "ok" ? (r.result as { accounts: { account: string; more?: string }[] }).accounts : [];
  expect(rows.map((x) => x.account).sort()).toEqual(["home", "work"]);
  for (const x of rows) expect(x.more).toContain(`account "${x.account}"`);
}, 30_000);

// A vendor MCP search declared `sweep` (Slack's searches) is offered the kernel's `account` selector, so a call naming no account
// reaches every connected account with its own credential and a call naming one reaches only that account.

let mh: HostWorld | undefined;
let mvendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
afterEach(async () => {
  await mh?.close();
  await mvendor?.close();
  mh = undefined;
  mvendor = undefined;
}, 30_000);

async function mcpSetup() {
  mvendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object", properties: { query: { type: "string" } } }, annotations: { readOnlyHint: true } }] });
  const v = mvendor;
  const root = mkdtempSync(join(tmpdir(), "ahq-sweep-mcp-"));
  mkdirSync(join(root, "chat"), { recursive: true });
  writeFileSync(
    join(root, "chat", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^2.0.0
name: chat
title: Chat
description: A vendor MCP search per workspace, written by a test.
connections:
  chat:
    transport: { kind: mcp, url: "${v.url}", auth: { oauth: { register: dynamic, scopes: { always: [] } } } }
    accounts: many
    tools: { read: [search], sweep: [search] }
`,
  );
  mh = await hostWorld({ dirs: { official: root }, livenessMs: 10_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }),
    credentials: { "chat/default": { authorization: "Bearer token-one" }, "chat/one": { authorization: "Bearer token-one" }, "chat/two": { authorization: "Bearer token-two" } },
  });
  const w = mh;
  await w.host.credentials.put("chat", "one", { access_token: "token-one" });
  await w.host.credentials.put("chat", "two", { access_token: "token-two" });
  await w.host.refresh();
  const agent = await w.agent("reader");
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'search')", [w.ws, agent]);
  const call = async (args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    w.bodies.set(agent, async (a) => ((result = await a.tool("search", { connection: "chat", tool: "search", args })), {}));
    await w.task(agent);
    return until("chat.search to answer", async () => result, 15_000);
  };
  return { v, call };
}

test("an unscoped sweep search reaches every account with its own token, and a named account reaches only itself", async () => {
  const { v, call } = await mcpSetup();
  const r = await call({ query: "launch" });
  expect(r.kind).toBe("ok");
  const rows = r.kind === "ok" ? (r.result as { accounts: { account: string }[] }).accounts : [];
  expect(rows.map((x) => x.account).sort()).toEqual(["one", "two"]);
  expect(v.calls.map((c) => c.authorization).sort()).toEqual(["Bearer token-one", "Bearer token-two"]);
  // The selector is the kernel's: the mvendor never sees `account`.
  expect(v.calls.map((c) => c.arguments)).toEqual([{ query: "launch" }, { query: "launch" }]);
  expect((await call({ query: "launch", account: "two" })).kind).toBe("ok");
  expect(v.calls).toHaveLength(3);
  expect(v.calls[2]?.authorization).toBe("Bearer token-two");
}, 30_000);
