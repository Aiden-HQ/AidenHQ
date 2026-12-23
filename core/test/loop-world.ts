import { boardPart } from "../src/board/index.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AgentId, SandboxId, TaskId, WorkspaceId } from "../src/kinds/index.ts";
import { createLoop, loadPrompts, PROMPTS_DIR, type DeployPort, type HostPorts, type StreamBus } from "../src/loop/index.ts";
import type { SkillIndex } from "../src/modhost/index.ts";
import { isolatedRunner } from "../src/modhost/index.ts";
import { createModels, createOpenRouter, type ProviderId } from "../src/models/index.ts";
import { codeHostFor, localCodeHost, type FilingGate } from "../src/sandbox/index.ts";
import { itemOwner, resumeWait } from "../src/work/index.ts";
import { closeEnvelope } from "../src/policy/index.ts";
import type { Executor, ReviewHook, SendGate, ToolPorts, ToolResult } from "../src/writes/index.ts";
import { OPENROUTER_PICKS, answer, fakeServer, fnCall, type Reply } from "./fake-openrouter.ts";
import { world, type World, type WorldOpts } from "./fixture.ts";
import { codePart } from "../src/code/index.ts";

// An agent's calls go out on its routing session (`aidenhq:<agent>`, or a side call's `aidenhq:<agent>:<…>`).
const ofAgent = (session: string, agent: string) => session === `aidenhq:${agent}` || session.startsWith(`aidenhq:${agent}:`);
const CommentRow = z.object({ body: z.string(), kind: z.string(), author: z.looseObject({ kind: z.string() }) });

const BoxSpecRow = z.looseObject({ prompt: z.string(), fullPrompt: z.string().optional(), handbook: z.string(), model: z.string(), effort: z.string(), harness: z.string(), fresh: z.boolean(), web: z.boolean() });
type BoxSpec = z.infer<typeof BoxSpecRow> & { id: string; agent: AgentId; task: TaskId };
/** One call a scripted box made, as its MCP answered it. */
type BoxCall = { agent: AgentId; box: string; name: string; args: Record<string, unknown>; text: string; isError: boolean; images?: string[] };

