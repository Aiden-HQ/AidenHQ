import type { Connection } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { ToolResult } from "../writes/index.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { redactText, redactValue, secretsOf } from "./redact.ts";
import { targetOf, type Plan, type PlanRequest } from "./plan-check.ts";
import { errText } from "../kinds/index.ts";


// An owner-added HTTP API serves two built-in tools: `get` reads a path under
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

// Under the address the owner gave, never elsewhere on its host: same origin, and the base's path as a whole prefix.
function underBase(c: Connection, req: PlanRequest, allowHttp: boolean): URL | string {
  if (c.transport.kind !== "http") return "not an http connection";
  const url = targetOf(c, req, { allowHttp });
  if (typeof url === "string") return url;
  const base = new URL(c.transport.base);
  const prefix = base.pathname.replace(/\/+$/, "");
  const inside = url.origin === base.origin && (prefix === "" || url.pathname === prefix || url.pathname.startsWith(`${prefix}/`));
  return inside ? url : `${url.origin}${url.pathname} is outside ${base.origin}${prefix || "/"}`;
}

/** The one request `request` sends: the args as the agent gave them, so what is reviewed is what goes out. */
export function rawPlan(c: Connection, tool: string, args: unknown, allowHttp: boolean): Plan | string {
  if (tool !== "request") return `${tool} is not a built-in write`;
  const a = RequestArgs.safeParse(args);
  if (!a.success) return `request takes { method, path, query?, body? }: ${a.error.issues[0]?.message ?? "bad arguments"}`;
  const req: PlanRequest = { method: a.data.method, path: a.data.path, ...(a.data.query ? { query: a.data.query } : {}), ...(a.data.body !== undefined ? { body: a.data.body } : {}) };
  const url = underBase(c, req, allowHttp);
  return typeof url === "string" ? url : { requests: [req] };
}

const MAX_READ = 2 * 1024 * 1024;

/** The built-in read: a GET under the connection's base with its credential. A non-2xx answer is a failure naming it. */
/** `answered`: told the API's HTTP status once it answers, or undefined when the request got no answer. */
export async function rawGet(c: Connection, args: unknown, o: { net: NetPolicy; headers?: Record<string, string>; timeoutMs: number; signal?: AbortSignal; answered?(status: number | undefined): void }): Promise<ToolResult> {
  const a = GetArgs.safeParse(args);
  if (!a.success) return { kind: "refused", code: "bad_args", why: `get takes { path, query? }: ${a.error.issues[0]?.message ?? "bad arguments"}` };
  const url = underBase(c, { method: "GET", path: a.data.path, ...(a.data.query ? { query: a.data.query } : {}) }, o.net.allowHttp);
  if (typeof url === "string") return { kind: "refused", code: "bad_args", why: url };
  let res;
  let status: number | undefined;
  try {
    res = await o.net.request(url, { method: "GET", headers: { accept: "application/json, text/plain;q=0.9, */*;q=0.1", ...(o.headers ?? {}) }, timeoutMs: o.timeoutMs, maxBytes: MAX_READ, ...(o.signal ? { signal: o.signal } : {}), onResponse: (st) => void (status = st) });
  } catch (err) {
    o.answered?.(status);
    return { kind: "failed", error: `the API didn't answer: ${errText(err)}` };
  }
  o.answered?.(res.status);
  // An API that echoes its request never hands the credential back: the text, and the decoded answer value by value.
  const secrets = secretsOf(o.headers);
  const text = res.body.toString("utf8");
  if (res.status < 200 || res.status > 299) return { kind: "failed", error: `the API answered ${res.status}: ${redactText(text, secrets).slice(0, 500)}` };
  let body: unknown = text;
  if ((res.headers["content-type"] ?? "").includes("json")) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { kind: "ok", result: { status: res.status, body: redactValue(body, secrets) } };
}
