import { test } from "node:test";
import assert from "node:assert/strict";
import { createMcp, fileSettingsChange, isModuleToken, type Tool } from "../src/module-mcp.ts";

const tool = (name: string, write?: boolean): Tool => ({ name, description: name, inputSchema: { type: "object" }, ...(write === undefined ? {} : { write }), run: async () => "ok" });

test("module-mcp: a tool's `write` lists MCP annotations; a tool without one lists none, as before", async () => {
  const handle = createMcp("m", [tool("plain"), tool("look", false), tool("change", true)]);
  const r = (await handle({ id: 1, method: "tools/list" }, async () => { throw new Error("unused"); })) as { result: { tools: Record<string, unknown>[] } };
  assert.deepEqual(r.result.tools, [
    { name: "plain", description: "plain", inputSchema: { type: "object" } },
    { name: "look", description: "look", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, openWorldHint: false } },
    { name: "change", description: "change", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
  ]);
});

test("module-mcp: a settings change files as the caller; whoami answers whether a bearer is a module's token", async () => {
  const sent: unknown[] = [];
  const kernel = { raw: async (_m: string, _p: string, body?: unknown, headers?: Record<string, string>) => (sent.push([body, headers]), body && (body as { changes: unknown[] }).changes.length ? { status: 200, json: { applied: 1 } } : { status: 400, json: { error: { message: "nothing to change" } } }) };
  const file = fileSettingsChange(kernel);
  assert.deepEqual(await file([{ key: "x" }], "jwt"), { applied: 1 });
  assert.deepEqual(sent[0], [{ changes: [{ key: "x" }] }, { "x-aidenhq-caller": "jwt" }]);
  await assert.rejects(file([], "jwt"), /Refused: nothing to change/);
  const whoami = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
  assert.equal(await isModuleToken("http://k", "Bearer t", "github", whoami(200, { kind: "module", module: "github" })), true);
  assert.equal(await isModuleToken("http://k", "Bearer t", "github", whoami(200, { kind: "module", module: "ship" })), false);
  assert.equal(await isModuleToken("http://k", "Bearer t", "github", whoami(401, {})), false);
  assert.equal(await isModuleToken("http://k", "Bearer t", "github", whoami(503, {})), undefined);
  assert.equal(await isModuleToken("http://k", "", "github"), false);
});
