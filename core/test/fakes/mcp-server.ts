import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

// A vendor's MCP server over Streamable HTTP, built on the SDK's server: it serves a recorded tools/list fixture, records
// every tools/call it receives, and answers each as the test tells it (a result, a JSON-RPC error, an HTTP status, a
// dropped connection, or a 200 that ends without the reply). The fixtures are raw JSON Schema, as a vendor lists them, so
// it uses the SDK's low-level `Server` (whose tools take raw schemas) rather than `McpServer` (whose tools take zod).

export type FakeTool = { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean } };
type Answer =
  | { result: unknown }
  | { rpcError: { code: number; message: string } }
  | { status: number; body?: string }
  // Closes the connection after reading the request, with no answer; `forget` also ends every session first.
  | { drop: true; forget?: boolean }
  // Answers 200 with an event stream that ends without the reply.
  | { unanswered: true };
// `headers`: the request's headers, recorded only for a fake made with `headers: true`.
export type Call = { name: string; arguments: unknown; session: string | undefined; authorization: string | undefined; headers?: IncomingMessage["headers"] };

const Msg = z.object({ id: z.union([z.string(), z.number()]).optional(), method: z.string(), params: z.object({ name: z.string().optional(), arguments: z.unknown().optional() }).loose().optional() });
const text = (t: string) => ({ content: [{ type: "text", text: t }] });

export async function fakeMcp(o: { tools: FakeTool[]; sse?: boolean; headers?: boolean }) {
  const calls: Call[] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  // `toolsFor`: a list per sign-in (its Authorization header), or "fail" for a list the vendor cannot give; else everyone sees `tools`.
  const state = { tools: o.tools, toolsFor: undefined as ((authorization: string | undefined) => FakeTool[] | "fail") | undefined, answer: (_c: Call): Answer => ({ result: text("ok") }) };
  // The answer chosen for a tools/call, by its JSON-RPC id, for the SDK handler to give.
  const chosen = new Map<string | number, { result: unknown } | { rpcError: { code: number; message: string } }>();

  const session = async (): Promise<StreamableHTTPServerTransport> => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: !o.sse,
      onsessioninitialized: (id) => void sessions.set(id, transport),
    });
    const server = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
      const auth = extra.requestInfo?.headers.authorization;
      const listed = state.toolsFor?.(typeof auth === "string" ? auth : undefined) ?? state.tools;
      if (listed === "fail") throw new McpError(-32603, "the list is unavailable");
      return { tools: listed } as never;
    });
    server.setRequestHandler(CallToolRequestSchema, async (_req, extra) => {
      const a = chosen.get(extra.requestId);
      chosen.delete(extra.requestId);
      if (a && "rpcError" in a) throw new McpError(a.rpcError.code, a.rpcError.message);
      return (a?.result ?? text("ok")) as never;
    });
    await server.connect(transport);
    return transport;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, raw: string) => {
    const body: unknown = raw ? JSON.parse(raw) : undefined;
    const m = Msg.safeParse(body);
    const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
    if (m.success && m.data.method === "initialize") return (await session()).handleRequest(req, res, body);
    const transport = sid ? sessions.get(sid) : undefined;
    if (!transport) return void res.writeHead(404).end("unknown session");
    if (m.success && m.data.method === "tools/call" && m.data.id !== undefined) {
      const call: Call = { name: m.data.params?.name ?? "", arguments: m.data.params?.arguments, session: sid, authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined, ...(o.headers ? { headers: req.headers } : {}) };
      calls.push(call);
      const a = state.answer(call);
      if ("drop" in a) {
        if (a.forget) sessions.clear();
        return void req.socket.destroy();
      }
      if ("status" in a) return void res.writeHead(a.status).end(a.body ?? "");
      if ("unanswered" in a) return void res.writeHead(200, { "content-type": "text/event-stream" }).end(": keep-alive\n\n");
      chosen.set(m.data.id, a);
    }
    return transport.handleRequest(req, res, body);
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () =>
      void handle(req, res, raw).catch((err: unknown) => {
        console.error("fake mcp:", err);
        if (!res.headersSent) res.writeHead(500).end();
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    state,
    text,
    // Every session ends: the next request on an old session id gets 404.
    forget: () => sessions.clear(),
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
