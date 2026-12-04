import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { agentSigner } from "../src/identity.js";
import { buildServer } from "../src/mcp.js";
import { parseApp } from "../src/registry.js";
import type { ApiRequest } from "../src/api.js";

const base = { name: "tracker", repo: "example-org/tracker", owner: "a", description: "d", health: { url: "http://app:8080/health" } };
const withReads = parseApp({ ...base, api: { callers: ["a"], paths: ["/api/agent"], reads: ["/api/read"] } });
const noReads = parseApp({ ...base, name: "plain", api: { callers: ["a"], paths: ["/api/agent"] } });

function setup() {
  const dir = mkdtempSync(`${tmpdir()}/query-`);
  writeFileSync(`${dir}/apps.pem`, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }));
  const sign = agentSigner(`${dir}/apps.pem`);
  const sent: ApiRequest[] = [];
  const body = JSON.stringify({ rows: "x".repeat(9000) });
  const p = {
    gateTestUser: () => false,
    find: (n: string) => [withReads, noReads].find((a) => a.name === n)!,
    sign,
    sendApi: async (_a: unknown, r: ApiRequest) => (sent.push(r), { status: 200, headers: {}, body }),
    targetApi: async () => "c".repeat(64),
    auditApi: () => {},
  };
  const call = async (args: Record<string, unknown>) => {
    const server = buildServer(p as never, { id: "id", key: "reader", name: "reader", roles: [] }, { dir: "", pushUrl: "" }, async () => {});
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const r = (await client.callTool({ name: "app_query", arguments: args })) as { isError?: boolean; content: { text: string }[] };
    await client.close();
    return r;
  };
  return { call, sent };
}

describe("app_query", () => {
  it("refuses paths outside api.reads and apps without reads", async () => {
    const { call, sent } = setup();
    expect((await call({ name: "tracker", path: "/api/agent/x" })).content[0]!.text).toMatch(/isn't under tracker's read paths \(\/api\/read\)/);
    expect((await call({ name: "tracker", path: "/api/reader" })).isError).toBe(true); // a prefix on a segment boundary only
    expect((await call({ name: "plain", path: "/api/read" })).content[0]!.text).toMatch(/no read API/);
    expect(sent).toEqual([]);
  });
  it("delivers a read as GET with a read-only identity and pages the answer", async () => {
    const { call, sent } = setup();
    const first = await call({ name: "tracker", path: "/api/read/items?status=open" });
    expect(sent.map((r) => `${r.method} ${r.url}`)).toEqual(["GET http://127.0.0.1:8080/api/read/items?status=open"]);
    const claims = JSON.parse(Buffer.from(sent[0]!.headers["x-aidenhq-identity"]!.split(".")[1]!, "base64url").toString());
    expect(claims).toMatchObject({ sub: "agent:reader", role: "member", methods: ["GET"], path: "/api/read/items" });
    expect(first.content[0]!.text).toMatch(/<untrusted[^>]*>[\s\S]*more: cursor 8000/);
    const second = await call({ name: "tracker", path: "/api/read/items?status=open", cursor: 8000 });
    expect(second.content[0]!.text).not.toMatch(/more: cursor/);
  });
});
