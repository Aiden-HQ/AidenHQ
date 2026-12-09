import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { modelToolName, toolUnavailable, withoutGoalArg, type AttemptRef } from "../kinds/index.ts";
import { authorize, scopeOf, type LimitsOf } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { ToolPorts, ToolResult } from "../writes/index.ts";
import type { SandboxCaller } from "./token.ts";

// A box's read tools: the parent agent's granted reads, offered over MCP at `/mcp`. There are no write tools by
// construction: the list keeps only `access = 'read'` and never the core connections, so a box can never start a session.

type ReadTool = { name: string; connection: string; tool: string; description: string; inputSchema: Record<string, unknown>; fenced: boolean };
// How a result reads to a model: the loop's own rendering (capped, fenced when the tool's output is untrusted), bound by
// the runtime, so a harness reads a granted tool's result exactly as the agent would. [R:core.fence-untrusted]
export type RenderResult = (r: ToolResult, tool: Pick<ReadTool, "connection" | "tool" | "fenced">) => string;
export type ReadTools = {
  list(ref: AttemptRef): Promise<ReadTool[]>;
  call(ref: AttemptRef, connection: string, tool: string, args: unknown): Promise<ToolResult>;
};

// The connections a box never reaches: the agent's own core tools, the coding tool itself and the loop's web tools (a box
// has its own browser).
const CORE = ["core", "code", "web"];
const Row = z.object({ connection: z.string(), tool: z.string(), description: z.string().nullable(), input_schema: z.unknown(), fenced: z.boolean() });
const lockTask = (tx: Tx, ref: AttemptRef) => tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [ref.ws, ref.task]);

// A thin adapter over the module host's read port: listed from the grants as the loop lists them, and each call
// authorized as the attempt that holds the work item now, before the read and again before its result is released.
export function readTools(store: Store, ports: Pick<ToolPorts, "read">, limits: LimitsOf): ReadTools {
  const list = (ref: AttemptRef) =>
    store.tx(async (tx) => {
      const { rows } = await tx.query(
        `select t.connection, t.tool, t.description, t.input_schema, t.fenced from core.grants g
         join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
         left join core.connections c on c.workspace_id = g.workspace_id and c.name = g.connection
         where g.workspace_id = $1 and g.agent_id = $2 and t.access = 'read' and t.drift is null and not (t.connection = any($3))
           and coalesce(c.status, '') <> 'disabled'
         order by t.connection, t.tool`,
        [ref.ws, ref.agent, CORE],
      );
      const item = (await tx.query("select work_item from core.attempts where workspace_id = $1 and id = $2", [ref.ws, ref.attempt])).rows[0]?.work_item;
      const scope = typeof item === "string" ? await scopeOf(tx, ref.ws, item) : null;
      return rows.flatMap((r) => {
        const t = Row.parse(r);
        if (toolUnavailable(t.connection, t.tool, t.input_schema) || (scope !== null && !scope.includes(`${t.connection}.${t.tool}`))) return [];
        const schema = t.input_schema;
        const inputSchema = typeof schema === "object" && schema !== null && !Array.isArray(schema) ? withoutGoalArg(Object.fromEntries(Object.entries(schema))) : { type: "object" };
        return [{ name: modelToolName(t.connection, t.tool), connection: t.connection, tool: t.tool, description: t.description ?? "", inputSchema, fenced: t.fenced }];
      });
    });
  return {
    list,
    async call(ref, connection, tool, args) {
      if (!(await list(ref)).some((t) => t.connection === connection && t.tool === tool)) return { kind: "refused", code: "unknown_tool", why: `unknown tool ${connection}.${tool}` };
      const c = { connection, tool, args };
      const before = await store.tx(async (tx) => (await lockTask(tx, ref), authorize(tx, ref, c, await limits(tx, ref.ws))));
      if (before.kind === "refused") return before;
      if (before.access !== "read") return { kind: "refused", code: "unknown_tool", why: `unknown tool ${connection}.${tool}` };
      const result = await ports.read(ref, c);
      // A revocation that commits while the read runs withholds its data.
      const after = await store.tx(async (tx) => (await lockTask(tx, ref), authorize(tx, ref, c, await limits(tx, ref.ws))));
      return after.kind === "refused" ? after : result;
    },
  };
}

// One stateless MCP server per request, so every call re-reads the caller: a token that died, a task marked untrusted
// since the last call, or a grant withdrawn all hold at once. `trusted` reads the caller again after a read, so a mark
// that commits while the read runs withholds its result.
export async function serveMcp(caller: SandboxCaller, req: Request, o: { tools: ReadTools; render: RenderResult; trusted(): Promise<boolean> }): Promise<Response> {
  const tools = o.tools;
  if (caller.kind !== "session") return new Response("forbidden", { status: 403 });
  const ref = caller.ref;
  // The work item's successor has not claimed it yet: the harness retries.
  if (!ref) return new Response("the session's work item is between attempts; retry shortly", { status: 503, headers: { "retry-after": "2" } });
  const listed = caller.untrusted ? [] : await tools.list(ref);
  const server = new Server({ name: "aidenhq", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listed.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: "object", ...t.inputSchema } })) }));
  server.setRequestHandler(CallToolRequestSchema, async (r) => {
    const t = listed.find((x) => x.name === r.params.name);
    if (!t) return { content: [{ type: "text", text: `unknown tool ${r.params.name.slice(0, 80)}` }], isError: true };
    const out = await tools.call(ref, t.connection, t.tool, r.params.arguments ?? {});
    if (!(await o.trusted())) return { content: [{ type: "text", text: `unknown tool ${t.name}` }], isError: true };
    return { content: [{ type: "text", text: o.render(out, t) }], ...(out.kind === "ok" ? {} : { isError: true }) };
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
