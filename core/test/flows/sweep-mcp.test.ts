import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../src/modhost/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// A vendor MCP search declared `sweep` (Slack's searches) is offered the kernel's `account` selector, so a call naming no account
// reaches every connected account with its own credential and a call naming one reaches only that account.

let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.close();
  h = undefined;
  vendor = undefined;
}, 30_000);

async function setup() {
  vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: { type: "object", properties: { query: { type: "string" } } }, annotations: { readOnlyHint: true } }] });
  const v = vendor;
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
    transport: { kind: mcp, url: "${v.url}", auth: { kind: oauth, register: dynamic, scopes: { always: [] } } }
    accounts: many
    tools: { read: [search], sweep: [search] }
`,
  );
  h = await hostWorld({ dirs: { official: root }, livenessMs: 10_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }),
    credentials: { "chat/default": { authorization: "Bearer token-one" }, "chat/one": { authorization: "Bearer token-one" }, "chat/two": { authorization: "Bearer token-two" } },
  });
  const w = h;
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
  const { v, call } = await setup();
  const r = await call({ query: "launch" });
  expect(r.kind).toBe("ok");
  const rows = r.kind === "ok" ? (r.result as { accounts: { account: string }[] }).accounts : [];
  expect(rows.map((x) => x.account).sort()).toEqual(["one", "two"]);
  expect(v.calls.map((c) => c.authorization).sort()).toEqual(["Bearer token-one", "Bearer token-two"]);
  // The selector is the kernel's: the vendor never sees `account`.
  expect(v.calls.map((c) => c.arguments)).toEqual([{ query: "launch" }, { query: "launch" }]);
  expect((await call({ query: "launch", account: "two" })).kind).toBe("ok");
  expect(v.calls).toHaveLength(3);
  expect(v.calls[2]?.authorization).toBe("Bearer token-two");
}, 30_000);
