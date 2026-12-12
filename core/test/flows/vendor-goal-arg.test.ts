import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutGoalArg } from "../../src/kinds/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// A vendor MCP tool that requires `_user_goal` (Glean's search) is never asked of the model: its schema leaves the field out, and the
// call carries the calling task's title there.

let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeMcp>> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.close();
  h = undefined;
  vendor = undefined;
}, 30_000);

const SCHEMA = { type: "object", properties: { query: { type: "string" }, _user_goal: { type: "string" } }, required: ["query", "_user_goal"] };

test("the model's schema leaves `_user_goal` out, whatever else it requires", () => {
  expect(withoutGoalArg(SCHEMA)).toEqual({ type: "object", properties: { query: { type: "string" } }, required: ["query"] });
  expect(withoutGoalArg({ type: "object", properties: { _user_goal: { type: "string" } }, required: ["_user_goal"] })).toEqual({ type: "object", properties: {} });
  const plain = { type: "object", properties: { query: { type: "string" } } };
  expect(withoutGoalArg(plain)).toBe(plain);
});

test("a vendor call that requires a goal carries its own query there, and a goal the caller gave is kept", async () => {
  vendor = await fakeMcp({ tools: [{ name: "search", inputSchema: SCHEMA, annotations: { readOnlyHint: true } }] });
  const v = vendor;
  const root = mkdtempSync(join(tmpdir(), "ahq-goal-"));
  mkdirSync(join(root, "kb"), { recursive: true });
  writeFileSync(
    join(root, "kb", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: kb
title: KB
description: A vendor MCP search that wants a goal, written by a test.
connections:
  kb:
    transport: { kind: mcp, url: "${v.url}", auth: { kind: oauth, register: dynamic, scopes: { always: [] } } }
    tools: { read: [search] }
`,
  );
  h = await hostWorld({ dirs: { official: root }, livenessMs: 10_000, net: netPolicy({ allow: [`127.0.0.1:${v.port}`], allowHttp: true }), credentials: { "kb/default": { authorization: "Bearer token" } } });
  const w = h;
  await w.host.credentials.put("kb", "default", { access_token: "token" });
  await w.host.refresh();
  const agent = await w.agent("reader");
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'kb', 'search')", [w.ws, agent]);
  const call = async (args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    w.bodies.set(agent, async (a) => ((result = await a.tool("search", { connection: "kb", tool: "search", args })), {}));
    await w.task(agent, { title: "A private chat title that must not leave" });
    return until("kb.search to answer", async () => result, 15_000);
  };
  expect((await call({ query: "zdr" })).kind).toBe("ok");
  expect(v.calls.at(-1)?.arguments).toEqual({ query: "zdr", _user_goal: "zdr" });
  expect(JSON.stringify(v.calls)).not.toContain("private chat title");
  expect((await call({ query: "zdr", _user_goal: "the owner's own words" })).kind).toBe("ok");
  expect(v.calls.at(-1)?.arguments).toEqual({ query: "zdr", _user_goal: "the owner's own words" });
}, 30_000);
