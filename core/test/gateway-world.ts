import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LAUNCHER_HEADER, type CodeSessionSpec, type SessionSpec } from "../launcher/protocol.ts";
import { startHttp, type Http } from "../src/http/index.ts";
import { createIdentity } from "../src/identity/index.ts";
import { resultText } from "../src/tool-text/index.ts";
import { SandboxId, WorkspaceId, type AttemptRef } from "../src/kinds/index.ts";
import { createChatGPT, createMemory, createOpenRouter, type CatalogModel } from "../src/models/index.ts";
import { reserveEnvelope } from "../src/policy/index.ts";
import { boxAppSessions, codePart } from "../src/code/index.ts";
import { gitTokenGate, codeHostFor, gitCache, localCodeHost, readTools, sandboxRoutes, type AgentCalls, type AppGapKind, type CodeHost } from "../src/sandbox/index.ts";
import { autonomyIn, catalogOf, type Catalog } from "../src/settings/index.ts";
import type { ToolCall } from "../src/writes/index.ts";
import { fakeServer, type Reply } from "./fake-openrouter.ts";
import { withDb } from "./harness.ts";
import { bareRepo } from "./box-world.ts";
import { seedAttempt } from "./attempt-world.ts";

// The sandbox listener as a box reaches it (gateway-model and gateway-box): one database per world, the fake OpenRouter upstream.

const vault = (n: string) => `${n}-test-secret-0123456789abcdef0123456789`;
export const LAUNCHER_KEY = "launcher-key-0123456789";
export const MODEL = "~deepseek/deepseek-flash-latest";
export const PRICE: CatalogModel = { id: MODEL, in: 1, cachedIn: 0.1, out: 2, output: 8192 };
export const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 50 };

/** What a world and a test leave to close; each file runs `afterEach(closeAll)`. */
export const cleanup: (() => Promise<void> | void)[] = [];
export async function closeAll() {
  for (const f of cleanup.splice(0).reverse()) await f();
}

// A bare repo at `bare` with `n` commits on main; returns each commit's sha, oldest first.
export const makeRepo = (bare: string, n: number) => bareRepo(bare, Array.from({ length: n }, (_, i) => ({ [`f${i}.txt`]: `${i}\n` })));

export const sse = (...events: Record<string, unknown>[]): Reply => ({ events });

export type WorldOpts = { agentCalls?: AgentCalls; spec?: Partial<CodeSessionSpec>; agent?: { repos?: string[]; web?: boolean }; codeHost?: CodeHost; listed?: (repo: string) => boolean; clone?: (repo: string) => boolean; catalog?: (ws: WorkspaceId) => Catalog; reads?: (ref: AttemptRef, c: ToolCall) => unknown | Promise<unknown>; upstream?: string; trueUp?: (generation: string) => Promise<number | undefined>; instanceRepo?: string; price?: (m: string) => CatalogModel | "cold" | "unlisted"; gw?: { firstTokenMs?: number; idleMs?: number; holdMs?: number }; provider?: "chatgpt" | "claude"; chatgpt?: (body: Record<string, unknown>) => Response; claude?: (body: Record<string, unknown>) => Response; stream?: (ref: AttemptRef, delta: string) => void; appNeed?: (repo: string, gap: AppGapKind | null) => Promise<void>; scopeNeed?: boolean };

