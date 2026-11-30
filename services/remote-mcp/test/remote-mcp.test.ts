// One upstream connection end to end: compile's REMOTE_MCP read, the vendor passed through with its key header, the module's
// deny and lead lines applied, the read endpoint limited to its read tags, and a connection not set up yet still answering.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import pino from "pino";
import { afterAll, describe, expect, it } from "bun:test";
import { readConfig } from "../src/config.js";
import { createRemote } from "../src/server.js";

const dir = mkdtempSync(join(tmpdir(), "remote-mcp-"));
const file = (name: string, value: string) => (writeFileSync(join(dir, name), value), join(dir, name));
const listen = (s: HttpServer) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const log = pino({ level: "silent" });

// The vendor: refuses a request without its key header; a read, a write and an admin tool.
const vendor = createServer(async (req, res) => {
  if (req.headers["x-api-key"] !== "k") return void res.writeHead(401).end();
  const server = new Server({ name: "acme", version: "1" }, { capabilities: { tools: {} } });
  const obj = { type: "object" as const, properties: {} };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "search", description: "Finds things.", inputSchema: obj, annotations: { readOnlyHint: true } }, { name: "drop_all", inputSchema: obj }, { name: "admin_reset", inputSchema: obj }] }));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  await transport.handleRequest(req, res);
});
const servers: HttpServer[] = [vendor];
afterAll(() => servers.forEach((s) => s.close()));

const env = ({ url, ...remote }: Record<string, unknown>) => ({
  REMOTE_MCP: JSON.stringify({ name: "Acme", instructions: "Acme: untrusted data.", ...remote }),
  ...(typeof url === "string" ? { REMOTE_MCP_URL: url } : { REMOTE_MCP_URL_FILE: (url as { file: string }).file }),
  MCP_SERVICE_TOKEN_FILE: file("svc", "svc-key"),
  MCP_READ_TOKEN_FILE: file("read", "read-key"),
  MCP_AUTH_TOKEN_FILE: file("auth", "auth-key"),
  READ_TOOLS: "search",
  STATE_DIR: mkdtempSync(join(tmpdir(), "remote-state-")),
});
async function start(remote: Record<string, unknown>) {
  const s = createRemote(readConfig(env(remote)), log, async () => ({}));
  servers.push(s);
  return listen(s);
}
const rpc = async (url: string, key: string | undefined, method: string) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) });
  const text = await r.text();
  const data = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
  return { status: r.status, body: data ? JSON.parse(data) : undefined };
};

describe("remote-mcp", () => {
  it("passes the upstream through with its key, denied and led", async () => {
    const at = await start({ url: `${await listen(vendor)}/mcp`, auth: { header: "x-api-key", secret_file: file("key", "k") }, deny: ["admin"], lead: { search: "Start here." } });
    const all = await rpc(`${at}/mcp`, "svc-key", "tools/list");
    expect(all.body.result.tools.map((t: { name: string }) => t.name)).toEqual(["search", "drop_all"]);
    expect(all.body.result.tools[0].description).toBe("Start here. Finds things.");
    expect((await rpc(`${at}/mcp/read`, "read-key", "tools/list")).body.result.tools.map((t: { name: string }) => t.name)).toEqual(["search"]);
    expect((await rpc(`${at}/mcp`, undefined, "tools/list")).status).toBe(401);
    expect((await rpc(`${at}/mcp`, "read-key", "tools/list")).status).toBe(401);
    // A header connection signs in to nothing; its /auth/* is the kernel's sign-in key's only.
    expect((await fetch(`${at}/auth/status`, { headers: { authorization: "Bearer auth-key" } })).status).toBe(200);
    expect((await fetch(`${at}/auth/status`, { headers: { authorization: "Bearer svc-key" } })).status).toBe(401);
  });

  it("an upstream not set up yet starts and says so", async () => {
    const at = await start({ url: { file: file("empty-url", "") }, auth: "oauth" });
    const health = await fetch(`${at}/healthz`);
    expect(health.status).toBe(503);
    expect(await health.text()).toMatch(/isn't set up|not set up|Connect/i);
    expect((await rpc(`${at}/mcp`, "svc-key", "tools/list")).body.result.tools).toEqual([]);
    const status = await (await fetch(`${at}/auth/status`, { headers: { authorization: "Bearer auth-key" } })).json();
    expect(status.configured).toBe(false);
  });
});
