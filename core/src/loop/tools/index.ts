import { z } from "zod";
import { inputSchema, isBound, type PolicyCall } from "../../kinds/index.ts";
import { releaseResult, requestStep } from "../../policy/index.ts";
import { toolView } from "../context.ts";
import { error, refOf, type Args, type CoreCall, type CoreResult, type CoreToolView, type Handler, type Handlers, type ToolEnv } from "../core-kit.ts";
import { CORE_DECLS, isCoreTool, type CoreDecl, type CoreToolName } from "../../tool-rows/index.ts";
import { TASK_HANDLERS } from "./tasks.ts";
import { TASK_READS } from "./task-reads.ts";
import { TASK_FILES } from "./task-files.ts";
import { TASK_OPS } from "./task-ops.ts";
import { NOTIFY_HANDLERS } from "./notify.ts";
import { MEMORY_HANDLERS } from "./memory.ts";
import { SIDE_HANDLERS } from "./side.ts";
import { FLEET_HANDLERS } from "./fleet.ts";
import { REQUEST_HANDLERS } from "./request.ts";
import { resolveHolder } from "../assignee.ts";
import { ANSWER_HANDLERS } from "./answer.ts";
import { WRITE_HANDLERS } from "./writes.ts";

// The core tools (connection `core`), one handler each for every declaration in tool-rows. Each is a local action keyed by
// its step name, so a replay acts once; reads are steps too, so a replay sees the same answer.

const HANDLERS: Handlers = { ...TASK_HANDLERS, ...TASK_READS, ...TASK_FILES, ...TASK_OPS, ...NOTIFY_HANDLERS, ...MEMORY_HANDLERS, ...SIDE_HANDLERS, ...FLEET_HANDLERS, ...REQUEST_HANDLERS, ...ANSWER_HANDLERS, ...WRITE_HANDLERS };

/** The core tool `tool` names, if it is one. */
export const coreToolOf = (tool: string): CoreDecl | undefined => (isCoreTool(tool) ? CORE_DECLS[tool] : undefined);

/** Every local core tool's view; the context offers the granted ones only where granted (and the settler's to the settler). */
export function coreTools(): CoreToolView[] {
  const decls: Record<string, CoreDecl> = CORE_DECLS;
  return Object.entries(decls).map(([n, t]) => ({
    view: toolView("core", n, { description: t.text, parameters: inputSchema(t.schema), access: t.access, fenced: t.fenced }),
    granted: t.granted === true,
    settler: t.settler === true,
    outcome: t.outcome === true,
    noChat: t.noChat === true,
  }));
}

export async function runCore(e: ToolEnv, name: string, tool: string, raw: unknown): Promise<CoreResult> {
  if (!isCoreTool(tool)) return error("unknown_tool", `no core tool ${tool}`);
  const t: CoreDecl = CORE_DECLS[tool];
  const { a, store } = e;
  const ws = a.ws;
  if (t.granted) {
    const may = await store.tx((tx) =>
      tx.query(
        "select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core' and tool = $3 union all select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled and $4",
        [ws, a.agent, tool, t.settler === true],
      ),
    );
    if (!may.rowCount) return error("not_granted", `${tool} is not one of your tools`);
  }
  const step = await coreRequest(e, name, tool, raw);
  if (step.kind === "refused") return error(step.code, step.why);
  const out = await invoke(tool, { e, a, store, ws, name, tool, granted: t.granted === true, settler: t.settler === true, read: (fn) => a.step(name, () => store.tx(fn)) }, raw);
  if (!isBound(step.policy)) return out;
  const policy = step.policy;
  // A kernel capability's failure keeps the uniform capability response; another kernel tool's own refusal keeps its code
  // and why; one relaying an upstream's has none and stays generic.
  const capability = t.outside ? { name: `core.${tool}`, version: t.outside.version } : null;
  const outcome = out.error
    ? { ok: false as const, ...(!capability && out.code !== undefined && out.why !== undefined ? { kernel: { code: out.code, why: out.why } } : {}) }
    : { ok: true as const, result: out.text };
  const r = await store.tx((tx) => releaseResult(tx, ws, { policy, attempt: a.attempt, capability: out.error ? capability : null, effect: `${a.item}:${name}` }, outcome));
  return r.ok ? { ...out, text: z.string().parse(r.result) } : error(r.code, r.why);
}

/** The request step for one core tool call (`ask` too, which a Codex turn files outside `runCore`). */
export async function coreRequest(e: ToolEnv, name: string, tool: CoreToolName, raw: unknown) {
  const t: CoreDecl = CORE_DECLS[tool];
  // A task call's scope is resolved only for a run under a policy, and before the check's transaction: the holder's resolver
  // takes a connection of its own.
  const bound = (await e.store.pool.query("select 1 from core.attempts where workspace_id = $1 and id = $2 and policy_id is not null", [e.a.ws, e.a.attempt])).rowCount;
  const scope = bound ? await scopeOf(e, tool, raw) : undefined;
  return e.store.tx(async (tx) => requestStep(tx, refOf(e.a), { connection: "core", tool, args: raw, access: t.access, ...(scope ? { scope: async () => scope } : {}), effect: `${e.a.item}:${name}` }));
}
// What a task call touches, as the host resolves it: closing the run's own task, a child for an agent under it (never the
// owner's board, a marker or a standing task), or blocking on the run's own children.
async function scopeOf(e: ToolEnv, tool: CoreToolName, raw: unknown): Promise<PolicyCall["scope"]> {
  const none = { ownTask: false, agentChild: false };
  const own = async (n: number) => Boolean((await e.store.pool.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and number = $3", [e.a.ws, e.a.task, n])).rowCount);
  if (tool === "task_close") {
    const p = CORE_DECLS.task_close.schema.parse(raw);
    return { ownTask: p.task === undefined || (await own(p.task)), agentChild: false };
  }
  if (tool === "task_create") {
    const c = CORE_DECLS.task_create.schema.parse(raw);
    if (c.assignee === undefined || c.owner || c.owner_decision || c.marker || c.markers?.length || c.related_markers?.length || c.standing === true) return none;
    if (c.parent !== undefined && !(await own(c.parent))) return none;
    // The same resolution the filing makes: what it files on the owner's board is never an agent child.
    const held = await resolveHolder(e.store, e.a.ws, c.assignee, e.a.agent);
    return { ownTask: false, agentChild: "found" in held && "agent" in held.found };
  }
  if (tool === "task_block") {
    const p = CORE_DECLS.task_block.schema.parse(raw);
    const kids = await e.store.pool.query("select count(*)::int as n from core.tasks where workspace_id = $1 and parent_id = $2 and number = any($3::bigint[])", [e.a.ws, e.a.task, p.blocked_by]);
    return { ownTask: false, agentChild: z.number().parse(kids.rows[0]?.n) === new Set(p.blocked_by).size };
  }
  return none;
}
// Indexed through a mapped type, so a tool's schema and its handler stay paired for a generic key.
const PARSERS: { [K in CoreToolName]: { schema: { parse(raw: unknown): Args<K> } } } = CORE_DECLS;
function invoke<K extends CoreToolName>(k: K, c: CoreCall, raw: unknown): Promise<CoreResult> {
  const h: Handler<K> = HANDLERS[k];
  return h(c, PARSERS[k].schema.parse(raw));
}
