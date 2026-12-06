import type { Connection } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { ToolResult } from "../writes/index.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { targetOf, type Plan } from "./render-check.ts";

// An http connection with no code of its own (an owner-added API) serves two built-in tools: `get` reads a path under
// its base, and `request` sends any method there as a reviewed write. The kernel renders and sends both; nothing leaves
// for a host that is not the connection's.

const Path = z.string().min(1).max(2000).describe("A path under the API's address, e.g. /v1/items");
const Query = z.record(z.string(), z.string()).optional().describe("Query parameters");
const GetArgs = z.strictObject({ path: Path, query: Query });
const RequestArgs = z.strictObject({ method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]), path: Path, query: Query, body: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional().describe("A JSON object or array") }).refine((a) => a.method !== "GET" || a.body === undefined, "a GET carries no body");

/** The built-in tools as a tool list gives them. */
export const RAW_TOOLS = [
  { name: "get", description: "Read from this API: a GET of a path under its address.", inputSchema: z.toJSONSchema(GetArgs) },
  { name: "request", description: "Send a request to this API, reviewed before it goes. The body goes as JSON.", inputSchema: z.toJSONSchema(RequestArgs) },
];
export const RAW_TOOL_NAMES = RAW_TOOLS.map((t) => t.name);

/** The one request `request` sends: the args as the agent gave them, so what is reviewed is what goes out. */
export function rawPlan(tool: string, args: unknown): Plan | string {
  if (tool !== "request") return `${tool} is not a built-in write`;
  const a = RequestArgs.safeParse(args);
  if (!a.success) return `request takes { method, path, query?, body? }: ${a.error.issues[0]?.message ?? "bad arguments"}`;
  return { requests: [{ method: a.data.method, path: a.data.path, ...(a.data.query ? { query: a.data.query } : {}), ...(a.data.body !== undefined ? { body: a.data.body } : {}) }] };
}

const MAX_READ = 2 * 1024 * 1024;

/** The built-in read: a GET under the connection's base with its credential. A non-2xx answer is a failure naming it. */
export async function rawGet(c: Connection, args: unknown, o: { net: NetPolicy; headers?: Record<string, string>; timeoutMs: number; signal?: AbortSignal }): Promise<ToolResult> {
  const a = GetArgs.safeParse(args);
  if (!a.success) return { kind: "refused", code: "bad_args", why: `get takes { path, query? }: ${a.error.issues[0]?.message ?? "bad arguments"}` };
  const url = targetOf(c, { method: "GET", path: a.data.path, ...(a.data.query ? { query: a.data.query } : {}) }, { allowHttp: o.net.allowHttp });
  if (typeof url === "string") return { kind: "refused", code: "bad_args", why: url };
  let res;
  try {
    res = await o.net.request(url, { method: "GET", headers: { accept: "application/json, text/plain;q=0.9, */*;q=0.1", ...(o.headers ?? {}) }, timeoutMs: o.timeoutMs, maxBytes: MAX_READ, ...(o.signal ? { signal: o.signal } : {}) });
  } catch (err) {
    return { kind: "failed", error: `the API didn't answer: ${err instanceof Error ? err.message : String(err)}` };
  }
  const text = res.body.toString("utf8");
  if (res.status < 200 || res.status > 299) return { kind: "failed", error: `the API answered ${res.status}: ${text.slice(0, 500)}` };
  let body: unknown = text;
  if ((res.headers["content-type"] ?? "").includes("json")) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { kind: "ok", result: { status: res.status, body } };
}
