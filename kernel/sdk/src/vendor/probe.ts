// A vendor connection's probe, run by hand in its container: lists the vendor MCP's tools (annotations and input schemas), or
// makes one call. Reads the stored access token without refreshing it (never races the proxy: if it expired, use any tool
// through the proxy once, then retry). The MCP SDK is a peer dependency.
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

type McpClient = Pick<Client, "listTools" | "callTool" | "close">;

/**
 * `argv`: `[tool, argsJson]` to call one tool, empty to list. `show` picks the tools listed in full (all by default); every name
 * the filter `list` keeps is printed after them. `readOnlyOnly` refuses a tool the vendor doesn't mark read-only. `extra` adds
 * arguments to the call (a site id the proxy also adds).
 */
export async function probeMcp(o: {
  url: string; tokenFile: string; name: string; argv: string[];
  list?: (t: Tool) => boolean; show?: (t: Tool) => boolean; readOnlyOnly?: boolean;
  extra?: (client: McpClient) => Promise<Record<string, unknown>>;
  print?: (s: string) => void; client?: McpClient;
}): Promise<void> {
  const print = o.print ?? ((s: string) => console.log(s));
  let client = o.client;
  if (!client) {
    const token = JSON.parse(readFileSync(o.tokenFile, "utf8")).access_token;
    const c = new Client({ name: o.name, version: "0.1.0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(o.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    client = c;
  }
  try {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const p = await client.listTools(cursor ? { cursor } : undefined);
      tools.push(...p.tools);
      cursor = p.nextCursor;
    } while (cursor);
    const [tool, args] = o.argv;
    if (!tool) {
      const listed = tools.filter(o.list ?? (() => true));
      for (const t of listed.filter(o.show ?? (() => true))) print(JSON.stringify({ name: t.name, annotations: t.annotations, description: t.description?.slice(0, 600), inputSchema: t.inputSchema }, null, 1));
      print(`tools: ${listed.map((t) => t.name).join(", ")}`);
      return;
    }
    if (o.readOnlyOnly && tools.find((t) => t.name === tool)?.annotations?.readOnlyHint !== true) throw new Error(`${tool} isn't marked read-only`);
    const extra = o.extra ? await o.extra(client) : {};
    print(JSON.stringify(await client.callTool({ name: tool, arguments: { ...(args ? JSON.parse(args) : {}), ...extra } }), null, 1).slice(0, 8000));
  } finally {
    await client.close();
  }
}
