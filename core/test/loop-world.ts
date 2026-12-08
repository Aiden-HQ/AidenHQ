import { z } from "zod";
import { AgentId, type TaskId } from "../src/kinds/index.ts";
import { createLoop, loadPrompts, PROMPTS_DIR, type CodexPrompt, type DeployPort, type PageFetch, type SetupGuidePort, type SkillIndex, type TaskSearch, type TaskWaits, type StreamBus } from "../src/loop/index.ts";
import { isolatedRunner } from "../src/modhost/index.ts";
import { createModels, createOpenRouter, OPENROUTER_PICKS, type ProviderId } from "../src/models/index.ts";
import type { Executor, ReviewHook, SendGate, ToolPorts, ToolResult } from "../src/writes/index.ts";
import { answer, fakeServer, fnCall, type Reply } from "./fake-openrouter.ts";
import { world, type World, type WorldOpts } from "./fixture.ts";

// An agent's calls go out on its routing session, or a fresh one the loop moved it to (`aidenhq:<agent>:<attempt>:<n>`).
const ofAgent = (session: string, agent: string) => session === `aidenhq:${agent}` || session.startsWith(`aidenhq:${agent}:`);
const CommentRow = z.object({ body: z.string(), kind: z.string(), author: z.looseObject({ kind: z.string() }) });

// A running core whose agents run on the real loop, against a scripted OpenRouter.
export type LoopWorld = World & {
  or: ReturnType<typeof fakeServer>;
  /** Scripts the model's answers to one agent's calls, ahead of the shared script. */
  replyAs(agent: AgentId, ...r: Reply[]): void;
  stream: StreamBus;
  /** Inserts a tool row and grants it to the agent. */
  tool(agent: AgentId, connection: string, tool: string, o?: { access?: "read" | "write" | "destructive"; fenced?: boolean; schema?: Record<string, unknown> }): Promise<void>;
  comments(task: TaskId): Promise<{ body: string; kind: string; author: { kind: string } }[]>;
  /** The request bodies the fake received, as sent; with an agent, only that agent's. */
  bodies(agent?: AgentId): Record<string, unknown>[];
};

