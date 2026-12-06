import { endsSigned, type Connection } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { z } from "zod";
import { AgentId, AttemptId, Authority, TaskId, type AttemptRef, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { canonical, type Executor } from "../writes/index.ts";
import type { Mcp, McpOutcome } from "./mcp.ts";
import type { LoadedModule, Registry } from "./registry.ts";
import { capped, mcpText } from "./tools.ts";
import type { Workers } from "./workers.ts";

// The one signed write executor: [R:core.one-executor].

type Outcome = Awaited<ReturnType<Executor["execute"]>>;
type Deps = {
  store: Store;
  ws: WorkspaceId;
  registry: Registry;
  workers: Workers;
  mcp: Mcp;
  timeoutOf(connection: string): number;
  // Foreign-runtime adapters' client (Task 8); absent, an adapter write fails before anything is sent.
  adapter?: Executor;
};

const Row = z.object({
  id: z.string(),
  origin: z.object({ kind: z.string() }).loose().nullable(),
  // The attempt that claimed the send (the intent's own, a successor's, or a self-task's), and its standing.
  claimant: z.object({ agent: z.string(), task: z.string(), attempt: z.string(), fence: z.number(), authority: Authority }).nullable(),
  connection: z.string(),
  tool: z.string(),
  account: z.string().nullable(),
  args: z.unknown(),
  rendered: z.unknown(),
  digest: z.string(),
  effect_key: z.string(),
  authority: Authority,
  signed: z.object({ field: z.string(), signature: z.string() }).nullable(),
  offered: z.boolean(),
  drift: z.string().nullable(),
  signs: z.string().nullable(),
});
type Row = z.infer<typeof Row>;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const failed = (error: string): Outcome => ({ outcome: "failed", error });
const ToolAnswer = z.object({ content: z.array(z.unknown()) }).loose();
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The checks every transport runs before sending: the row hashes to its digest, and a signing tool's field ends with
// the signature recorded at intent (an owner's own action carries the owner's words, unsigned).
// A tool taken out of the catalog since (drift, a module change) is not sent.
function unsound(r: Row): string | undefined {
  if (!r.offered) return `${r.connection}.${r.tool} is no longer offered`;
  if (r.drift) return r.drift;
  const digest = sha256(canonical({ connection: r.connection, tool: r.tool, account: r.account ?? undefined, args: r.args, rendered: r.rendered ?? undefined }));
  if (digest !== r.digest) return "the stored request no longer matches what was authorized";
  const field = r.origin?.kind === "owner" ? null : (r.signs ?? r.signed?.field ?? null);
  if (field === null) return undefined;
  const text = isMap(r.args) ? r.args[field] : undefined;
  if (!r.signed || r.signed.field !== field || typeof text !== "string" || !endsSigned(r.signed.signature, text)) return `${field} does not end with the signature it was signed with`;
  return undefined;
}

// A vendor rejection the connection documents as changing nothing.
const noEffect = (c: Connection, o: { status?: number; error?: string }) =>
  (c.no_effect ?? []).some((n) => (n.status === undefined || (o.status !== undefined && n.status.includes(o.status))) && (n.error === undefined || (o.error !== undefined && new RegExp(n.error).test(o.error))));

/** One rule for an MCP write: only a documented no-effect rejection is `failed`; any other error after sending is
 *  `unknown`, because a vendor may act before it reports an error. */
function classifyMcp(c: Connection, r: McpOutcome): Outcome {
  switch (r.kind) {
    case "ok": {
      if (!ToolAnswer.safeParse(r.result).success) return { outcome: "unknown", why: "the vendor's answer is not a tool result" };
      if (!isMap(r.result) || r.result.isError !== true) return { outcome: "delivered", result: r.result };
      const text = mcpText(r.result);
      return noEffect(c, { error: text }) ? failed(text) : { outcome: "unknown", why: `the vendor reported an error after receiving the write: ${text.slice(0, 500)}` };
    }
    case "rpc_error":
      return r.code === -32602 || r.code === -32601 || noEffect(c, { error: r.message }) ? failed(`the vendor refused the write (${r.code}): ${r.message}`) : { outcome: "unknown", why: `the vendor answered ${r.code}: ${r.message}` };
    case "http":
      return r.status === 401 || r.status === 403 || noEffect(c, { status: r.status, error: r.body }) ? failed(`the vendor refused the write: ${r.status}`) : { outcome: "unknown", why: `the vendor answered ${r.status}` };
    case "too_big":
      return { outcome: "unknown", why: `the vendor's answer ran past ${r.bytes} bytes before it could be read` };
    case "session_ended":
      return { outcome: "unknown", why: "the vendor answered 404 on the session: it may or may not have acted" };
    case "not_sent":
      return failed(r.why);
    case "lost":
      return { outcome: "unknown", why: r.why };
    default: {
      const never: never = r;
      return never;
    }
  }
}

export function createExecutor(d: Deps): Executor {
  const owner = (connection: string): { m: LoadedModule; c: Connection } | undefined => {
    const m = d.registry.ownerOf(connection);
    const c = m?.manifest.connections?.[connection];
    return m && c ? { m, c } : undefined;
  };

  const load = async (id: string): Promise<Row | undefined> => {
    const { rows } = await d.store.pool.query(
      `select w.id, w.origin, w.connection, w.tool, w.account, w.args, w.rendered, w.digest, w.effect_key, w.authority, w.signed,
              t.tool is not null as offered, t.drift, t.signs,
              case when a.id is null then null else json_build_object('agent', a.agent_id, 'task', a.task_id, 'attempt', a.id, 'fence', a.fence, 'authority', a.authority) end as claimant
       from core.writes w
       left join core.tools t on t.workspace_id = w.workspace_id and t.connection = w.connection and t.tool = w.tool
       left join core.attempts a on a.workspace_id = w.workspace_id and a.id = w.claimed_by
       where w.workspace_id = $1 and w.id = $2`,
      [d.ws, id],
    );
    return rows[0] ? Row.parse(rows[0]) : undefined;
  };

  const receipt = async (effectKey: string): Promise<{ result: unknown } | undefined> => {
    const { rows } = await d.store.pool.query("select result from core.module_receipts where workspace_id = $1 and effect_key = $2", [d.ws, effectKey]);
    return rows[0] ? { result: rows[0].result } : undefined;
  };

  // A module's own write tool, run in its worker as the write's attempt. Its answer is recorded with a kernel receipt
  // in one statement, so a restart proves it ran; a receipt already there is the result, and the tool never runs twice.
  async function worker(r: Row, m: LoadedModule): Promise<Outcome> {
    const done = await receipt(r.effect_key);
    if (done) return { outcome: "delivered", result: capped(done.result, r) };
    const c = r.claimant;
    const ref: AttemptRef | undefined = c ? { ws: d.ws, agent: AgentId.parse(c.agent), task: TaskId.parse(c.task), attempt: AttemptId.parse(c.attempt), fence: c.fence, authority: c.authority } : undefined;
    const out = await d.workers.invoke(m.name, `tool:${r.connection}.${r.tool}`, r.args, d.timeoutOf(r.connection), {
      ...(ref ? { ref } : {}),
      bound: { connection: r.connection, account: r.account ?? "default" },
      execute: { effectKey: r.effect_key },
    });
    if (!("ok" in out)) {
      // Refused before its handler started; anything after that (a throw, a timeout, a restart) may have acted.
      return out.error === "refused" || out.error === "no_handler" ? failed(out.why) : { outcome: "unknown", why: out.why };
    }
    const { rows } = await d.store.pool.query(
      `insert into core.module_receipts (workspace_id, effect_key, result) values ($1, $2, $3)
       on conflict (workspace_id, effect_key) do update set effect_key = excluded.effect_key returning result`,
      [d.ws, r.effect_key, JSON.stringify(out.value ?? null)],
    );
    return { outcome: "delivered", result: capped(rows[0]?.result ?? null, r) };
  }

  return {
    async execute(w) {
      const r = await load(w.writeId);
      if (!r) return failed("no such write in this workspace");
      if (r.connection !== w.connection || r.tool !== w.tool) return failed("the write names another tool than its record");
      const o = owner(r.connection);
      if (!o) return failed(`no loaded module serves ${r.connection}`);
      const bad = unsound(r);
      if (bad) return failed(bad);
      const call = { writeId: w.writeId, connection: r.connection, tool: r.tool, ...(r.account ? { account: r.account } : {}), args: r.args, ...(r.rendered !== null ? { rendered: r.rendered } : {}), effectKey: r.effect_key };
      switch (o.c.transport.kind) {
        case "mcp":
        {
          const out = classifyMcp(o.c, await d.mcp.request(r.connection, r.account ?? "default", "tools/call", { name: r.tool, arguments: r.args }, { write: true }));
          return out.outcome === "delivered" ? { outcome: "delivered", result: capped(out.result, r) } : out;
        }
        case "worker":
          return worker(r, o.m);
        case "adapter":
          return d.adapter ? d.adapter.execute(call) : failed(`${r.connection} is an adapter connection, and no adapter client is wired in this build`);
        case "http":
          return failed(`${r.connection} is an http connection, and planned http writes are not wired in this build`);
        default: {
          const never: never = o.c.transport;
          return never;
        }
      }
    },
    async status(w) {
      // Another workspace's write is not this executor's to prove.
      if (w.ws !== d.ws) return "unknown";
      // A receipt proves a module's own write whatever has become of the module since.
      const done = await receipt(w.effectKey);
      if (done) return { state: "delivered" as const, result: capped(done.result, { connection: w.connection, tool: "result" }) };
      const o = owner(w.connection);
      if (o?.c.transport.kind === "adapter" && d.adapter?.status) return d.adapter.status(w);
      // A vendor MCP server or an http vendor cannot prove what it received.
      return "unknown";
    },
  };
}
