// An app's intake through apps-mcp: its feedback routine's agent (compile's `feedback_by`) lists and closes the app's feedback
// items only; access requests and people roles stay the owner's and the App builder's; any other agent is refused.
import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/mcp.js";
import { parseApp } from "../src/registry.js";

const app = parseApp({ name: "roadmap-keeper", repo: "example-org/roadmap-keeper", owner: "app-maintainer", feedback_by: ["roadmap-feedback"], description: "d", health: { url: "http://app:8080/health" }, port: 8080, share: { host: "roadmap.example.com" } });

async function as(key: string, roles: string[], name: string, args: Record<string, unknown>) {
  const asked: [string, Record<string, unknown>][] = [];
  const board = async (path: string, body: unknown) => (asked.push([path, body as Record<string, unknown>]), path === "requests" ? { requests: [] } : { ok: true });
  const p = { gateTestUser: () => false, find: (n: string) => (n === app.name ? app : (() => { throw new Error(`no such app ${n}`); })()), apps: () => [app] };
  const server = buildServer(p as never, { id: `id-${key}`, key, name: key, roles }, board as never);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  await client.close();
  return { r, asked };
}

describe("app requests by kind", () => {
  it("lets the feedback routine's agent list and close feedback only", async () => {
    const listed = await as("roadmap-feedback", [], "app_requests", { name: "roadmap-keeper" });
    expect(listed.asked).toEqual([["requests", { app: "roadmap-keeper", kinds: ["feedback"] }]]);
    const closed = await as("roadmap-feedback", [], "app_request_reply", { name: "roadmap-keeper", id: "req_000000000001", status: "done", reply: "Handled." });
    expect(closed.asked[0]![1]).toMatchObject({ kinds: ["feedback"] });
    expect((await as("roadmap-feedback", [], "app_roles", { name: "roadmap-keeper" })).r.isError).toBe(true);
  });
  it("keeps access with the owner and the App builder, and refuses anyone else", async () => {
    expect((await as("app-maintainer", [], "app_requests", { name: "roadmap-keeper" })).asked[0]![1]).toMatchObject({ kinds: ["access", "feedback"] });
    expect((await as("builder", ["app-requests"], "app_requests", { name: "roadmap-keeper" })).asked[0]![1]).toMatchObject({ kinds: ["access"] });
    const other = await as("someone", [], "app_requests", { name: "roadmap-keeper" });
    expect([other.r.isError, other.asked]).toEqual([true, []]);
  });
});
