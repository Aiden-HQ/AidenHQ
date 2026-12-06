// Shared fixtures: the owner's identity and a scripted client for the write tests.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export const ME = { user_id: 42, usernames: ["owner"], name: "Owner" };
export const log = { info() {}, warn() {}, error() {} };
export const tmp = (name: string) => join(mkdtempSync(join(tmpdir(), "tg-adapter-")), name);

/** An MCP client wired to `server` in process. */
export async function connect(server: McpServer): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
