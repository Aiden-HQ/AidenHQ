import { toolsOf, type Connection } from "@aidenhq/core-sdk";
import { z } from "zod";
import { refuse, type AttemptRef, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import type { ToolPorts, ToolResult } from "../writes/index.ts";
import type { Credentials } from "./host-api.ts";
import type { Mcp } from "./mcp.ts";
import { upsertTool, type LoadedModule, type Registry } from "./registry.ts";
import { normaliseToolSchema } from "./tool-schema.ts";
import type { InvokeResult, LiveCall, Workers } from "./workers.ts";

// The module host's side of a tool call: `prepare` (refusal, schema, account, the module's `hook:args`), `read` (the
// transport, `hook:result`, the size cap), and the catalog that keeps each tool's description and schema current and
// disables a tool the vendor changed under it.

/** The most an agent is handed from one call (today's kernel value). */
const MAX_RESULT = 1024 * 1024;
export const oversized = (connection: string, tool: string, n: number) =>
  `oversized-result: ${connection}.${tool} answered ${n} bytes, over the ${MAX_RESULT}-byte limit an agent is handed. The call ran; ask for less (a narrower query, a page, a field list), and don't repeat a write.`;
const REFRESH_MS = 10 * 60_000;
// The problem text a drift writes, so the catalog clears its own problem and never another (hanging, a refused module).
const DRIFT = "upstream changed: ";

type ToolCall = { connection: string; tool: string; args: unknown };
type Prepared = { args: unknown; account?: string };
type ToolHost = {
  ports: ToolPorts;
  // A read module code makes as its caller: prepared and capped like an agent's, within the caller's own call.
  readFor(ref: AttemptRef | undefined, c: ToolCall, parent: LiveCall): Promise<ToolResult>;
  // Every connection's tool list into the catalog, with the drift rule. `live: false` reads the lists stored last time
  // instead of asking vendors, so a start applies a known drift before it serves anything.
  refresh(o?: { live: boolean }): Promise<void>;
  stop(): Promise<void>;
};
type Deps = { store: Store; ws: WorkspaceId; registry: Registry; workers: Workers; mcp: Mcp; credentials: Credentials; timeoutOf(connection: string): number };

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ToolRow = z.object({ sends: z.object({ refuse: z.string().optional() }).nullable(), input_schema: z.unknown() });
// An upstream tool as tools/list gives it, and as a worker's `hook:tools` declares its own.
const Listed = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.unknown().optional(),
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).loose().optional(),
});
type Listed = z.infer<typeof Listed>;
const ListPage = z.object({ tools: z.array(z.unknown()), nextCursor: z.string().optional() });
const Declared = z.record(z.string(), z.record(z.string(), z.object({ description: z.string().optional(), input_schema: z.unknown().optional() })));

const invokeFailure = (r: Exclude<InvokeResult, { ok: true }>): ToolResult => (r.error === "refused" ? { kind: "refused", code: "refused", why: r.why } : { kind: "failed", error: r.why });

/** The text an MCP tool result carries: its text parts, and anything else as JSON. */
export function mcpText(result: unknown): string {
  const content = isMap(result) && Array.isArray(result.content) ? result.content : [];
  return content.map((c) => (isMap(c) && c.type === "text" && typeof c.text === "string" ? c.text : JSON.stringify(c))).join("\n");
}

// One schema check per distinct schema: a schema zod cannot read is left to the vendor, which validates anyway.
const schemas = new Map<string, z.ZodType | null>();
function argsError(schema: unknown, args: unknown): string | undefined {
  const key = JSON.stringify(schema);
  let s = schemas.get(key);
  if (s === undefined) {
    try {
      s = isMap(schema) ? z.fromJSONSchema(schema) : null;
    } catch {
      s = null;
    }
    schemas.set(key, s);
  }
  if (!s) return undefined;
  const r = s.safeParse(args);
  return r.success ? undefined : r.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ");
}

