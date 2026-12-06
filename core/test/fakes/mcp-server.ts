import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";

// A vendor's MCP server over Streamable HTTP: it serves a recorded tools/list fixture, records every tools/call it
// receives, and answers each as the test tells it (a result, a JSON-RPC error, an HTTP status, or a dropped connection).

export type FakeTool = { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean } };
type Answer =
  | { result: unknown }
  | { rpcError: { code: number; message: string } }
  | { status: number; body?: string }
  // Closes the connection after reading the request, with no answer; `forget` also ends every session first.
  | { drop: true; forget?: boolean };
export type Call = { name: string; arguments: unknown; session: string | undefined; authorization: string | undefined };

const Msg = z.object({ id: z.unknown().optional(), method: z.string(), params: z.object({ name: z.string().optional(), arguments: z.unknown().optional() }).loose().optional() });
const text = (t: string) => ({ content: [{ type: "text", text: t }] });

export async function fakeMcp(o: { tools: FakeTool[]; sse?: boolean }) {
  const calls: Call[] = [];
  const sessions = new Set<string>();
  const state = { tools: o.tools, answer: (_c: Call): Answer => ({ result: text("ok") }) };
  const reply = (res: ServerResponse, id: unknown, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const msg = JSON.stringify({ jsonrpc: "2.0", id, ...body });
    if (o.sse) {
      res.writeHead(200, { "content-type": "text/event-stream", ...headers });
      res.end(`event: message\ndata: ${msg}\n\n`);
    } else {
      res.writeHead(200, { "content-type": "application/json", ...headers });
      res.end(msg);
    }
  };
  const handle = (req: IncomingMessage, res: ServerResponse, raw: string) => {
    const m = Msg.parse(JSON.parse(raw));
    const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
    if (m.method === "initialize") {
      const id = randomUUID();
      sessions.add(id);
      return reply(res, m.id, { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } }, { "mcp-session-id": id });
    }
    if (!sid || !sessions.has(sid)) {
      res.writeHead(404).end("unknown session");
      return;
    }
    if (m.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    if (m.method === "tools/list") return reply(res, m.id, { result: { tools: state.tools } });
    if (m.method === "tools/call") {
      const call: Call = { name: m.params?.name ?? "", arguments: m.params?.arguments, session: sid, authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined };
      calls.push(call);
      const a = state.answer(call);
      if ("drop" in a) {
        if (a.forget) sessions.clear();
        req.socket.destroy();
        return;
      }
      if ("status" in a) {
        res.writeHead(a.status).end(a.body ?? "");
        return;
      }
      return reply(res, m.id, "result" in a ? { result: a.result } : { error: a.rpcError });
    }
    reply(res, m.id, { error: { code: -32601, message: "unknown method" } });
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => handle(req, res, raw));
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
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