// A running core whose agents run in their computers (ADR 0024) on a stub launcher. Each agent box is a scripted run: it makes
// the scripted calls through the kernel's MCP (the agent's real tools, grants and gates) in order, then ends with the scripted
// final words. Nothing models the harness: a script says what the run did.
export type LoopWorld = World & {
  or: ReturnType<typeof fakeServer>;
  /**
   * Scripts one agent's runs and side calls, in order: each box takes the scripted turns up to and including the next one that
   * answers in words (its final), and makes every call they name. A side call (a judge, the advisor) takes the next turn too.
   */
  replyAs(agent: AgentId, ...r: Reply[]): void;
  /** The tool names each scripted box was served when its harness listed its MCP tools, oldest first. */
  served(agent?: AgentId): string[][];
  /** Every call the scripted boxes made, in order; with an agent, only its. */
  calls(agent?: AgentId): BoxCall[];
  /** Waits for the scripted box the driver is running to end its calls (before a shared world's tables go back). */
  drain(): Promise<void>;
  /** Forgets the scripts, the calls made, the requests the fake received and the clock's move: a shared world's next test starts with none. */
  forget(): void;
  /** What each agent box was launched with (its turn prompt, handbook, model), oldest first; with an agent, only its. */
  specs(agent?: AgentId): Promise<BoxSpec[]>;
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
    isolated?: ReturnType<typeof isolatedRunner>;
    ackAfterMs?: number;
    pauseMs?: number;
    beatMs?: number;
    /** Collects every line the loop logs. */
    logs?: string[];
    skills?: SkillIndex;
    /** The modules the install runs, and their connections' guides, as the context reads them. */
    loaded?: string[];
    guides?: ReadonlyMap<string, string>;
    setupGuide?: HostPorts["setupGuide"];
    // The push policy asked when a task is filed.
    filing?: FilingGate;
    deploy?: DeployPort;
    fetchPage?: Parameters<typeof createLoop>[0]["fetchPage"];
    searchTasks?: Parameters<typeof createLoop>[0]["searchTasks"];
    // A kernel wired with no launcher (no agent computers).
    noComputers?: true;
    // Tool ports kept beside a module host (a manifest-only module's receipt, prepared by the test).
    tools?: ToolPorts;
    // Boxes the test ends itself (codex-body.test's `ends`), rather than as scripted runs.
    manualBoxes?: true;
    // The Board on its listener (`boardCaller`).
    board?: true;
    // The install's provider as the loop reads it (OpenRouter's models either way): a test switches it mid-run.
    provider?: () => ProviderId;
    // Overrides of the world's sandbox: its stub launcher (every box stays launching), code host and data dir.
    sandbox?: Partial<NonNullable<WorldOpts["sandbox"]>>;
    // Files the stub launcher serves, keyed `<sandbox>/<name>`; `launcherReads` hears each ranged GET's query.
    launcherFiles?: Map<string, Uint8Array>;
    launcherReads?: string[];
    // Values the install's vault holds, masked out of a run log as the live core does.
    secrets?: () => Iterable<string>;
    sources?: WorldOpts["sources"];
    admission?: WorldOpts["admission"];
    // A module host whose modules serve their own connections (the `reads` stub then serves none).
    modules?: WorldOpts["modules"];
    attests?: (connection: string) => boolean;
    // The kernel's own calls run too, on the fake OpenRouter, which lists these hosts as keeping nothing.
    zdr?: () => unknown[];
  } = {},
): Promise<LoopWorld> {
  const scripts = new Map<string, Reply[]>();
  const or = fakeServer({
    route: (h) => scripts.get((h.get("x-session-id") ?? "").replace(/^aidenhq:/, ""))?.shift(),
    ...(o.zdr ? { zdr: o.zdr } : {}),
    // A moving alias names the model it stands for, which is listed too, as OpenRouter's list does.
    models: { data: Object.values(OPENROUTER_PICKS).flatMap((p) => { const now = `${p.model.slice(1)}-now`; return (p.model.startsWith("~") ? [{ id: p.model, alias_target: { slug: now } }, { id: now }] : [{ id: p.model }]).map((m) => ({ ...m, pricing: { prompt: "1e-7", completion: "2e-7" }, context_length: 200_000, top_provider: { max_completion_tokens: 8_000 } })); }) },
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
    guides: () => o.guides ?? new Map(),
    facts: () => ({ ownerName: "Owner", timezone: "Asia/Dubai", timeFormat: "12h", agentsOrgs: [] }),
    modules: () => o.loaded ?? [],
    now,
    log: (m, f) => void o.logs?.push(`${m} ${JSON.stringify(f ?? {})}`),
    ...(isolated ? { isolated } : {}),
    ...(o.ackAfterMs ? { ackAfterMs: o.ackAfterMs } : {}),
    ...(o.pauseMs ? { pauseMs: o.pauseMs } : {}),
    ...(o.beatMs ? { beatMs: o.beatMs } : {}),
    ...(o.fetchPage ? { fetchPage: o.fetchPage } : {}),
    ...(o.searchTasks ? { searchTasks: o.searchTasks } : {}),
  });
  const tools: ToolPorts = {
    prepare: o.prepare ?? (async (_ref, c) => ({ args: c.args })),
    read: async (_ref, c) => (o.reads ? o.reads(c) : { kind: "ok", result: `read ${c.connection}.${c.tool}` }),
  };
  const dir = mkdtempSync(join(tmpdir(), "loopworld-"));
  const launcher = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/runs") return Response.json([]);
      if (u.pathname.endsWith("/result")) return Response.json({ result: null, checkpoint: null });
      const file = /^\/runs\/([^/]+)\/files\/(.+)$/.exec(u.pathname);
      if (file && o.launcherFiles) {
        o.launcherReads?.push(u.search);
        const body = o.launcherFiles.get(`${decodeURIComponent(file[1] ?? "")}/${decodeURIComponent(file[2] ?? "")}`);
        if (!body) return new Response("{}", { status: 404 });
        const from = Math.max(0, Number(u.searchParams.get("from") ?? 0)), max = Number(u.searchParams.get("max") ?? body.length);
        const start = Math.min(from, body.length), end = Math.min(body.length, start + max);
        return new Response(new Uint8Array(body.subarray(start, end)), { headers: { "x-file-size": String(body.length), "content-type": "application/octet-stream" } });
      }
      return req.method === "DELETE" || u.pathname.endsWith("/context") ? Response.json({ ok: true }) : new Response("{}", { status: 503 });
    },
  });
  const sandbox: NonNullable<WorldOpts["sandbox"]> = {
    launcher: { url: `http://127.0.0.1:${launcher.port}`, key: () => "launcher-key", boxUrl: "http://10.231.10.1:8200" },
    codeHost: codeHostFor({ local: localCodeHost(join(dir, "local")) }),
    dataDir: dir,
    scope: { listed: () => false, agentsOrgs: () => [] },
    price: () => "unlisted",
    openrouterKey: () => undefined,
    image: () => "aidenhq-computer:test",
    backstopMs: 60_000,
    ...o.sandbox,
    ...(o.secrets ? { secrets: o.secrets } : {}),
  };
  const w = await world({
    loop: (x) => loop.build({ ...x, ...(o.deploy ? { deploy: o.deploy } : {}), ...(o.setupGuide || o.filing ? { host: { modules: () => [], skills: () => o.skills ?? new Map(), guides: () => new Map(), ...(o.setupGuide ? { setupGuide: o.setupGuide } : {}), ...(o.filing ? { filing: o.filing } : {}) } } : {}) }),
    ...(o.modules ? { modules: o.modules, ...(o.tools ? { tools: o.tools } : {}) } : { tools }),
    ...(o.executor ? { executor: o.executor } : {}),
    ...(o.review ? { review: o.review } : {}),
    ...(o.gate ? { gate: o.gate } : {}),
    ...(o.attempts ? { attempts: o.attempts } : {}),
    ...(o.leaseSeconds ? { leaseSeconds: o.leaseSeconds } : {}),
    ...(o.noComputers ? {} : { sandbox }),
    parts: { ...(o.noComputers ? {} : { code: codePart }), ...(o.board ? { board: boardPart } : {}) },
    ...(o.board ? { board: { listen: { port: 0, hostname: "127.0.0.1" } } } : {}),
    ...(o.zdr ? { models } : {}),
    ...(o.sources ? { sources: o.sources } : {}),
    ...(o.admission ? { admission: o.admission } : {}),
    ...(o.attests ? { attests: o.attests } : {}),
  });
  held.w = w;
  const close = w.close;
  // The scripted boxes: each agent box its attempt waits on runs its agent's next script, once.
  const made: BoxCall[] = [];
  const listedBy: { agent: string; names: string[] }[] = [];
  const done = new Set<string>();
  const running = new Set<Promise<unknown>>();
  let stopped = false;
  const turnOf = (r: Reply): { calls: { name: string; args: Record<string, unknown> }[]; text?: string } => {
    const items = (r.events ?? []).flatMap((e) => (e["type"] === "response.output_item.done" ? [z.record(z.string(), z.unknown()).parse(e["item"])] : []));
    const calls = items.filter((i) => i["type"] === "function_call").map((i) => ({ name: String(i["name"]), args: z.record(z.string(), z.unknown()).catch({}).parse(JSON.parse(String(i["arguments"] || "{}"))) }));
    const text = items.filter((i) => i["type"] === "message").flatMap((i) => z.array(z.looseObject({ text: z.string().optional() })).catch([]).parse(i["content"]).map((c) => c.text ?? "")).join("");
    return calls.length ? { calls } : { calls, text };
  };
  const runBox = async (b: { id: string; agent: string; item: string; wait: string; untrusted: boolean; gen: number }) => {
    const owner = await w.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(w.ws), b.item));
    const ac = w.core.agentCalls;
    if (!owner.ref || !ac) return;
    const caller = { ws: WorkspaceId.parse(w.ws), sandbox: SandboxId.parse(b.id), gen: b.gen, kind: "session" as const, ref: owner.ref, item: b.item, untrusted: b.untrusted, envelope: null };
    // A box's harness lists the MCP tools when it starts or resumes its thread: a real box makes that request, so the
    // scripted one does too, and the kernel records the catalog the thread registered.
    const served = await ac.tools(caller);
    if (served) {
      listedBy.push({ agent: b.agent, names: served.map((t) => t.name) });
      await ac.listed(caller, served.map((t) => t.name));
    }
    let final = "ok";
    for (;;) {
      // A box whose run no longer waits on it (superseded, ended) takes no further script: the kernel stops it.
      if (!(await w.q("select 1 from core.attempts where waiting->>'name' = $1", [b.wait])).length) break;
      const r = scripts.get(b.agent)?.shift();
      if (!r) break;
      const t = turnOf(r);
      for (const c of t.calls) {
        const out = await ac.call(caller, c.name, c.args);
        // As the box's MCP does once the answer clears its release check.
        if (!out.isError) await ac.released(caller, c.name, c.args);
        made.push({ agent: AgentId.parse(b.agent), box: b.id, name: c.name, args: c.args, text: out.text, isError: out.isError, ...(out.images ? { images: out.images } : {}) });
      }
      if (t.text !== undefined) {
        final = t.text;
        break;
      }
    }
    await w.tx(async (t) => {
      // A fresh launch starts a new harness session; a resume carries the thread's last one.
      const box = (await t.tx.query("select task_id, spec->>'fresh' = 'true' as fresh from core.sandboxes where id = $1", [b.id])).rows[0];
      const prior = box?.fresh ? undefined : (await t.tx.query("select result->>'harnessSession' as s from core.sandboxes where workspace_id = $1 and task_id = $2 and kind = 'session' and id <> $3 and result->>'harnessSession' is not null order by created_at desc limit 1", [w.ws, box?.task_id, b.id])).rows[0]?.s;
      const harnessSession = typeof prior === "string" ? prior : `thread-${b.id}`;
      const ended = await t.tx.query("update core.sandboxes set state = 'exited', result = $2, ended_at = now() where id = $1 returning envelope::text as envelope", [b.id, JSON.stringify({ exit: "done", final, harnessSession })]);
      // Its spend settles as the reconciler settles a box that ended (a scripted box spends nothing of its own).
      const envelope = ended.rows[0]?.envelope;
      if (envelope) await closeEnvelope(t.tx, { ws: WorkspaceId.parse(w.ws), id: String(envelope) });
      await resumeWait(t, b.wait, { exited: true });
    });
  };
  const driver = o.manualBoxes
    ? Promise.resolve()
    : (async () => {
        while (!stopped) {
          const rows = await w.q(
            `select s.id, s.agent_id, s.work_item, s.wait, s.untrusted, s.gen from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait
             where s.spec->>'mode' = 'agent' and s.state in ('launching', 'running') order by s.created_at`,
          ).catch(() => []);
          for (const r of rows) {
            const id = String(r["id"]);
            if (done.has(id)) continue;
            done.add(id);
            const box = runBox({ id, agent: String(r["agent_id"]), item: String(r["work_item"]), wait: String(r["wait"]), untrusted: r["untrusted"] === true, gen: Number(r["gen"]) }).catch((e: unknown) => {
              // A box that broke never ends its run: without this the test only times out, with no reason given.
              console.error(`driver: box ${id} broke`, e);
              o.logs?.push(`driver: ${String(e)}`);
            });
            running.add(box);
            await box.finally(() => running.delete(box));
          }
          await new Promise((ok) => setTimeout(ok, 25));
        }
      })();
  return Object.assign(w, {
    or,
    replyAs: (agent: AgentId, ...r: Reply[]) => void scripts.set(agent, [...(scripts.get(agent) ?? []), ...r]),
    served: (agent?: AgentId) => listedBy.filter((l) => !agent || l.agent === agent).map((l) => l.names),
    calls: (agent?: AgentId) => made.filter((c) => !agent || c.agent === agent),
    drain: async () => void (await Promise.all([...running])),
    forget() {
      scripts.clear();
      made.length = 0;
      listedBy.length = 0;
      or.requests.length = 0;
      w.clock.offsetMs = 0;
    },
    specs: async (agent?: AgentId) =>
      (await w.q("select id, agent_id, task_id, spec || coalesce(texts, '{}'::jsonb) as spec from core.sandboxes where spec->>'mode' = 'agent' and ($1::uuid is null or agent_id = $1) order by created_at", [agent ?? null])).map((r) => ({
        ...BoxSpecRow.parse(r["spec"]),
        id: String(r["id"]),
        agent: AgentId.parse(r["agent_id"]),
        task: TaskId.parse(r["task_id"]),
      })),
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
      stopped = true;
      await driver;
      models.close();
      await close();
      await or.stop();
      await launcher.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  });
}

export { answer, fnCall };
/** A turn that calls tools: the given output items, streamed as done. */
export const calls = (...items: Record<string, unknown>[]) => answer("", { items });
export const inputOf = (body: Record<string, unknown> | undefined): Record<string, unknown>[] => (Array.isArray(body?.["input"]) ? body["input"] : []);
