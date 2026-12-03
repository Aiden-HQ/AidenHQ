import { test } from "node:test";
import assert from "node:assert/strict";
import { probeMcp } from "../src/vendor/probe.ts";

const fake = () => {
  const calls: unknown[] = [];
  const pages: Record<string, { tools: any[]; nextCursor?: string }> = {
    "": { tools: [{ name: "search", annotations: { readOnlyHint: true }, inputSchema: {} }], nextCursor: "2" },
    "2": { tools: [{ name: "delete_all", inputSchema: {} }] },
  };
  return { calls, client: { listTools: async (p?: { cursor?: string }) => pages[p?.cursor ?? ""]!, callTool: async (a: unknown) => (calls.push(a), { content: [] }), close: async () => {} } as any };
};

test("probe: lists every page of tools, calls a read-only one with the extra arguments, refuses one not marked read-only", async () => {
  const out: string[] = [];
  const base = { url: "http://v", tokenFile: "/nope", name: "probe", print: (s: string) => void out.push(s) };
  await probeMcp({ ...base, argv: [], client: fake().client });
  assert.equal(out.at(-1), "tools: search, delete_all");
  const f = fake();
  await probeMcp({ ...base, argv: ["search", '{"q":"x"}'], readOnlyOnly: true, extra: async () => ({ site: "s" }), client: f.client });
  assert.deepEqual(f.calls, [{ name: "search", arguments: { q: "x", site: "s" } }]);
  await assert.rejects(probeMcp({ ...base, argv: ["delete_all"], readOnlyOnly: true, client: fake().client }), /isn't marked read-only/);
});