// Why a declared tool is disabled against the upstream list, if it is.
function drift(c: Connection, tool: string, access: string, signs: string | null, upstream: Listed | undefined): string | undefined {
  if (!upstream) return `tool ${tool} is gone upstream`;
  if (signs) {
    const props = isMap(upstream.inputSchema) && isMap(upstream.inputSchema.properties) ? upstream.inputSchema.properties : {};
    const field = props[signs];
    const text = isMap(field) && (field.type === "string" || (Array.isArray(field.type) && field.type.includes("string")));
    if (!text) return `tool ${tool} signs ${signs}, which upstream no longer takes as text`;
  }
  if (access === "read" && c.read_hint === "trust" && upstream.annotations?.readOnlyHint === false) return `tool ${tool} is tagged read but upstream says it writes`;
  return undefined;
}

export function createToolHost(d: Deps): ToolHost {
  const owner = (connection: string): { m: LoadedModule; c: Connection } | undefined => {
    const m = d.registry.ownerOf(connection);
    const c = m?.manifest.connections?.[connection];
    return m && c ? { m, c } : undefined;
  };

  const prepare = async (ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }): Promise<Prepared | Refusal> => {
    if (c.ws !== d.ws) return refuse("other_workspace", "this module host serves another workspace");
    const o = owner(c.connection);
    if (!o) return refuse("unavailable", `no loaded module serves ${c.connection}`);
    const { rows } = await d.store.pool.query(
      `select t.sends, t.input_schema, n.status from core.tools t join core.connections n on n.workspace_id = t.workspace_id and n.name = t.connection
       where t.workspace_id = $1 and t.connection = $2 and t.tool = $3`,
      [d.ws, c.connection, c.tool],
    );
    if (!rows[0]) return refuse("unknown_tool", `${c.connection}.${c.tool} is not offered: it is unknown, or disabled because the vendor changed it (see the connection's status)`);
    const row = ToolRow.parse(rows[0]);
    if (row.sends?.refuse !== undefined) return refuse("tool_refuses", row.sends.refuse);
    if (rows[0].status === "needs_connect") return refuse("not_connected", `${c.connection} is not connected: connect it in Settings → Connections`);
    let args = c.args;
    let account: string | undefined;
    if (o.c.accounts === "many" && isMap(args) && typeof args.account === "string") {
      account = args.account;
      const credentialed = o.c.transport.kind === "mcp" || o.c.transport.kind === "http";
      // A named account must be one the kernel holds a credential for; it is never sent through another.
      if (credentialed && !(await d.credentials.headers({ connection: c.connection, account }))) return refuse("unknown_account", `${c.connection} has no account ${account}`);
      // A vendor MCP server knows nothing of the kernel's accounts.
      if (o.c.transport.kind === "mcp") args = Object.fromEntries(Object.entries(args).filter(([k]) => k !== "account"));
    }
    const bad = argsError(row.input_schema, args);
    if (bad) return refuse("bad_args", bad);
    if (o.m.bundle) {
      const r = await d.workers.invoke(o.m.name, "hook:args", { connection: c.connection, tool: c.tool, args, ...(account ? { account } : {}) }, d.timeoutOf(c.connection), {
        ...(ref ? { ref } : {}),
        bound: { connection: c.connection, account: account ?? "default" },
      });
      if ("ok" in r) {
        // The hook pins or refuses; an answer with neither keeps the arguments as they are.
        if (isMap(r.value) && typeof r.value.refuse === "string") return refuse("hook_refused", r.value.refuse);
        if (isMap(r.value) && "args" in r.value) args = r.value.args;
      } else if (r.error !== "no_handler") return refuse("hook_failed", `${c.connection}'s hook:args: ${r.why}`);
    }
    return { args, ...(account ? { account } : {}) };
  };

  // The transport call, then the module's `hook:result`, then the cap. `parent`: module code's own call, which the read
  // never outlives.
  const readRaw = async (ref: AttemptRef | undefined, c: ToolCall, parent?: LiveCall): Promise<ToolResult> => {
    if (ref && ref.ws !== d.ws) return refuse("other_workspace", "this module host serves another workspace");
    const p = await prepare(ref, { ...c, ws: d.ws });
    if ("kind" in p) return p;
    const o = owner(c.connection);
    if (!o) return refuse("unavailable", `no loaded module serves ${c.connection}`);
    if (parent && (parent.ended || Date.now() >= parent.deadline)) return refuse("cancelled", "the calling module's call ended");
    const ms = parent ? Math.min(d.timeoutOf(c.connection), parent.deadline - Date.now()) : d.timeoutOf(c.connection);
    const bound = { connection: c.connection, account: p.account ?? "default" };
    let out: ToolResult;
    switch (o.c.transport.kind) {
      case "worker":
      case "http": {
        // A child is cancelled the moment its caller ends, however it ends.
        const stop = new AbortController();
        const hook = () => stop.abort();
        parent?.cleanup.push(hook);
        try {
          const r = await d.workers.invoke(o.m.name, `tool:${c.connection}.${c.tool}`, p.args, ms, { ...(ref ? { ref } : {}), bound, signal: stop.signal });
          out = "ok" in r ? { kind: "ok", result: r.value } : invokeFailure(r);
        } finally {
          const i = parent?.cleanup.indexOf(hook) ?? -1;
          if (i >= 0) parent?.cleanup.splice(i, 1);
        }
        break;
      }
      case "mcp": {
        const r = await d.mcp.request(c.connection, bound.account, "tools/call", { name: c.tool, arguments: p.args }, { write: false });
        if (r.kind === "ok") out = isMap(r.result) && r.result.isError === true ? { kind: "failed", error: mcpText(r.result) } : { kind: "ok", result: isMap(r.result) && r.result.structuredContent !== undefined ? r.result.structuredContent : mcpText(r.result) };
        else if (r.kind === "too_big") return { kind: "ok", result: oversized(c.connection, c.tool, r.bytes) };
        else if (r.kind === "rpc_error") out = { kind: "failed", error: `${c.connection} refused the call (${r.code}): ${r.message}` };
        else if (r.kind === "http") out = { kind: "failed", error: `${c.connection} answered ${r.status}: ${r.body.slice(0, 500)}` };
        else out = { kind: "failed", error: `${c.connection}: ${r.why}` };
        break;
      }
      case "adapter":
        return refuse("not_wired", `${c.connection} is an adapter connection: its reads go through the adapter client`);
      default: {
        const never: never = o.c.transport;
        return never;
      }
    }
    if (out.kind !== "ok") return out;
    let result = out.result;
    if (o.m.bundle) {
      const r = await d.workers.invoke(o.m.name, "hook:result", { connection: c.connection, tool: c.tool, args: p.args, result }, d.timeoutOf(c.connection), { ...(ref ? { ref } : {}), bound });
      if ("ok" in r && isMap(r.value) && "result" in r.value) result = r.value.result;
      else if (!("ok" in r) && r.error !== "no_handler") return { kind: "failed", error: `${c.connection}'s hook:result: ${r.why}` };
    }
    const text = typeof result === "string" ? result : JSON.stringify(result ?? null);
    return Buffer.byteLength(text) > MAX_RESULT ? { kind: "ok", result: oversized(c.connection, c.tool, Buffer.byteLength(text)) } : { kind: "ok", result };
  };

  // One connection's tool list: the vendor's tools/list for MCP (the stored one when the vendor can't be reached, so a
  // drift found earlier holds across a restart), or the worker's `hook:tools` for code connections.
  async function listOf(name: string, m: LoadedModule, c: Connection, live: boolean): Promise<{ listed: Listed[]; upstream: boolean } | undefined> {
    if (c.transport.kind === "mcp") {
      const stored = async () => {
        const { rows } = await d.store.pool.query("select tools_seen from core.connections where workspace_id = $1 and name = $2", [d.ws, name]);
        const seen = z.array(Listed).safeParse(rows[0]?.tools_seen);
        return seen.success && seen.data.length ? { listed: seen.data, upstream: false } : undefined;
      };
      if (!live) return stored();
      const tools: Listed[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 50; page++) {
        const r = await d.mcp.request(name, "default", "tools/list", cursor ? { cursor } : {}, { write: false });
        const p = r.kind === "ok" ? ListPage.safeParse(r.result) : undefined;
        if (!p?.success) return stored();
        for (const t of p.data.tools) {
          const l = Listed.safeParse(t);
          if (l.success) tools.push(l.data);
        }
        cursor = p.data.nextCursor;
        if (!cursor) break;
      }
      const deny = c.deny ? new RegExp(c.deny) : undefined;
      return { listed: tools.filter((t) => !deny?.test(t.name)), upstream: true };
    }
    if (!m.bundle || c.transport.kind === "adapter") return undefined;
    const r = await d.workers.invoke(m.name, "hook:tools", {}, d.timeoutOf(name), {});
    const declared = "ok" in r ? Declared.safeParse(r.value) : undefined;
    if (!declared?.success) return undefined;
    return { listed: Object.entries(declared.data[name] ?? {}).map(([tool, t]) => ({ name: tool, ...(t.description ? { description: t.description } : {}), ...(t.input_schema ? { inputSchema: t.input_schema } : {}) })), upstream: false };
  }

  async function refreshOne(name: string, m: LoadedModule, c: Connection, live: boolean): Promise<void> {
    const got = await listOf(name, m, c, live);
    if (!got) return;
    const vendor = c.transport.kind === "mcp";
    await d.store.tx(async (tx) => {
      if (got.upstream) await tx.query("update core.connections set tools_seen = $3, checked_at = now() where workspace_id = $1 and name = $2", [d.ws, name, JSON.stringify(got.listed)]);
      const problems: string[] = [];
      for (const t of toolsOf(c)) {
        const up = got.listed.find((l) => l.name === t.tool);
        // A code connection declares its own tools, so only a vendor's list can drift under the manifest.
        const why = vendor ? drift(c, t.tool, t.access, t.signs, up) : undefined;
        if (why) {
          problems.push(why);
          // Gone from core.tools, the tool is neither offered to agents nor authorized; a clean list brings it back.
          await tx.query("delete from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [d.ws, name, t.tool]);
          continue;
        }
        await upsertTool(tx, d.ws, name, c, t);
        const lead = c.lead?.[t.tool];
        const description = [lead, up?.description].filter(Boolean).join("\n\n");
        const schema = isMap(up?.inputSchema) ? normaliseToolSchema(up.inputSchema) : undefined;
        await tx.query(
          "update core.tools set description = $4, input_schema = coalesce($5, input_schema) where workspace_id = $1 and connection = $2 and tool = $3",
          [d.ws, name, t.tool, description, schema === undefined ? null : JSON.stringify(schema)],
        );
      }
      // The problem names every disabled tool and the fix; the owner's `disabled` and a missing sign-in stay as they are.
      if (problems.length) {
        const problem = `${DRIFT}${problems.join("; ")}. Update the module to the vendor's current tools, or wait for the vendor to restore them.`;
        await tx.query("update core.connections set status = 'problem', problem = $3 where workspace_id = $1 and name = $2 and status in ('connected', 'problem')", [d.ws, name, problem.slice(0, 2000)]);
      } else {
        await tx.query("update core.connections set status = 'connected', problem = null where workspace_id = $1 and name = $2 and status = 'problem' and problem like $3", [d.ws, name, `${DRIFT}%`]);
      }
    });
  }

  // One pass at a time; `stop` waits for the one running.
  let running: Promise<void> = Promise.resolve();
  let stopped = false;
  const refresh = (o = { live: true }): Promise<void> => {
    running = running.then(() => (stopped ? undefined : pass(o.live))).catch((err: unknown) => console.error("modhost: a tool refresh failed", err));
    return running;
  };
  async function pass(live: boolean): Promise<void> {
    for (const m of d.registry.modules.values()) {
      for (const [name, c] of Object.entries(m.manifest.connections ?? {})) {
        try {
          await refreshOne(name, m, c, live);
        } catch (err) {
          // One vendor's failure never stops the others; the next pass tries again.
          console.error(`modhost: refreshing ${name}'s tools failed`, err);
        }
      }
    }
  }
  const timer = setInterval(() => void refresh(), REFRESH_MS);

  return {
    ports: {
      prepare,
      read: (ref, c) => readRaw(ref, c),
    },
    readFor: (ref, c, parent) => readRaw(ref, c, parent),
    refresh,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