export async function loopWorld(
  o: {
    reads?: (c: { connection: string; tool: string; args: unknown }) => ToolResult;
    /** A write's preparation, where a test makes a connection refuse before any write exists. */
    prepare?: ToolPorts["prepare"];
    executor?: Executor;
    review?: ReviewHook;
    gate?: SendGate;
    attempts?: number;
    leaseSeconds?: number;
    heartbeatMs?: number;
    isolated?: ReturnType<typeof isolatedRunner>;
    ackAfterMs?: number;
    pauseMs?: number;
    /** Collects every line the loop logs. */
    logs?: string[];
    skills?: SkillIndex;
    setupGuide?: SetupGuidePort;
    // What the loaded modules say about a task's waits (the runtime asks each module's `hook:waits`).
    waits?: TaskWaits;
    deploy?: DeployPort;
    fetchPage?: PageFetch;
    searchTasks?: TaskSearch;
    // ADR 0024: agents run as Codex turns in boxes; `sandbox` wires the launcher (a stub in flow tests).
    runtime?: "loop" | "codex";
    codexPrompt?: CodexPrompt;
    // The install's provider as the loop reads it (OpenRouter's models either way): a test switches it mid-run.
    provider?: () => ProviderId;
    sandbox?: WorldOpts["sandbox"];
    sources?: WorldOpts["sources"];
    attests?: (connection: string) => boolean;
  } = {},
): Promise<LoopWorld> {
  const scripts = new Map<string, Reply[]>();
  const or = fakeServer({
    route: (h) => scripts.get((h.get("x-session-id") ?? "").replace(/^aidenhq:/, ""))?.shift(),
    models: { data: Object.values(OPENROUTER_PICKS).map((p) => ({ id: p.model, pricing: { prompt: "1e-7", completion: "2e-7" }, context_length: 200_000, top_provider: { max_completion_tokens: 8_000 } })) },
  });
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: or.url })], active: () => undefined, log: () => undefined });
  await models.refresh();
  const held: { w?: World } = {};
  const now = () => new Date(Date.now() + (held.w?.clock.offsetMs ?? 0));
  const isolated = o.isolated ?? isolatedRunner();
  const loop = createLoop({
    models: o.provider ? { ...models, provider: o.provider } : models,
    prompts: loadPrompts(PROMPTS_DIR),
    skills: () => o.skills ?? new Map(),
    guides: () => new Map(),
    facts: () => ({ ownerName: "Owner", timezone: "Asia/Dubai", timeFormat: "12h", agentsOrgs: [] }),
    modules: () => [],
    attests: o.attests ?? ((c) => c === "attesting"),
    now,
    log: (m, f) => void o.logs?.push(`${m} ${JSON.stringify(f ?? {})}`),
    heartbeatMs: o.heartbeatMs ?? 5_000,
    ...(isolated ? { isolated } : {}),
    ...(o.ackAfterMs ? { ackAfterMs: o.ackAfterMs } : {}),
    ...(o.pauseMs ? { pauseMs: o.pauseMs } : {}),
    ...(o.fetchPage ? { fetchPage: o.fetchPage } : {}),
    ...(o.searchTasks ? { searchTasks: o.searchTasks } : {}),
    ...(o.runtime ? { runtime: o.runtime } : {}),
    ...(o.codexPrompt ? { codexPrompt: o.codexPrompt } : {}),
  });
  const tools: ToolPorts = {
    prepare: o.prepare ?? (async (_ref, c) => ({ args: c.args })),
    read: async (_ref, c) => (o.reads ? o.reads(c) : { kind: "ok", result: `read ${c.connection}.${c.tool}` }),
  };
  const w = await world({
    loop: (x) => loop.build({ ...x, ...(o.deploy ? { deploy: o.deploy } : {}), ...(o.setupGuide || o.waits ? { host: { modules: () => [], skills: () => o.skills ?? new Map(), guides: () => new Map(), ...(o.setupGuide ? { setupGuide: o.setupGuide } : {}), ...(o.waits ? { waits: o.waits } : {}) } } : {}) }),
    tools,
    ...(o.executor ? { executor: o.executor } : {}),
    ...(o.review ? { review: o.review } : {}),
    ...(o.gate ? { gate: o.gate } : {}),
    ...(o.attempts ? { attempts: o.attempts } : {}),
    ...(o.leaseSeconds ? { leaseSeconds: o.leaseSeconds } : {}),
    ...(o.sandbox ? { sandbox: o.sandbox } : {}),
    ...(o.sources ? { sources: o.sources } : {}),
    ...(o.attests ? { attests: o.attests } : {}),
  });
  held.w = w;
  const close = w.close;
  return Object.assign(w, {
    or,
    replyAs: (agent: AgentId, ...r: Reply[]) => void scripts.set(agent, [...(scripts.get(agent) ?? []), ...r]),
    stream: loop.stream,
    async tool(agent: AgentId, connection: string, tool: string, t: { access?: "read" | "write" | "destructive"; fenced?: boolean; schema?: Record<string, unknown> } = {}) {
      await w.q(
        `insert into core.tools (workspace_id, connection, tool, access, description, input_schema, fenced) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict do nothing`,
        [w.ws, connection, tool, t.access ?? "read", `${connection} ${tool}`, t.schema ?? { type: "object", properties: { q: { type: "string" } } }, t.fenced ?? true],
      );
      await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4) on conflict do nothing", [w.ws, agent, connection, tool]);
    },
    comments: async (task: TaskId) => z.array(CommentRow).parse(await w.q("select body, kind, author from core.comments where task_id = $1 order by at, id", [task])),
    bodies: (agent?: AgentId) => or.requests.filter((r) => r.path === "/responses" && (!agent || ofAgent(r.headers.get("x-session-id") ?? "", agent))).map((r) => r.body),
    async close() {
      models.close();
      await close();
      await or.stop();
    },
  });
}

export { answer, fnCall };
/** A turn that calls tools: the given output items, streamed as done. */
export const calls = (...items: Record<string, unknown>[]) => answer("", { items });
export const inputOf = (body: Record<string, unknown> | undefined): Record<string, unknown>[] => (Array.isArray(body?.["input"]) ? body["input"] : []);