// A session sandbox on work item w1, held live by run-1, with a $5 envelope; its repos served by `codeHost`.
export async function world(o: WorldOpts = {}) {
  const db = await withDb();
  cleanup.push(() => db.drop());
  const ws = WorkspaceId.parse(crypto.randomUUID());
  const dir = mkdtempSync(join(tmpdir(), "p6b-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const sbx = SandboxId.parse("sbx_0123456789abcdef01234567");
  const { ref, ...ids } = await db.owner.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    const { agent, task, ref } = await seedAttempt(tx, ws);
    await tx.query("insert into core.pending (workspace_id, agent_id, task_id, revision, item, live_run) values ($1, $2, $3, 1, 'w1', 'run-1')", [ws, agent, task]);
    // An agent run's hosted search needs its agent's web.search grant, checked on each call.
    if (o.agent && o.agent.web !== false) {
      await tx.query("insert into core.tools (workspace_id, connection, tool, access, description, input_schema) values ($1, 'web', 'search', 'read', 'search', '{}')", [ws]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'web', 'search')", [ws, agent]);
    }
    return { agent, task, ref };
  });
  const env = await db.store.tx((tx) => reserveEnvelope(tx, { workItem: "w1", attempt: ref }, "code:a", 5, limits));
  if (!("id" in env)) throw new Error(env.why);
  const code: CodeSessionSpec = {
    sandbox: sbx,
    repo: "acme/app",
    branch: "aidenhq/t1",
    base: "0".repeat(40),
    also: [],
    prompt: "p",
    preamble: "",
    agent: "A",
    harness: "codex",
    model: MODEL,
    effort: "high",
    models: [MODEL],
    skills: [],
    computer: {},
    computerFrom: "0".repeat(40),
    declared: [],
    deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
    kernelUrl: "http://10.0.0.1:8200",
    ...o.spec,
  };
  const spec: SessionSpec = o.agent
    ? { sandbox: sbx, mode: "agent", prompt: "p", handbook: "", fresh: false, web: o.agent.web ?? true, repos: o.agent.repos ?? [], notes: [], agent: "A", model: MODEL, effort: "high", models: [MODEL], skills: [], deadlineAt: code.deadlineAt, kernelUrl: code.kernelUrl, ...(o.provider === "claude" ? { harness: "claude" as const, model: "sonnet", plan: { budgetUsd: 5 } } : { harness: "codex" as const }) }
    : code;
  await db.owner.tx((tx) =>
    tx.query("insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, state, spec, envelope, provider, volume) values ($1, $2, 'session', 'w1', 'run-1', $3, $4, 'running', $5, $6, $7, $8)", [
      ws,
      sbx,
      ids.agent,
      ids.task,
      JSON.stringify(spec),
      env.id,
      o.provider ?? "openrouter",
      o.agent ? "ws-0123456789ab" : null,
    ]),
  );
  const or = fakeServer();
  cleanup.push(() => or.stop());
  const memory = createMemory();
  const router = createOpenRouter({ secret: { secret: () => "k" } });
  const plan = createChatGPT({ store: { secret: () => undefined, saveSecret: () => undefined }, log: () => undefined, now: Date.now });
  const id = createIdentity(db.store, vault);
  const local = localCodeHost(join(dir, "local"));
  const codeHost = o.codeHost ?? codeHostFor({ local });
  let woken = 0;
  const reads: { ref: AttemptRef; c: ToolCall }[] = [];
  const asked: { ref: AttemptRef; module: string; op: string; body: unknown; session: unknown }[] = [];
  const keys = new Map<string, string>();
  // The gate (the only one that reaches an app's network) as the relay sees it: set by a test, else unreachable.
  const gate = { url: "http://127.0.0.1:9" };
  const clock = { skew: 0 };
  const sessions = boxAppSessions({ now: () => Date.now() + clock.skew, gateSecret: () => "gate-secret", store: db.store, vault: { get: (k) => keys.get(k), put: async (k, v) => void keys.set(k, v) }, limits: async () => limits, origin: (app) => `http://${app}.app-session.localhost:8200`, get gateUrl() { return gate.url; } });
  const http: Http = startHttp({ port: 0 });
  cleanup.push(() => http.stop());
  for (const r of sandboxRoutes(db.store, {
    launcherKey: () => LAUNCHER_KEY,
    read: id.readSandboxToken,
    codeHost,
    git: gitCache(dir, codeHost),
    listed: o.listed ?? (() => true),
    ...(o.clone ? { clone: o.clone } : {}),
    ...(o.instanceRepo ? { instanceRepo: () => o.instanceRepo } : {}),
    ...(o.appNeed ? { appNeed: o.appNeed } : {}),
    ...(o.scopeNeed ? { scopeNeed: codePart.scopeNeed(db.store, ws) } : {}),
    tokenRefusal: gitTokenGate(db.store, (tx, ws) => autonomyIn(tx, ws, (o.catalog ?? (() => catalogOf([]).catalog))(ws))),
    render: resultText,
    tools: readTools(db.store, { read: async (r, c) => (reads.push({ ref: r, c }), { kind: "ok", result: (await o.reads?.(r, c)) ?? { ok: c.tool } }) }, () => limits),
    gateway: {
      limits: () => limits,
      resolve: (m) => (m === "role:checker" ? MODEL : m),
      // The ChatGPT plan lists its own models: the test's one under a plan price.
      price: (m, provider = "openrouter") => (provider === "claude" ? (m === MODEL ? { ...PRICE, in: 2 } : "unlisted") : provider === "chatgpt" ? (m === MODEL ? { ...PRICE, in: 3 } : "unlisted") : m === MODEL ? PRICE : (o.price?.(m) ?? "unlisted")),
      memory,
      ...o.gw,
      openrouterKey: () => "or-key",
      upstream: o.upstream ?? or.url,
      trueUp: o.trueUp ?? (async () => 0.25),
      ...(o.chatgpt ? { chatgpt: { send: async (body: Record<string, unknown>) => o.chatgpt!(body) } } : {}),
      ...(o.claude ? { claude: { send: async (body: Record<string, unknown>) => o.claude!(body) } } : {}),
      // The providers' own readings of a refusal, as production wires them.
      classify: (p, status, text) => (p === "chatgpt" ? plan.classify(status, text) : router.classify(status, text)),
    },
    ...(o.stream ? { agentStream: o.stream } : {}),
    wake: () => void woken++,
    ...(o.agentCalls ? { agentCalls: o.agentCalls } : {}),
    appRelay: sessions.relay,
    boxOp: async (ref, module, op, body, session) => {
      asked.push({ ref, module, op, body, session });
      // A mark that lands while the module answers.
      if (op === "mark") await db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [ref.ws, ref.task]));
      return { status: 200, body: { ok: op } };
    },
  }))
    http.route(r.method, r.pattern, r.handler, r);
  const token = id.mintSandboxToken(sbx, 1);
  const headers = (t = token) => ({ authorization: `Bearer ${t}`, [LAUNCHER_HEADER]: LAUNCHER_KEY });
  const post = (path: string, body: unknown, h: Record<string, string> = headers(), signal?: AbortSignal) =>
    fetch(`${http.url}/sandbox${path}`, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  const children = async () =>
    (await db.store.pool.query("select status, cost_usd::float8 as cost, generation_id from core.spend where parent_id = $1 order by try", [env.id])).rows;
  const records = async () =>
    (await db.store.pool.query("select status, outcome, http_status, latency_ms, first_token_ms, generation_id from core.spend where parent_id = $1 order by at, try", [env.id])).rows;
  const mcp = async (t = token) => {
    const client = new Client({ name: "box", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${http.url}/sandbox/mcp`), { requestInit: { headers: headers(t) } }));
    cleanup.push(() => client.close());
    return client;
  };
  return { db, ws, dir, sbx, id, ref, env: env.id, memory, spec, or, http, token, headers, post, children, records, mcp, reads, asked, sessions, gate, clock, keys, local, woken: () => woken, ...ids };
}
export type World = Awaited<ReturnType<typeof world>>;
