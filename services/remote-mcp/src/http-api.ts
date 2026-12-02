// A plain HTTP API as an MCP server with two tools: `get` (a read) and `request` (every other method, a write the kernel gates).
// The credential is injected here; the caller names a path and query only. Redirects are never followed.
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { readFile, type Served } from "./config.js";
import { target, type Policy } from "./policy.js";

const MAX_CHARS = 100_000;
const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
const text = (t: string, isError = false): CallToolResult => ({ isError, content: [{ type: "text", text: t }] });

export function httpTools(instructions: string): Tool[] {
  const purpose = instructions ? ` ${instructions.slice(0, 300)}` : "";
  const where = { path: { type: "string", description: "Path on the API's host, e.g. /v1/items" }, query: { type: "object", description: "Query parameters" } };
  return [
    { name: "get", description: `GET a path on this API.${purpose}`, inputSchema: { type: "object", properties: where, required: ["path"] }, annotations: { readOnlyHint: true } },
    {
      name: "request",
      description: `Change data on this API with POST, PUT, PATCH or DELETE (use get to read).${purpose}`,
      inputSchema: { type: "object", properties: { method: { type: "string", enum: WRITE_METHODS }, ...where, body: { description: "JSON value or string to send" } }, required: ["method", "path"] },
    },
  ];
}

export interface Reply { status: number; body: string }

/** One call to the API: destination checked, credential added, answer capped. */
export async function send(s: Pick<Served, "url" | "url_file" | "auth" | "base_path">, policy: Policy, method: string, path: string, query?: Record<string, unknown>, body?: unknown): Promise<Reply> {
  const rawUrl = s.url ?? readFile(s.url_file);
  if (!URL.canParse(rawUrl)) throw new Error("the connection has no address yet");
  const base = new URL(rawUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new Error("the address must be http or https");
  const url = target(base, s.base_path ?? base.pathname, path, query);
  const headers: Record<string, string> = { accept: "application/json, text/plain;q=0.9, */*;q=0.5" };
  if (s.auth.mode === "header") {
    if (base.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(base.hostname)) throw new Error("a credential is sent only over https");
    headers[s.auth.header] = readFile(s.auth.secret_file);
  } else if (s.auth.mode === "oauth") throw new Error("OAuth isn't available for an HTTP API connection");
  let payload: string | undefined;
  if (body !== undefined && method !== "GET") {
    payload = typeof body === "string" ? body : JSON.stringify(body);
    headers["content-type"] = typeof body !== "string" || /^\s*[[{]/.test(body) ? "application/json" : "text/plain";
    headers["content-length"] = String(Buffer.byteLength(payload));
  }
  await policy.resolve(url.hostname);
  return new Promise<Reply>((resolve, reject) => {
    const write = method !== "GET";
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, { method, headers, lookup: policy.lookup as never, timeout: 30_000 }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0, cut = false, ended = false, settled = false;
      const settle = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
      // A response cut at the size limit is the API's own answer (the status stands); one that stops for any other reason is not.
      const lost = () => (write ? new Error("outcome unknown: the API's answer was cut off (it may have run; don't repeat it)") : undefined);
      const done = () => {
        const all = Buffer.concat(chunks).toString("utf8");
        settle(() => resolve({ status: res.statusCode ?? 0, body: all.length > MAX_CHARS || size > MAX_CHARS * 4 ? `${all.slice(0, MAX_CHARS)}\n[cut at ${MAX_CHARS} characters]` : all }));
      };
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size <= MAX_CHARS * 4) chunks.push(c);
        else { cut = true; res.destroy(); }
      });
      res.on("end", () => { ended = true; done(); });
      // A close before the end, or a stream error, means the answer never arrived: a write may have run, so it is unknown.
      res.on("close", () => { if (ended || cut) return done(); const e = lost(); if (e) settle(() => reject(e)); else done(); });
      res.on("error", (e: Error) => { if (cut) return; const u = lost(); settle(() => reject(u ?? e)); });
    });
    // A write is sent: whatever loses its answer after that (a timeout, a reset) may have run at the vendor, so it is reported
    // as unknown, never a plain failure. A failure before the send (a lookup) never left here.
    req.on("timeout", () => req.destroy(new Error(write ? "outcome unknown: the API didn't answer in 30 s (it may have run; don't repeat it)" : "the API didn't answer in 30 s")));
    req.on("error", (e: Error) => reject(String(e.message).startsWith("outcome unknown") ? e : write && req.writableFinished ? new Error(`outcome unknown: ${e.message} (it may have run; don't repeat it)`) : e));
    req.end(payload);
  });
}

const shown = (r: Reply) => `HTTP ${r.status}\n${r.body}`;

/** Runs one tools/call: `get` and `request`'s shape is checked here, the kernel decides who may call which. */
async function callTool(s: Served, policy: Policy, name: string, a: Record<string, unknown>): Promise<CallToolResult> {
  try {
    if (typeof a.path !== "string") return text("path is required", true);
    const query = a.query && typeof a.query === "object" ? (a.query as Record<string, unknown>) : undefined;
    // A vendor's 4xx/5xx is a failed call (the status and body stay readable).
    const answered = (r: Reply) => text(shown(r), r.status >= 400);
    if (name === "get") return answered(await send(s, policy, "GET", a.path, query));
    if (name !== "request") return text(`unknown tool ${name}`, true);
    const method = String(a.method ?? "").toUpperCase();
    if (!WRITE_METHODS.includes(method)) return text(`method must be one of ${WRITE_METHODS.join(", ")}; use get to read`, true);
    return answered(await send(s, policy, method, a.path, query, a.body));
  } catch (err) {
    // The send path says "outcome unknown" when the call may have reached the API; anything else never left here (so "not sent").
    const why = (err as Error).message.slice(0, 300);
    return text(why.startsWith("outcome unknown:") ? why : `Not sent or failed: ${why}`, true);
  }
}

/** Serves one request of an HTTP connection's /mcp (stateless Streamable HTTP); `body` is already read and the caller checked. */
export async function serveHttpMcp(s: Served, policy: Policy, req: IncomingMessage, res: ServerResponse, body: unknown) {
  const server = new Server({ name: s.name, version: "0.1.0" }, { capabilities: { tools: {} }, instructions: s.instructions });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: httpTools(s.instructions) }));
  server.setRequestHandler(CallToolRequestSchema, async (r) => callTool(s, policy, r.params.name, (r.params.arguments ?? {}) as Record<string, unknown>));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
