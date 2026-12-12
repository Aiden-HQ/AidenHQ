import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { SandboxCaller } from "./token.ts";
import { log } from "../kinds/index.ts";

// An agent run's tools, offered to the Codex process in its box over MCP (ADR 0024). The run's attempt waits on its box;
// each call is answered as that attempt (the one that holds the box's work item now, from the box token) by the loop's own
// dispatch, which the runtime binds here, so grants, fencing, the write record's gates and the signature hold exactly as
// they do for the loop.

// `ack`: its result is the core's own acknowledgement of a write it made (a handoff, a comment), never a connection's data.
export type AgentTool = { name: string; description: string; inputSchema: Record<string, unknown>; ack: boolean };
/** `caller.ref` is set: the attempt that holds the box's work item now. `untrusted`: ADR 0022's rule, read for this request. */
export type AgentCalls = {
  // Undefined while the attempt does not (yet, or any more) wait on this box: the box asks again.
  tools(caller: SandboxCaller & { ref: NonNullable<SandboxCaller["ref"]> }): Promise<AgentTool[] | undefined>;
  // The harness asked for its tool list: these are the names Codex registers for the box's thread.
  listed(caller: SandboxCaller & { ref: NonNullable<SandboxCaller["ref"]> }, names: string[]): Promise<void>;
  // `images`: data URLs a tool returned (a file read), shown to Codex beside its text.
  // `id`: the MCP request's id, so a transport retry of the same call is the same step (answered from its journal, never done twice).
  // `as`, `ack`: the tool that answered and its `ack`, when it is not the one listed under `name` (a tail tool's call, by the name it gives).
  // A call's answer went back to the box (it cleared the release check), answered without error.
  released(caller: SandboxCaller, name: string, args: Record<string, unknown>): Promise<void>;
  call(caller: SandboxCaller & { ref: NonNullable<SandboxCaller["ref"]> }, name: string, args: Record<string, unknown>, id?: string): Promise<{ text: string; isError: boolean; images?: string[]; as?: string; ack?: boolean }>;
  // The box got an answer the run's recorded calls do not hold (a refusal for a lost task, an answer withheld after the call ran).
  unrecorded(caller: SandboxCaller): Promise<void>;
  // Whether the run can call `name` now, listed or not.
  offers(caller: SandboxCaller & { ref: NonNullable<SandboxCaller["ref"]> }, name: string): Promise<boolean>;
};

// One call at a time per box (per generation): the run's effects and its progress count follow the order Codex asked in.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn);
  const settled = next.catch(() => undefined);
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return next;
}

// A data URL as an MCP image block; anything else is left out.
function imageBlock(url: string): { type: "image"; data: string; mimeType: string }[] {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(url);
  return m?.[1] && m[2] ? [{ type: "image", data: m[2], mimeType: m[1] }] : [];
}

const retry = () => new Response("the run is between attempts; retry shortly", { status: 503, headers: { "retry-after": "2" } });

// One stateless MCP server per request, as the box's read tools are served (tools.ts): every call re-reads the caller.
// `again`: the caller as its token resolves now, read when a queued call starts, so a generation retired, an attempt
// superseded or a task marked untrusted while the call waited is what the call sees.
export async function serveAgentMcp(caller: SandboxCaller, req: Request, o: { calls: AgentCalls; again(): Promise<SandboxCaller | undefined> }): Promise<Response> {
  if (caller.kind !== "session") return new Response("forbidden", { status: 403 });
  const ref = caller.ref;
  // The work item's successor has not claimed it yet: the harness retries.
  if (!ref) return retry();
  const who = { ...caller, ref };
  const listed = await o.calls.tools(who);
  // The box started before its attempt began waiting on it (an early start), or after the attempt moved on: Codex asks again.
  if (!listed) return retry();
  const offered: AgentTool[] = listed;
  const server = new Server({ name: "aidenhq", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await o.calls.listed(who, listed.map((t) => t.name));
    return { tools: listed.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: "object", ...t.inputSchema } })) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (r, extra) => {
    try {
      return await answer(r.params.name, r.params.arguments ?? {}, String(extra.requestId));
    } catch (e) {
      // The box gets an error no record holds.
      await o.calls.unrecorded(caller).catch((m: unknown) => log("error", "agent mcp", "a call's record could not be marked not whole", String(m).slice(0, 200)));
      throw e;
    }
  });
  async function answer(name: string, args: Record<string, unknown>, id: string) {
    const out = await serial(`${caller.sandbox}:${caller.gen}`, async () => {
      const now = await o.again();
      if (!now || now.kind !== "session" || now.gen !== caller.gen || !now.ref) {
        await o.calls.unrecorded(caller);
        return { text: "error: stale_authority: this run no longer holds its task; retry shortly", isError: true, untrusted: true };
      }
      const at = { ...now, ref: now.ref };
      return { ...(await o.calls.call(at, name, args, id)), untrusted: at.untrusted, at };
    });
    // A result is released only while the token still resolves to the attempt that ran it, and a task marked untrusted while a
    // call ran gets nothing back from a tool an untrusted run is not offered. The core's acknowledgement of its own write always
    // is: it says what was done (a handoff that gave the task back ends this run's hold on it by design).
    const real = ("as" in out && out.as) || name;
    const ack = "ack" in out && out.ack !== undefined ? out.ack : offered.find((t) => t.name === name)?.ack === true;
    // What the box was answered (its release check below still decides): recorded first, so the check is the last word.
    if (!out.isError && "at" in out && out.at) await o.calls.released(out.at, real, args);
    if ("at" in out && out.at && !ack) {
      const after = await o.again();
      if (!after?.ref || after.gen !== out.at.gen || after.ref.attempt !== out.at.ref.attempt || after.ref.fence !== out.at.ref.fence) {
        await o.calls.unrecorded(out.at);
        return { content: [{ type: "text", text: "error: stale_authority: this run no longer holds its task" }], isError: true };
      }
      if (!out.untrusted && after.untrusted && !(await o.calls.offers({ ...out.at, untrusted: true }, real))) {
        await o.calls.unrecorded(out.at);
        return { content: [{ type: "text", text: `unknown tool ${real.slice(0, 80)}` }], isError: true };
      }
    }
    const images = "images" in out && out.images ? out.images.flatMap(imageBlock) : [];
    return { content: [{ type: "text" as const, text: out.text }, ...images], ...(out.isError ? { isError: true } : {}) };
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
