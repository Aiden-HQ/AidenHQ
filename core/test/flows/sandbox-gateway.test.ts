import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LAUNCHER_HEADER, type CodeSessionSpec, type SessionSpec } from "../../launcher/protocol.ts";
import { startHttp, type Http } from "../../src/http/index.ts";
import { createIdentity } from "../../src/identity/index.ts";
import { resultText } from "../../src/tool-text/index.ts";
import { AgentId, AttemptId, SandboxId, TaskId, WorkspaceId, type AttemptRef } from "../../src/kinds/index.ts";
import { createChatGPT, createMemory, createOpenRouter, OPENROUTER_WEB_SEARCH_TOKENS, OPENROUTER_WEB_SEARCH_USD, ZDR_ROUTING, type CatalogModel } from "../../src/models/index.ts";
import { reserveEnvelope, taskSpentUsd } from "../../src/policy/index.ts";
import { boxAppSessions, codePart } from "../../src/code/index.ts";
import { AppGap, agentRuns, gitTokenGate, codeHostFor, gitCache, githubCodeHost, launcherClient, localCodeHost, readTools, repoScope, sandboxRoutes, stagedRef, type AgentCalls, type AppGapKind, type CodeHost } from "../../src/sandbox/index.ts";
import { autonomyIn, catalogOf, type Catalog } from "../../src/settings/index.ts";
import { boxServer } from "../../launcher/forward.ts";
import type { AddressInfo } from "node:net";
import type { ToolCall } from "../../src/writes/index.ts";
import { answer, fakeServer, fnCall, type Reply } from "../fake-openrouter.ts";
import { withDb } from "../harness.ts";
import { until } from "../until.ts";

const vault = (n: string) => `${n}-test-secret-0123456789abcdef0123456789`;
const LAUNCHER_KEY = "launcher-key-0123456789";
const MODEL = "~deepseek/deepseek-flash-latest";
const PRICE: CatalogModel = { id: MODEL, in: 1, cachedIn: 0.1, out: 2, output: 8192 };
const limits = { dayUsd: 100, monthUsd: 1000, taskUsd: 50 };

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

const sh = async (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")}: ${err}`);
  return out.trim();
};

// A bare repo at `bare` with `n` commits on main; returns each commit's sha, oldest first.
async function makeRepo(bare: string, n: number): Promise<string[]> {
  const work = mkdtempSync(join(tmpdir(), "p6b-work-"));
  cleanup.push(() => rmSync(work, { recursive: true, force: true }));
  await sh(work, "git", "init", "-q", "-b", "main");
  const shas: string[] = [];
  for (let i = 0; i < n; i++) {
    await Bun.write(join(work, `f${i}.txt`), `${i}\n`);
    await sh(work, "git", "add", "-A");
    await sh(work, "git", "commit", "-q", "-m", `c${i}`);
    shas.push(await sh(work, "git", "rev-parse", "HEAD"));
  }
  await sh(tmpdir(), "git", "clone", "-q", "--bare", work, bare);
  return shas;
}

// A session sandbox on work item w1, held live by run-1, with a $5 envelope; its repos served by `codeHost`.
async function world(o: { agentCalls?: AgentCalls; spec?: Partial<CodeSessionSpec>; agent?: { repos?: string[]; web?: boolean }; codeHost?: CodeHost; listed?: (repo: string) => boolean; clone?: (repo: string) => boolean; catalog?: (ws: WorkspaceId) => Catalog; reads?: (ref: AttemptRef, c: ToolCall) => unknown | Promise<unknown>; upstream?: string; trueUp?: (generation: string) => Promise<number | undefined>; instanceRepo?: string; price?: (m: string) => CatalogModel | "cold" | "unlisted"; gw?: { firstTokenMs?: number; idleMs?: number }; provider?: "chatgpt" | "claude"; chatgpt?: (body: Record<string, unknown>) => Response; claude?: (body: Record<string, unknown>) => Response; stream?: (ref: AttemptRef, delta: string) => void; appNeed?: (repo: string, gap: AppGapKind | null) => Promise<void>; scopeNeed?: boolean } = {}) {
  const db = await withDb();
  cleanup.push(() => db.drop());
  const ws = WorkspaceId.parse(crypto.randomUUID());
  const dir = mkdtempSync(join(tmpdir(), "p6b-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const sbx = SandboxId.parse("sbx_0123456789abcdef01234567");
  const ids = await db.owner.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    const agent = AgentId.parse((await tx.query("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'm') returning id", [ws])).rows[0].id);
    const task = TaskId.parse(
      (await tx.query(`insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, 1, 't', $2, '{"kind":"system"}', 'owner') returning id`, [ws, agent])).rows[0].id,
    );
    await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, 'w1', $2, $3, 0, 1, 'o')", [ws, agent, task]);
    await tx.query("insert into core.pending (workspace_id, agent_id, task_id, revision, item, live_run) values ($1, $2, $3, 1, 'w1', 'run-1')", [ws, agent, task]);
    await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-1', $2, $3, 's', 'w1', 'owner', 1)", [ws, agent, task]);
    // An agent run's hosted search needs its agent's web.search grant, checked on each call.
    if (o.agent && o.agent.web !== false) {
      await tx.query("insert into core.tools (workspace_id, connection, tool, access, description, input_schema) values ($1, 'web', 'search', 'read', 'search', '{}')", [ws]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'web', 'search')", [ws, agent]);
    }
    return { agent, task };
  });
  const ref: AttemptRef = { ws, agent: ids.agent, task: ids.task, attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" };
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

const sse = (...events: Record<string, unknown>[]): Reply => ({ events });

test("gateway takes a role a review combo names as the model it resolves to", async () => {
  const w = await world();
  w.or.reply(sse({ type: "response.created", response: { id: "gen-r2" } }, { type: "response.completed", response: { id: "gen-r2", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } } }));
  const r = await w.post("/api/v1/responses", { model: "role:checker", input: "hi", stream: true });
  expect(r.status).toBe(200);
  await r.text();
  expect(w.or.requests[0]?.body["model"]).toBe(MODEL);
});

test("gateway forces ZDR and the model list", async () => {
  const w = await world();
  // The body tries to unset ZDR, add a fallback model and buy a plugin.
  w.or.reply(sse({ type: "response.created", response: { id: "gen-r1" } }, { type: "response.completed", response: { id: "gen-r1", usage: { input_tokens: 10, output_tokens: 5, cost: 0.01 } } }));
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "hi", stream: true, provider: { allow_fallbacks: true, data_collection: "allow" }, models: ["openai/gpt-x"], plugins: [{ id: "web" }] });
  expect(r.status).toBe(200);
  expect(await r.text()).toContain("response.completed");
  const sent = w.or.requests[0];
  expect(sent?.path).toBe("/responses");
  expect(sent?.body["provider"]).toEqual({ ...ZDR_ROUTING });
  expect(sent?.body["store"]).toBe(false);
  expect(sent?.body["models"]).toBeUndefined();
  expect(sent?.body["plugins"]).toBeUndefined();
  expect(sent?.headers.get("authorization")).toBe("Bearer or-key");

  // A model outside the session's list: refused, and nothing goes upstream.
  const no = await w.post("/api/v1/chat/completions", { model: "openai/gpt-sol", messages: [] });
  expect(no.status).toBe(400);
  expect(((await no.json()) as { error: { type: string } }).error.type).toBe("model_not_allowed");
  expect(w.or.requests).toHaveLength(1);

  // Chat and Messages shapes pass with their streams intact.
  w.or.reply(sse({ id: "gen-c1", choices: [{ delta: { content: "hey" } }] }, { id: "gen-c1", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, cost: 0.002 } }));
  const chat = await w.post("/api/v1/chat/completions", { model: MODEL, messages: [{ role: "user", content: "hi" }], stream: true, modalities: ["text", "image"] });
  expect(await chat.text()).toContain('"content":"hey"');
  w.or.reply(
    sse(
      { type: "message_start", message: { id: "gen-m1", usage: { input_tokens: 4, cache_read_input_tokens: 1 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "yo" } },
      { type: "message_delta", usage: { input_tokens: null, cache_read_input_tokens: null, output_tokens: 3 } },
      { type: "message_stop" },
    ),
  );
  const msg = await fetch(`${w.http.url}/sandbox/api/v1/messages?beta=true`, {
    method: "POST",
    headers: { ...w.headers(), "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219,some-paid-beta" },
    body: JSON.stringify({ model: MODEL, messages: [], max_tokens: 100, stream: true, speed: "fast", provider: { zdr: false } }),
  });
  expect(await msg.text()).toContain('"text":"yo"');
  const m = w.or.requests[2];
  expect(m?.path).toBe("/messages");
  expect(m?.body["speed"]).toBeUndefined();
  expect(w.or.requests[1]?.body["modalities"]).toBeUndefined();
  expect(m?.body["provider"]).toEqual({ ...ZDR_ROUTING });
  expect(m?.headers.get("anthropic-beta")).toBe("claude-code-20250219");
  // A server tool is billed outside the reservation: refused.
  const tool = await w.post("/api/v1/messages", { model: MODEL, messages: [], max_tokens: 10, tools: [{ type: "web_search_20250305", name: "web_search" }] });
  expect(tool.status).toBe(403);
  const kids = await until("three calls settled", async () => {
    const k = await w.children();
    return k.filter((c) => c.status === "settled").length === 3 ? k : undefined;
  });
  // The Messages call is priced from its kept input counts (4 uncached, 1 cache read, 3 output), never output alone.
  expect(kids[2]?.cost).toBeCloseTo((4 * PRICE.in + 1 * PRICE.cachedIn + 3 * PRICE.out) / 1e6, 12);
});

test("argument loss: the deferral is asked off, an empty call passes through as it came, and the loss is recorded", async () => {
  const w = await world();
  const tools = [{ type: "function", name: "slack_read", parameters: { type: "object", properties: { ch: { type: "string" } }, required: ["ch"] } }];
  w.or.reply({ events: answer("", { items: [fnCall("c1", "slack_read", "{}")] }), headers: { "x-generation-id": "gen-lost1" } });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools });
  // The root cause fix: the request carries the no-deferral ask below the tool limit.
  expect((w.or.requests[0]?.body["deferred_tools"] as { min_deferred_tools?: number } | undefined)?.min_deferred_tools).toBe(100);
  // The empty call reaches the box as it came.
  expect(await r.text()).toContain('"arguments":"{}"');
  // The one request: no second upstream call is made around the loss.
  expect(w.or.requests).toHaveLength(1);
  const lost = await until("the lost call is recorded", async () => {
    const q = (await w.db.store.pool.query("select body from events.log where workspace_id = $1 and kind = 'tool.args_lost'", [w.ws])).rows;
    return q.length ? q : undefined;
  });
  expect(lost.map((q) => q.body)).toEqual([{ agent: "a", model: MODEL, tool: "slack_read", offered: 1 }]);
}, 30_000);

test("every call is bounded by what it reserved", async () => {
  const w = await world();
  // No bound asked: the model's ceiling is written into the body. Chat's two spellings become one.
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-j1", object: "response", usage: { input_tokens: 2, output_tokens: 1, cost: 0.001 } }), headers: { "content-type": "application/json" } });
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a" })).text();
  expect(w.or.requests[0]?.body["max_output_tokens"]).toBe(PRICE.output);
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-j2", object: "chat.completion", usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.002 } }) });
  await (await w.post("/api/v1/chat/completions", { model: MODEL, messages: [], max_completion_tokens: 100, max_output_tokens: 5 })).text();
  expect(w.or.requests[1]?.body["max_tokens"]).toBe(100);
  expect(w.or.requests[1]?.body["max_completion_tokens"]).toBeUndefined();
  // A whole Messages answer is settled from its own usage.
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-j3", type: "message", usage: { input_tokens: 2, output_tokens: 1, cost: 0.003 } }) });
  await (await w.post("/api/v1/messages", { model: MODEL, messages: [], max_tokens: 99999 })).text();
  expect(w.or.requests[2]?.body["max_tokens"]).toBe(PRICE.output);
  // A bound the upstream would refuse is refused here, before anything is reserved.
  expect((await w.post("/api/v1/messages", { model: MODEL, messages: [], max_tokens: 0 })).status).toBe(400);
  // Codex's namespace of client-run functions passes; a vendor's own tool is billed outside the reservation, on every route.
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "namespace", name: "mcp", tools: [{ type: "function", name: "f" }] }] })).text();
  expect(w.or.requests[3]?.body["tools"]).toEqual([{ type: "namespace", name: "mcp", tools: [{ type: "function", name: "f" }] }]);
  expect((await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "namespace", tools: [{ type: "web_search" }] }] })).status).toBe(403);
  for (const [route, tool] of [["responses", { type: "web_search" }], ["chat/completions", { type: "web_search" }]] as const) {
    expect((await w.post(`/api/v1/${route}`, { model: MODEL, input: "a", messages: [], tools: [tool] })).status).toBe(403);
  }
  expect((await w.post("/api/v1/chat/completions", { model: MODEL, messages: [], web_search_options: {} })).status).toBe(200);
  expect(w.or.requests[4]?.body["web_search_options"]).toBeUndefined();
  const kids = await until("the whole answers settled", async () => {
    const k = await w.children();
    return k.slice(0, 3).every((c) => c.status === "settled") && k.length >= 3 ? k : undefined;
  });
  expect(kids.slice(0, 3).map((k) => k.cost)).toEqual([0.001, 0.002, 0.003]);
});

test("an agent box searches the web as its agent may: its search goes up as legacy sent it, estimated in the reservation", async () => {
  const w = await world({ agent: {} });
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-w1", object: "response", usage: { input_tokens: 2, output_tokens: 1, cost: 0.01 } }), headers: { "content-type": "application/json" } });
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "function", name: "f" }, { type: "web_search" }] })).text();
  expect(w.or.requests[0]?.body["tools"]).toEqual([{ type: "function", name: "f" }, { type: "web_search" }]);
  // Its reservation held the searches' most cost beside the model's.
  const plain = (Math.ceil(Buffer.byteLength(JSON.stringify({ model: MODEL, input: "a", tools: [{ type: "function", name: "f" }, { type: "web_search" }] })) / 3) * PRICE.in + PRICE.output * PRICE.out) / 1e6;
  const held = await w.db.store.pool.query("select reserved_usd::float8 as r from core.spend where workspace_id = $1 and parent_id is not null order by at limit 1", [w.ws]);
  expect(held.rows[0]?.r).toBeCloseTo(plain + OPENROUTER_WEB_SEARCH_USD + (OPENROUTER_WEB_SEARCH_TOKENS * PRICE.in) / 1e6, 9);
  // On an untrusted task, or for an agent without the web, the vendor's search is refused.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "web_search" }] })).status).toBe(403);
  const off = await world({ agent: { web: false } });
  expect((await off.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "web_search" }] })).status).toBe(403);
});

test("harness spend is charged to the parent's envelope", async () => {
  const w = await world();
  for (const n of [1, 2]) {
    w.or.reply({ ...sse({ type: "response.created", response: { id: `gen-s${n}` } }, { type: "response.completed", response: { id: `gen-s${n}`, usage: { input_tokens: 10, output_tokens: 5, cost: 0.04 } } }), firstEventMs: 0 });
  }
  // The first call: read its first event, then look at the child before the stream ends.
  const r1 = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  const reader = r1.body?.getReader();
  await reader?.read();
  const stampedMidStream = (await w.children())[0]?.generation_id ?? null;
  while (!(await reader?.read())?.done);
  await (await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true })).text();
  expect(stampedMidStream).toBe("gen-s1");
  const kids = await until("both children settled", async () => {
    const k = await w.children();
    return k.length === 2 && k.every((c) => c.status === "settled") ? k : undefined;
  });
  expect(kids.map((k) => [k.cost, k.generation_id])).toEqual([
    [0.04, "gen-s1"],
    [0.04, "gen-s2"],
  ]);
  // The ledger counts each child once; the envelope holds only what its children left unused.
  const ledger = Number((await w.db.store.pool.query("select sum(usd)::float8 as usd from core.ledger")).rows[0].usd);
  expect(ledger).toBeCloseTo(5, 6);
});

test("a box hang-up still settles", async () => {
  // An upstream that sends its first event, then holds the rest until the test releases it.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const enc = new TextEncoder();
  const up = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "response.created", response: { id: "gen-h1" } })}\n\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`));
            await held;
            c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "response.completed", response: { id: "gen-h1", usage: { input_tokens: 1, output_tokens: 1, cost: 0.07 } } })}\n\n`));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  cleanup.push(() => up.stop(true));
  const w = await world({ upstream: `http://127.0.0.1:${up.port}` });
  const ac = new AbortController();
  const r = await fetch(`${w.http.url}/sandbox/api/v1/responses`, { method: "POST", headers: { ...w.headers(), "content-type": "application/json" }, body: JSON.stringify({ model: MODEL, input: "a", stream: true }), signal: ac.signal });
  await r.body?.getReader().read();
  ac.abort();
  await Bun.sleep(100);
  expect((await w.children())[0]).toMatchObject({ status: "reserved", generation_id: "gen-h1" });
  release();
  const kid = await until("the cut call settled", async () => (await w.children()).find((c) => c.status === "settled"));
  expect(kid.cost).toBeCloseTo(0.07, 6);
});

test("an error answer is typed: a refusal costs nothing and a 5xx that named a generation may have run, so it is never replayed", async () => {
  const w = await world();
  w.or.reply({ status: 400, body: JSON.stringify({ error: { message: "bad request" } }) });
  const bad = await w.post("/api/v1/responses", { model: MODEL, input: "a" });
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: { type: string } }).error.type).toBe("request");
  // A refusal that named a generation ran nothing either: the gateway asks again, and the box sees only the answer.
  w.or.reply({ status: 429, headers: { "x-generation-id": "gen-429", "retry-after": "0" }, body: JSON.stringify({ error: { message: "temporarily rate-limited upstream", code: 429 } }) });
  expect((await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true })).status).toBe(200);
  // A 5xx that named one is over but unpriced, and not replayed.
  w.or.reply({ status: 503, headers: { "x-generation-id": "gen-503" }, body: JSON.stringify({ error: { message: "overloaded", code: 503 } }) });
  const ambiguous = await w.post("/api/v1/responses", { model: MODEL, input: "c" });
  expect(ambiguous.status).toBe(400);
  expect(((await ambiguous.json()) as { error: { type: string } }).error.type).toBe("ambiguous");
  expect(w.or.requests).toHaveLength(4);
  expect((await w.records()).map((r) => [r.status, r.outcome, r.http_status, r.generation_id])).toEqual([
    ["settled", "request", 400, null],
    ["settled", "transient", 429, "gen-429"],
    ["settled", "ok", 200, null],
    ["estimated", "ambiguous", 503, "gen-503"],
  ]);
});

// A review recipe no longer waits out a retryable outcome itself: the gateway is the one place it is waited out.
test("a review's model call rides out rate limits and transient errors with no attempt cap, and ends only on a non-retryable error", { timeout: 60_000 }, async () => {
  const w = await world();
  const limit = { status: 429, headers: { "retry-after": "0" }, body: JSON.stringify({ error: { message: "temporarily rate-limited upstream", code: 429 } }) };
  w.or.reply(limit, { status: 503, body: JSON.stringify({ error: { message: "upstream unavailable", code: 503 } }) }, sse({ type: "response.created", response: { id: "gen-ok" } }, { type: "response.completed", response: { id: "gen-ok", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } } }));
  const ok = await w.post("/api/v1/responses", { model: MODEL, input: "review", stream: true });
  expect(ok.status).toBe(200);
  await ok.text();
  expect(w.or.requests).toHaveLength(3);
  // A sign-in or request error is final: one upstream call, answered typed, never waited on.
  for (const [status, type] of [[401, "auth"], [400, "request"]] as const) {
    w.or.reply({ status, body: JSON.stringify({ error: { message: "refused", code: status } }) });
    const r = await w.post("/api/v1/responses", { model: MODEL, input: "review" });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { type: string } }).error.type).toBe(type);
  }
  expect(w.or.requests).toHaveLength(5);
});

test("a 402 costs nothing in every shape the vendor sends it: an answer, a typed stream failure, a chat-shaped error chunk", async () => {
  const w = await world();
  const credits = { error: { code: 402, message: "Insufficient credits" } };
  w.or.reply({ status: 402, headers: { "x-generation-id": "gen-402a" }, body: JSON.stringify(credits) });
  const out = await w.post("/api/v1/responses", { model: MODEL, input: "a" });
  expect([out.status, ((await out.json()) as { error: { type: string } }).error.type]).toEqual([400, "quota"]);
  w.or.reply(sse({ type: "response.created", response: { id: "gen-402b" } }, { type: "response.failed", response: { id: "gen-402b", status: "failed", error: { code: 402, message: "Insufficient credits" } } }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true })).text()).toContain("response.failed");
  // OpenRouter's mid-stream failure carries no event type: the id, a finish reason and a top-level error.
  w.or.reply(sse({ id: "gen-402c", choices: [{ delta: { role: "assistant", content: "" } }] }, { id: "gen-402c", choices: [{ finish_reason: "error", delta: { content: "" } }], error: credits.error }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "c", stream: true })).text()).toContain("Insufficient credits");
  expect(await until("all settled", async () => {
    const k = await w.children();
    return k.every((c) => c.status === "settled") && k.length === 3 ? k : undefined;
  })).toEqual([
    { status: "settled", cost: 0, generation_id: "gen-402a" },
    { status: "settled", cost: 0, generation_id: "gen-402b" },
    { status: "settled", cost: 0, generation_id: "gen-402c" },
  ]);
});

test("a stream that fails before any output costs nothing; one that fails after output is trued up, and one the vendor cannot price yet stops holding its worst case", async () => {
  const w = await world({ trueUp: async (g) => (g === "gen-lag" ? undefined : 0.25) });
  const spent = () => w.db.store.tx((tx) => taskSpentUsd(tx, w.ws, w.ref.task));
  const before = await spent();
  // An upstream's rate limit, reported in the stream after the generation was named: nothing ran, so nothing is owed, and the
  // gateway asks again before the box sees a byte.
  w.or.reply(sse({ type: "response.created", response: { id: "gen-rl" } }, { type: "response.failed", response: { id: "gen-rl", status: "failed", error: { code: 429, message: "temporarily rate-limited upstream" } } }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true })).text()).not.toContain("response.failed");
  // The same refusal after some output, and a 5xx before any: either may follow billed work, so the provider's record says
  // what it cost (the test's true-up answers 0.25).
  w.or.reply(sse({ type: "response.created", response: { id: "gen-mid" } }, { type: "response.output_text.delta", delta: "half" }, { type: "response.failed", response: { id: "gen-mid", status: "failed", error: { code: 429, message: "rate-limited" } } }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true })).text()).toContain("response.failed");
  w.or.reply(sse({ type: "response.created", response: { id: "gen-5xx" } }, { type: "error", code: 502, message: "upstream went away" }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "c", stream: true })).text()).toContain("went away");
  // The vendor's record is not there yet: the ended call is closed at its estimate, which no limit counts, before the box sees its end.
  w.or.reply(sse({ type: "response.created", response: { id: "gen-lag" } }, { type: "error", code: 502, message: "upstream went away" }));
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "d", stream: true })).text()).toContain("went away");
  expect((await w.children())[4]).toMatchObject({ status: "estimated", generation_id: "gen-lag" });
  expect(await until("all closed", async () => {
    const k = await w.children();
    return k.every((c) => c.status !== "reserved") && k.length === 5 ? k : undefined;
  })).toMatchObject([
    { status: "settled", cost: 0, generation_id: "gen-rl" },
    { status: "settled", generation_id: null },
    { status: "settled", cost: 0.25, generation_id: "gen-mid" },
    { status: "settled", cost: 0.25, generation_id: "gen-5xx" },
    { status: "estimated", cost: expect.any(Number), generation_id: "gen-lag" },
  ]);
  // Its estimate counts nowhere: the envelope's room shrank by it, and nothing else grew.
  expect(await spent()).toBeCloseTo(before - ((await w.children())[4]?.cost ?? 0), 6);
});

test("the box's own token never reaches the model, wherever it shows up in the call", async () => {
  const w = await world({ agent: {} });
  w.or.reply(sse({ type: "response.created", response: { id: "gen-t1" } }, { type: "response.completed", response: { id: "gen-t1", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } } }));
  // A command that printed the environment, as its output comes back to the model.
  const printed = `AIDENHQ_RUN_TOKEN=${w.token}\nOPENROUTER_API_KEY=${w.token}`;
  // Spelt with JSON's \u escapes, as any serializer may: masked all the same.
  const spelt = JSON.stringify({ model: MODEL, stream: true, input: [{ type: "function_call_output", call_id: "c1", output: printed }] }).replaceAll("ahqs_", "\\u0061hqs_");
  const r = await fetch(`${w.http.url}/sandbox/api/v1/responses`, { method: "POST", headers: { "content-type": "application/json", ...w.headers() }, body: spelt });
  expect(r.status).toBe(200);
  await r.text();
  const sent = JSON.stringify(w.or.requests[0]?.body);
  expect(sent).not.toContain(w.token);
  expect(sent).toContain("AIDENHQ_RUN_TOKEN=[this computer's AidenHQ token]");
});

test("stale or foreign tokens get nothing", async () => {
  const w = await world();
  const routes: [string, string][] = [
    ["POST", "/api/v1/responses"],
    ["GET", "/api/v1/models"],
    ["POST", "/mcp"],
    ["GET", "/git/acme/app/bundle"],
    ["POST", "/git-token"],
  ];
  const call = (method: string, path: string, h: Record<string, string>) =>
    fetch(`${w.http.url}/sandbox${path}`, { method, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...h }, ...(method === "POST" ? { body: JSON.stringify({ model: MODEL }) } : {}) });
  const other = w.id.mintSandboxToken(SandboxId.parse("sbx_ffffffffffffffffffffffff"), 1);
  const agent = w.id.mintAgentToken(AttemptId.parse("run-1"), 1);
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set gen = 2"));
  for (const [method, path] of routes) {
    // A verified token whose generation is not the row's, or whose box is gone, is told its session is over; one that doesn't verify, 401.
    for (const t of [w.token, other]) expect((await call(method, path, w.headers(t))).status).toBe(410);
    for (const t of [agent, "garbage"]) expect((await call(method, path, w.headers(t))).status).toBe(401);
    // Without the launcher's key, nothing is even looked at.
    expect((await call(method, path, { authorization: `Bearer ${w.id.mintSandboxToken(w.sbx, 2)}` })).status).toBe(403);
  }
  expect((await call("POST", "/hint", {})).status).toBe(403);
  expect(w.or.requests).toHaveLength(0);
  const gen2 = w.headers(w.id.mintSandboxToken(w.sbx, 2));
  expect((await call("GET", "/api/v1/models", gen2)).status).toBe(200);
  expect((await fetch(`${w.http.url}/sandbox/hint`, { method: "POST", headers: { [LAUNCHER_HEADER]: LAUNCHER_KEY }, body: JSON.stringify({ id: w.sbx, gen: 2, exitCode: 0 }) })).status).toBe(204);
  expect(w.woken()).toBe(1);
});

test("local repos need no code host account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-local-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const base = await makeRepo(join(dir, "demo.git"), 2);
  let tokens = 0;
  const local = localCodeHost(dir);
  const counting: CodeHost = { ...local, as: (r, a, o) => (tokens++, local.as(r, a, o)) };
  const w = await world({ spec: { repo: "local/demo", base: base[1] ?? "" }, codeHost: codeHostFor({ local: counting }), listed: (r) => r.startsWith("local/") });
  const r = await fetch(`${w.http.url}/sandbox/git/local/demo/bundle`, { headers: w.headers() });
  expect(r.status).toBe(200);
  const file = join(w.dir, "got.bundle");
  await Bun.write(file, r);
  expect(await sh(w.dir, "git", "bundle", "list-heads", file)).toContain(`${base[1]} refs/heads/main`);
  // The local arm hands git no credential: the empty token is all there is.
  expect(tokens).toBe(1);
  expect((await local.token("local/demo", "read")).token).toBe("");
});

test("bundles serve only the session's repos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-gh-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const shas = await makeRepo(join(dir, "acme", "app.git"), 3);
  await makeRepo(join(dir, "acme", "lib.git"), 1);
  await makeRepo(join(dir, "acme", "secret.git"), 1);
  const fake: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "t0k", expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] };
  const w = await world({ spec: { base: shas[0] ?? "", also: ["acme/lib"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }) });
  const get = (path: string) => fetch(`${w.http.url}/sandbox/git/${path}`, { headers: w.headers() });
  expect((await get("acme/secret/bundle")).status).toBe(403);
  expect((await get("acme/lib/bundle")).status).toBe(200);
  // A repo named in other capitals is the same repo (its fetch may fail here: the fake remote is a path, which is case-sensitive on Linux).
  expect((await get("Acme/Lib/bundle")).status).not.toBe(403);
  expect((await get("acme/app/bundle?have=nope")).status).toBe(400);
  // With `have`, the bundle needs it and carries only the newer commits.
  const r = await get(`acme/app/bundle?have=${shas[1]}`);
  expect(r.status).toBe(200);
  const file = join(w.dir, "inc.bundle");
  await Bun.write(file, r);
  // The bundle's header names what it needs (`-<sha>`): the box's commit, and nothing older travels.
  const header = (await Bun.file(file).text()).split("\n\n")[0] ?? "";
  expect(header).toContain(`-${shas[1]}`);
  expect(await sh(w.dir, "git", "bundle", "list-heads", file)).toContain(`${shas[2]} refs/heads/main`);
  // The box already holds the tip: it still gets a bundle it can fetch, as the runner does.
  const tip = await get(`acme/app/bundle?have=${shas[2]}`);
  expect(tip.status).toBe(200);
  const box = mkdtempSync(join(tmpdir(), "p6b-box-"));
  cleanup.push(() => rmSync(box, { recursive: true, force: true }));
  await sh(box, "git", "clone", "-q", join(dir, "acme", "app.git"), "repo");
  await Bun.write(join(box, "tip.bundle"), tip);
  await sh(join(box, "repo"), "git", "fetch", "-q", join(box, "tip.bundle"), "+refs/heads/*:refs/remotes/kernel/*");

  // The box holds the session branch's tip while main moved on: the bundle still carries the branch.
  await sh(join(dir, "acme", "app.git"), "git", "update-ref", "refs/heads/aidenhq/t1", shas[1] ?? "");
  const kept = await get(`acme/app/bundle?have=${shas[1]}`);
  await Bun.write(join(box, "kept.bundle"), kept);
  await sh(join(box, "repo"), "git", "fetch", "-q", join(box, "kept.bundle"), "+refs/heads/*:refs/remotes/kernel/*");
  expect(await sh(join(box, "repo"), "git", "rev-parse", "refs/remotes/kernel/aidenhq/t1")).toBe(shas[1] ?? "");

  // A base off the default branch travels under its own ref, so the box can check it out.
  const bare = join(dir, "acme", "app.git");
  const side = await sh(bare, "git", "commit-tree", `${shas[2]}^{tree}`, "-p", shas[2] ?? "", "-m", "side");
  await sh(bare, "git", "update-ref", "refs/heads/feat", side);
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set spec = jsonb_set(spec, '{base}', to_jsonb($1::text))", [side]));
  const off = await get("acme/app/bundle");
  await Bun.write(join(box, "off.bundle"), off);
  expect(await sh(box, "git", "bundle", "list-heads", join(box, "off.bundle"))).toContain(`${side} refs/aidenhq/base/${side}`);
  // A base only a PR ref holds is fetched by its sha.
  const pr = await sh(bare, "git", "commit-tree", `${shas[2]}^{tree}`, "-p", shas[2] ?? "", "-m", "pr");
  await sh(bare, "git", "update-ref", "refs/pull/1/head", pr);
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set spec = jsonb_set(spec, '{base}', to_jsonb($1::text))", [pr]));
  const viaPr = await get("acme/app/bundle");
  expect(viaPr.status).toBe(200);
  await Bun.write(join(box, "pr.bundle"), viaPr);
  expect(await sh(box, "git", "bundle", "list-heads", join(box, "pr.bundle"))).toContain(`${pr} refs/aidenhq/base/${pr}`);
});

// ADR 0024: an agent run's named repos come as a session's `also` do (the default branch); nothing else.
test("an agent box gets the bundles of its task's repos only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-agent-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const shas = await makeRepo(join(dir, "acme", "app.git"), 1);
  await makeRepo(join(dir, "acme", "secret.git"), 1);
  const fake: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "t0k", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "t0k", expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] };
  const w = await world({ agent: { repos: ["acme/app"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }) });
  const get = (path: string) => fetch(`${w.http.url}/sandbox/git/${path}`, { headers: w.headers() });
  expect((await get("acme/secret/bundle")).status).toBe(403);
  const r = await get("acme/app/bundle");
  expect(r.status).toBe(200);
  // The read token is exactly the run's repos too: a listed repo it was not given gets none.
  const token = (repo: string) => w.post("/git-token", { repo });
  expect((await token("acme/app")).status).toBe(200);
  expect((await token("acme/secret")).status).toBe(403);
  const file = join(w.dir, "agent.bundle");
  await Bun.write(file, r);
  expect(await sh(w.dir, "git", "bundle", "list-heads", file)).toContain(`${shas.at(-1)} refs/heads/main`);
});

test("an agent's computer reads a repo its clone scope adds (the instance repo) and nothing more: no GitHub token, no upload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-clone-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  await makeRepo(join(dir, "acme", "app.git"), 1);
  await makeRepo(join(dir, "acme", "inst.git"), 1);
  const fake: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "t0k", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "t0k", expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] };
  const w = await world({ agent: { repos: ["acme/app", "acme/inst"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), listed: (r) => r === "acme/app", clone: (r) => r.startsWith("acme/") });
  const get = (path: string) => fetch(`${w.http.url}/sandbox/git/${path}`, { headers: w.headers() });
  expect((await get("acme/inst/bundle")).status).toBe(200);
  expect((await get("acme/app/bundle")).status).toBe(200);
  const token = (repo: string) => w.post("/git-token", { repo });
  expect((await token("acme/app")).status).toBe(200);
  expect((await token("acme/inst")).status).toBe(403);
  // Without a clone scope the repo is as unreachable as ever.
  const plain = await world({ agent: { repos: ["acme/inst"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), listed: (r) => r === "acme/app" });
  expect((await fetch(`${plain.http.url}/sandbox/git/acme/inst/bundle`, { headers: plain.headers() })).status).toBe(403);
});

test("scope and provenance hold at use", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-scope-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const shas = await makeRepo(join(dir, "acme", "app.git"), 1);
  await makeRepo(join(dir, "other", "lib.git"), 1);
  const fake: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "", expiresAt: new Date(8.64e15) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] };
  const codeHost = codeHostFor({ local: localCodeHost(dir), github: fake });
  const listed = (repo: string) => repo.startsWith("acme/");
  // The App covers it, but it is outside the legacy scope.
  expect(await repoScope("other/lib", { codeHost, listed })).toBe(false);
  expect(await repoScope("acme/app", { codeHost, listed })).toBe(true);
  expect(await repoScope("../etc", { codeHost, listed: () => true })).toBe(false);
  const w = await world({ spec: { base: shas[0] ?? "", also: ["other/lib"] }, codeHost, listed });
  expect((await fetch(`${w.http.url}/sandbox/git/other/lib/bundle`, { headers: w.headers() })).status).toBe(403);

  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'gh', 'pr_read', 'read')", [w.ws]);
    await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'gh', 'pr_read')", [w.ws, w.agent]);
  });
  const client = await w.mcp();
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["gh__pr_read"]);
  // Marked untrusted mid-session: the next calls see it at once.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await client.listTools()).tools).toEqual([]);
  const r = await client.callTool({ name: "gh__pr_read", arguments: {} });
  expect(r.isError).toBe(true);
  expect(JSON.stringify(r.content)).toContain("unknown tool");
  expect(w.reads).toHaveLength(0);
});

test("a box's git token is a read token on one reachable repo, for a trusted session", async () => {
  const asked: [string, string][] = [];
  const fake: CodeHost = {
    reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }),
    defaultBranch: async () => "main",
    token: async (repo, access) => (asked.push([repo, access]), repo === "acme/broken" ? Promise.reject(new Error("the GitHub App is not installed")) : { token: `ghs_${repo.replace("/", "_")}`, expiresAt: new Date("2030-01-01T00:00:00Z") }),
    remote: (r) => r,
    openPulls: async () => [],
  };
  const codeHost = codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gt-"))), github: fake });
  const w = await world({ codeHost, listed: (repo) => repo.startsWith("acme/") || repo.startsWith("local/"), spec: { also: ["acme/other", "acme/broken"] } });
  const ask = (repo: unknown, h: Record<string, string> = w.headers()) => w.post("/git-token", { repo }, h);

  // Any repo in the legacy scope, not only the session's own, narrowed to one repository and to reading.
  const ok = await ask("acme/other");
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("no-store");
  expect(await ok.json()).toEqual({ token: "ghs_acme_other", expiresAt: "2030-01-01T00:00:00.000Z" });
  expect(asked).toEqual([["acme/other", "pulls"]]);

  // Outside the scope, malformed, local (no GitHub), a mint the App cannot make, and no sandbox token: no token, and the code host is not asked.
  expect((await ask("evil/repo")).status).toBe(403);
  expect((await ask("../etc")).status).toBe(400);
  expect((await ask(42)).status).toBe(400);
  expect((await ask("local/demo")).status).toBe(404);
  const broken = await ask("acme/broken");
  expect(broken.status).toBe(502);
  expect(await broken.text()).not.toContain("installed");
  expect((await ask("acme/app", { [LAUNCHER_HEADER]: LAUNCHER_KEY })).status).toBe(401);
  expect(asked).toEqual([["acme/other", "pulls"], ["acme/broken", "pulls"]]);

  // A session that holds code from outside its repository gets none, at once.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await ask("acme/other")).status).toBe(403);
  expect(asked).toHaveLength(2);
});

test("a box's gh without the App it needs says what the owner does, and the owner's GitHub connection says it too", async () => {
  // Signed in to GitHub with no App (or one not installed there): the session reaches the repos, but a box's `gh` gets only the App's token.
  const gaps: Record<string, AppGapKind> = { "acme/app": "not_set_up", "acme/other": "not_installed", "acme/narrow": "lacks" };
  const fake: CodeHost = {
    reach: async () => false, reachable: async (repo) => (repo === "acme/keyless" ? Promise.reject(new AppGap("broken", "GitHub refused the App's key")) : repo !== "acme/hidden"), as: async () => ({ token: "owner", as: "owner" }),
    defaultBranch: async () => "main",
    token: async (repo) => {
      const gap = gaps[repo];
      if (gap) throw new AppGap(gap, `no App for ${repo}`);
      return { token: "ghs_ok", expiresAt: new Date("2030-01-01T00:00:00Z") };
    },
    remote: (r) => r,
    openPulls: async () => [],
  };
  const needs: [string, AppGapKind | null][] = [];
  const w = await world({ codeHost: codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gap-"))), github: fake }), listed: (repo) => repo.startsWith("acme/"), appNeed: async (repo, gap) => void needs.push([repo, gap]), spec: { also: ["acme/other", "acme/narrow", "acme/keyless"] } });
  const ask = async (repo: string) => {
    const r = await w.post("/git-token", { repo }, w.headers());
    return { status: r.status, text: await r.text() };
  };
  const none = await ask("acme/app");
  expect(none).toEqual({ status: 403, text: "gh in agent computers needs the GitHub App: the owner creates it on the board at #/connections/setup/github?flow=app. Tell the owner; this is not a product bug." });
  expect((await ask("acme/other")).text).toContain("it is not installed on acme/other");
  expect((await ask("acme/narrow")).text).toContain("has not accepted the permissions");
  // Outside the owner's listing, or out of the install's reach: each refusal names its own fix, and no need is raised.
  expect((await ask("evil/repo")).text).toContain("the owner adds it in the GitHub module's settings");
  expect((await ask("acme/hidden")).text).toContain("signs in to GitHub on the board");
  // An App GitHub refuses fails even the reach check: it is still the App's own need, not "GitHub is down".
  expect(await ask("acme/keyless")).toEqual({ status: 502, text: expect.stringContaining("the owner removes it and creates it again") });
  // A repo the App serves, on a session whose own repo it is: a token, and the App's need clears.
  const fine = await world({ codeHost: codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gap-"))), github: fake }), listed: (repo) => repo.startsWith("acme/"), appNeed: async (repo, gap) => void needs.push([repo, gap]), spec: { repo: "acme/fine" } });
  expect((await fine.post("/git-token", { repo: "acme/fine" }, fine.headers())).status).toBe(200);
  expect(needs).toEqual([["acme/app", "not_set_up"], ["acme/other", "not_installed"], ["acme/narrow", "lacks"], ["acme/keyless", "broken"], ["acme/fine", null]]);
});

test("a box's token ask for a repository outside the list is a line on the github connection, cleared by a later ask that works", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-scope-line-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let scope = ["acme/app"];
  const fake: CodeHost = {
    reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }), defaultBranch: async () => "main",
    token: async (repo) => ({ token: `ghs_${repo.replace("/", "_")}`, expiresAt: new Date("2030-01-01T00:00:00Z") }),
    remote: (r) => r,
    openPulls: async () => [],
  };
  const w = await world({ codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), listed: (repo) => scope.includes(repo), instanceRepo: "acme/instance", scopeNeed: true, spec: { also: ["other/lib"] } });
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded')", [w.ws]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{\"kind\":\"http\"}', 'connected')", [w.ws]);
  });
  const lines = async () =>
    z.array(z.object({ key: z.string().optional(), value: z.string(), hint: z.string().optional() })).nullable().parse((await w.db.store.pool.query("select lines from core.connections where workspace_id = $1 and name = 'github'", [w.ws])).rows[0]?.lines ?? null) ?? [];
  const ask = async (repo: string) => {
    const r = await w.post("/git-token", { repo }, w.headers());
    return { status: r.status, text: await r.text() };
  };
  const refused = await ask("other/lib");
  expect(refused.status).toBe(403);
  expect(refused.text).toContain("other/lib is not one of the repositories agents work on: the owner adds it in the GitHub module's settings");
  expect(await lines()).toEqual([{ key: "repos:other/lib", value: "other/lib is not one of the repositories agents work on: add it in the GitHub module's settings", hint: "#/agents/modules/github" }]);
  // The instance repository can never be added to the list: its refusal raises no line naming that setting.
  expect((await ask("acme/instance")).status).toBe(403);
  expect(await lines()).toHaveLength(1);
  // A caller the GitHub gate refuses gets the same refusal and records nothing: a third-party module's run and a
  // recipe-scoped one may name any repository, and each name would otherwise flood the connection and the owner.
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'strange', 'third-party', 'd', 'loaded')", [w.ws]);
    await tx.query("update core.agents set module = 'strange' where workspace_id = $1 and id = $2", [w.ws, w.agent]);
  });
  expect((await ask("other/unlisted")).status).toBe(403);
  expect((await lines()).map((l) => l.key)).toEqual(["repos:other/lib"]);
  await w.db.owner.tx(async (tx) => {
    await tx.query("update core.agents set module = null where workspace_id = $1 and id = $2", [w.ws, w.agent]);
    await tx.query("update core.tasks set tools = array['gh.pr_read'] where workspace_id = $1 and id = $2", [w.ws, w.task]);
  });
  expect((await ask("other/scoped")).status).toBe(403);
  expect((await lines()).map((l) => l.key)).toEqual(["repos:other/lib"]);
  await w.db.owner.tx((tx) => tx.query("update core.tasks set tools = null where workspace_id = $1 and id = $2", [w.ws, w.task]));
  // The owner adds it to the list: the next ask works, and the line goes.
  scope = ["acme/app", "other/lib"];
  expect((await ask("other/lib")).status).toBe(200);
  expect(await lines()).toEqual([]);
});

test("a repo that leaves the scope while its token is minting releases no credential", async () => {
  // The allowlist drops acme/other while GitHub is minting for it: the check before the mint passes, the one after it
  // must read the new scope. [R:core.box-no-credentials]
  let scope = ["acme/app", "acme/other"];
  let minted = 0;
  const fake: CodeHost = {
    reach: async () => true, reachable: async () => true, as: async () => ({ token: "", as: "app" }),
    defaultBranch: async () => "main",
    token: async (repo) => {
      minted++;
      // The owner's save commits while the mint is in flight.
      scope = ["acme/app"];
      return { token: `ghs_${repo.replace("/", "_")}`, expiresAt: new Date("2030-01-01T00:00:00Z") };
    },
    remote: (r) => r,
    openPulls: async () => [],
  };
  const w = await world({ codeHost: codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gt-"))), github: fake }), listed: (repo) => scope.includes(repo), spec: { also: ["acme/other"] } });
  const r = await w.post("/git-token", { repo: "acme/other" }, w.headers());
  expect(r.status).toBe(403);
  expect(await r.text()).not.toContain("ghs_");
  expect(minted).toBe(1);
});

test("a run's GitHub token is refused as legacy refused it: autonomy off, a third-party module's agent, a recipe-scoped run", async () => {
  const fake: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "t0k", as: "app" }), defaultBranch: async () => "main", token: async (repo) => ({ token: `ghs_${repo}`, expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => r, openPulls: async () => [] };
  const w = await world({ codeHost: codeHostFor({ local: localCodeHost(mkdtempSync(join(tmpdir(), "p6b-gt-"))), github: fake }), listed: () => true });
  const ask = async () => (await w.post("/git-token", { repo: "acme/app" }, w.headers())).status;
  expect(await ask()).toBe(200);
  // Autonomy is read from its row, in the gate's own transaction, not a view a save may not have reached yet.
  await w.db.owner.tx((tx) => tx.query("insert into core.settings (workspace_id, key, value) values ($1, 'autonomy', '\"off\"'::jsonb) on conflict (workspace_id, key) do update set value = excluded.value", [w.ws]));
  expect(await ask()).toBe(403);
  await w.db.owner.tx((tx) => tx.query("update core.settings set value = '\"tier0\"'::jsonb where workspace_id = $1 and key = 'autonomy'", [w.ws]));
  expect(await ask()).toBe(200);
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'strange', 'third-party', 'd', 'loaded')", [w.ws]);
    await tx.query("update core.agents set module = 'strange' where workspace_id = $1 and id = $2", [w.ws, w.agent]);
  });
  expect(await ask()).toBe(403);
  await w.db.owner.tx((tx) => tx.query("update core.agents set module = null where workspace_id = $1 and id = $2", [w.ws, w.agent]));
  expect(await ask()).toBe(200);
  await w.db.owner.tx((tx) => tx.query("update core.tasks set tools = array['gh.pr_read'] where workspace_id = $1 and id = $2", [w.ws, w.task]));
  expect(await ask()).toBe(403);
  await w.db.owner.tx((tx) => tx.query("update core.tasks set tools = null where workspace_id = $1 and id = $2", [w.ws, w.task]));
  expect(await ask()).toBe(200);
  await w.db.owner.tx((tx) => tx.query("insert into core.inputs (workspace_id, agent_id, task_id, revision, key, sender, authority, body, tools) values ($1, $2, $3, 1, 'scoped', '{\"kind\":\"system\"}', 'owner', '{\"kind\":\"comment\"}', array['gh.pr_read'])", [w.ws, w.agent, w.task]));
  expect(await ask()).toBe(403);
});

test("a mark that lands during a read withholds its result", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let started = () => {};
  const inRead = new Promise<void>((r) => (started = r));
  const w = await world({ reads: async () => (started(), await held, "SECRET-DATA") });
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'gh', 'pr_read', 'read')", [w.ws]);
    await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'gh', 'pr_read')", [w.ws, w.agent]);
  });
  const client = await w.mcp();
  const call = client.callTool({ name: "gh__pr_read", arguments: {} });
  await inRead;
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  release();
  const r = await call;
  expect(r.isError).toBe(true);
  expect(JSON.stringify(r.content)).not.toContain("SECRET-DATA");
});

test("read tools only, and none when untrusted", async () => {
  const w = await world({ reads: (_r, c) => ({ read: c.tool }) });
  await w.db.owner.tx(async (tx) => {
    for (const [conn, tool, access] of [["gh", "pr_read", "read"], ["gh", "pr_comment", "write"], ["core", "code_session", "write"], ["code", "push", "write"], ["core", "task_get", "read"]] as const) {
      await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, $2, $3, $4)", [w.ws, conn, tool, access]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4)", [w.ws, w.agent, conn, tool]);
    }
  });
  await w.db.owner.tx((tx) => tx.query("update core.tools set fenced = true where tool = 'pr_read'"));
  const client = await w.mcp();
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["gh__pr_read"]);
  const ok = await client.callTool({ name: "gh__pr_read", arguments: { n: 1 } });
  expect(ok.isError).toBeFalsy();
  // A fenced tool's result reads to the harness as it would to the agent: marked as data.
  expect(JSON.stringify(ok.content)).toContain("pr_read");
  expect(JSON.stringify(ok.content)).toContain("<untrusted-data");
  // The call acts as the attempt that holds the work item now.
  expect(w.reads[0]?.ref.attempt).toBe(AttemptId.parse("run-1"));
  for (const name of ["gh__pr_comment", "core__code_session", "code__push"]) {
    const r = await client.callTool({ name, arguments: {} });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("unknown tool");
  }
  expect(w.reads).toHaveLength(1);
  // A successor not yet claimed: the harness retries.
  await w.db.owner.tx(async (tx) => {
    await tx.query("update core.pending set live_run = 'run-2'");
    await tx.query("update core.attempts set state = 'superseded'");
  });
  const between = await fetch(`${w.http.url}/sandbox/mcp`, { method: "POST", headers: { ...w.headers(), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  expect(between.status).toBe(503);
  // An untrusted session gets no tools at all.
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set untrusted = true"));
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, 'run-2', $2, $3, 's2', 'w1', 'owner', 1)", [w.ws, w.agent, w.task]);
  });
  expect((await (await w.mcp()).listTools()).tools).toEqual([]);
});

test("the App's token is narrowed to one repo and cached", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const calls: { method: string; path: string; body: unknown; auth: string }[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    calls.push({ method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined, auth });
    if (url.pathname === "/repos/acme/app/installation") return Response.json({ id: 7, permissions: { contents: "read", pull_requests: "read", metadata: "read" } });
    if (url.pathname === "/repos/acme/none/installation") return Response.json({}, { status: 404 });
    if (url.pathname === "/app/installations/7/access_tokens") return Response.json({ token: `ghs_${calls.length}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    if (url.pathname === "/graphql") {
      const ref = (JSON.parse(String(init?.body)) as { variables: { ref: string } }).variables.ref;
      if (ref === "refs/heads/broken") return Response.json({ data: null, errors: [{ message: "x" }] });
      if (ref === "refs/heads/hidden") return Response.json({ data: { repository: null } });
      return Response.json({ data: { repository: { ref: ref === "refs/heads/topic" ? { associatedPullRequests: { nodes: [{ number: 12, baseRepository: { nameWithOwner: "upstream/app" } }] } } : null } } });
    }
    return Response.json({}, { status: 500 });
  };
  const gh = githubCodeHost((n) => (n === "github-app/app_id" ? "123" : n === "github-app/key.pem" ? pem : undefined), { fetchImpl: Object.assign(fetchImpl, { preconnect: () => {} }), api: "https://api.test" });
  expect(await gh.reach("acme/app")).toBe(true);
  expect(await gh.reach("acme/none")).toBe(false);
  const t1 = await gh.token("acme/app", "read");
  const t2 = await gh.token("acme/app", "read");
  expect(t2.token).toBe(t1.token);
  const minted = calls.filter((c) => c.path.endsWith("/access_tokens"));
  expect(minted).toHaveLength(1);
  expect(minted[0]?.body).toEqual({ repositories: ["app"], permissions: { contents: "read" } });
  // The JWT is the App's, signed RS256 with its key.
  const [h, p, s] = (minted[0]?.auth.slice("Bearer ".length) ?? "").split(".");
  expect(JSON.parse(Buffer.from(p ?? "", "base64url").toString())).toMatchObject({ iss: "123" });
  expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, s ?? "", "base64url")).toBe(true);
  await expect(gh.token("../x", "read")).rejects.toThrow("not a repository");
  // A branch's open PRs come from its head-ref association, into any repo of the network; an unreadable answer throws.
  expect(await gh.openPulls("acme/app", "topic")).toEqual([{ number: 12, repo: "upstream/app" }]);
  expect(await gh.openPulls("acme/app", "fresh")).toEqual([]);
  await expect(gh.openPulls("acme/app", "broken")).rejects.toThrow("could not list");
  await expect(gh.openPulls("acme/app", "hidden")).rejects.toThrow("could not be checked");
});

test("a box op asks as the attempt that holds the session, never for an untrusted or ended one", async () => {
  const w = await world();
  const r = await w.post("/v1/jobtools/module/design/login", { app: "acme", agent: "someone-else", task: "another-task" });
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  // The caller is the kernel's record of the attempt, whatever the body names.
  // The session's own record goes with it: its box, its repo, and whether it started at its default branch's head.
  expect(w.asked).toEqual([{ ref: w.ref, module: "design", op: "login", body: { app: "acme", agent: "someone-else", task: "another-task" }, session: { sandbox: w.sbx, gen: 1, repos: ["acme/app"], defaultBase: true } }]);
  expect((await w.post("/v1/jobtools/module/Design/login", {})).status).toBe(404);
  // Without the launcher's key, with another token, untrusted, or once the work item has no live attempt: nothing is asked.
  expect((await w.post("/v1/jobtools/module/design/login", {}, { authorization: `Bearer ${w.token}` })).status).toBe(403);
  expect((await w.post("/v1/jobtools/module/design/login", {}, w.headers(w.id.mintSandboxToken(w.sbx, 2)))).status).toBe(410);
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await w.post("/v1/jobtools/module/design/login", {})).status).toBe(403);
  await w.db.owner.tx((tx) => tx.query("delete from core.code_untrusted"));
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set state = 'exited'"));
  expect((await w.post("/v1/jobtools/module/design/login", {})).status).toBe(410);
  expect(w.asked).toHaveLength(1);
  // A session marked untrusted while the module answered gets nothing of the answer.
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set state = 'running'"));
  const marked = await w.post("/v1/jobtools/module/design/mark", {});
  expect(marked.status).toBe(403);
  expect(await marked.text()).toBe("forbidden");
});

test("an agent run's own computer asks box ops as a coding session does: its named repos, brought at their default branch", async () => {
  const w = await world({ agent: { repos: ["acme/app", "acme/docs"] } });
  const r = await w.post("/v1/jobtools/module/design/app-session", { app: "acme" });
  expect(r.status).toBe(200);
  expect(w.asked).toEqual([{ ref: w.ref, module: "design", op: "app-session", body: { app: "acme" }, session: { sandbox: w.sbx, gen: 1, repos: ["acme/app", "acme/docs"], defaultBase: true } }]);
  // A later box on the same workspace (or a relaunched generation) holds whatever earlier runs checked out: not the default base.
  await w.db.owner.tx((tx) => tx.query("insert into core.sandboxes (workspace_id, id, kind, work_item, state, spec, deadline_at, volume, created_at) select workspace_id, 'sbx_00000000000000000000000a', kind, work_item, 'collected', spec, deadline_at, volume, created_at - interval '1 hour' from core.sandboxes where id = $1", [w.sbx]));
  expect((await w.post("/v1/jobtools/module/design/app-session", { app: "acme" })).status).toBe(200);
  expect(w.asked.at(-1)?.session).toMatchObject({ defaultBase: false });
  // Never from an untrusted run.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await w.post("/v1/jobtools/module/design/app-session", { app: "acme" })).status).toBe(403);
  expect(w.asked).toHaveLength(2);
});

test("an agent run on the ChatGPT plan calls the Codex backend through the gateway, priced on the plan's list and billed to its envelope", async () => {
  const sent: Record<string, unknown>[] = [];
  const done = { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 10, output_tokens: 2 } } };
  const w = await world({
    agent: {},
    provider: "chatgpt",
    chatgpt: (body) => (sent.push(body), new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\ndata: ${JSON.stringify(done)}\n\n`, { headers: { "content-type": "text/event-stream" } })),
  });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, provider: { order: ["x"] }, tools: [{ type: "web_search" }], max_output_tokens: 10 });
  expect(r.status).toBe(200);
  expect(await r.text()).toContain("response.completed");
  // The plan's provider gets the call: no OpenRouter routing or ZDR field, the search as Codex sent it; OpenRouter gets nothing.
  expect(sent).toHaveLength(1);
  expect(sent[0]?.["provider"]).toBeUndefined();
  expect(sent[0]?.["tools"]).toEqual([{ type: "web_search" }]);
  // The backend takes no output bound, so the call holds the model's whole ceiling whatever the harness asked.
  expect(sent[0]?.["max_output_tokens"]).toBe(PRICE.output);
  expect(w.or.requests).toHaveLength(0);
  // Settled from its usage at the plan's estimate.
  await until("settled", async () => (await w.children())[0]?.status === "settled");
  expect((await w.children())[0]?.cost).toBeCloseTo((10 * 3 + 2 * PRICE.out) / 1e6, 9);
  // The plan serves the Responses API only, and a model it doesn't list is refused.
  expect((await w.post("/api/v1/chat/completions", { model: MODEL, messages: [] })).status).toBe(400);
  expect((await w.post("/api/v1/responses", { model: "other/model", input: "a" })).status).toBe(400);
  // A coding session on the plan's provider gets no model calls here.
  const code = await world({ provider: "chatgpt", chatgpt: () => new Response("{}") });
  expect((await code.post("/api/v1/responses", { model: MODEL, input: "a" })).status).toBe(403);
});

// Legacy's gateway served a plan's box calls through the plan's adapter: an agent's Claude Code run calls Anthropic itself, and
// its box tools (self-review) call the review models on the plan.
test("an agent run on the Claude plan calls its box tools' models on the plan, billed to its envelope; a coding session there calls none", async () => {
  const sent: Record<string, unknown>[] = [];
  const done = { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 10, output_tokens: 2 } } };
  const w = await world({ agent: {}, provider: "claude", claude: (body) => (sent.push(body), new Response(`data: ${JSON.stringify(done)}\n\n`, { headers: { "content-type": "text/event-stream" } })) });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(r.status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.["provider"]).toBeUndefined();
  expect(w.or.requests).toHaveLength(0);
  await until("settled", async () => (await w.children())[0]?.status === "settled");
  expect((await w.children())[0]?.cost).toBeCloseTo((10 * 2 + 2 * PRICE.out) / 1e6, 9);
  const code = await world({ provider: "claude", spec: { harness: "claude", model: "sonnet", plan: { budgetUsd: 5 } }, claude: () => new Response("{}") });
  expect((await code.post("/api/v1/responses", { model: MODEL, input: "a" })).status).toBe(403);
  // A review model the plan doesn't list (an OpenRouter id) goes to OpenRouter, under the same envelope.
  const mixed = await world({ agent: {}, provider: "claude", price: (m) => (m === "other/model" ? PRICE : "unlisted"), claude: () => new Response("{}") });
  await mixed.db.owner.tx((tx) => tx.query("update core.sandboxes set spec = jsonb_set(spec, '{models}', $1::jsonb)", [JSON.stringify([MODEL, "other/model"])]));
  mixed.or.reply({ status: 200, body: JSON.stringify({ id: "gen-c1", object: "response", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } }), headers: { "content-type": "application/json" } });
  expect((await mixed.post("/api/v1/responses", { model: "other/model", input: "a" })).status).toBe(200);
  expect(mixed.or.requests).toHaveLength(1);
  // A task that now holds outside code makes no more calls on the plan.
  await mixed.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) select workspace_id, task_id, 'fork' from core.sandboxes"));
  expect((await mixed.post("/api/v1/responses", { model: MODEL, input: "a" })).status).toBe(403);
});

test("a revoked web.search grant turns an agent box's hosted search off on its next call", async () => {
  const w = await world({ agent: {} });
  w.or.reply({ status: 200, body: JSON.stringify({ id: "gen-w2", object: "response", usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } }), headers: { "content-type": "application/json" } });
  expect((await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "web_search" }] })).status).toBe(200);
  await w.db.owner.tx((tx) => tx.query("delete from core.grants where connection = 'web'"));
  expect((await w.post("/api/v1/responses", { model: MODEL, input: "a", tools: [{ type: "web_search" }] })).status).toBe(403);
});

test("a provider's plan limit pauses an agent run: the box is told not to retry and its run state says when it resets", async () => {
  const limit = JSON.stringify({ error: { code: "usage_limit_reached", resets_at: 2_000_000_000 } });
  const w = await world({ agent: {}, provider: "chatgpt", chatgpt: () => new Response(limit, { status: 429, headers: { "content-type": "application/json" } }) });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(r.status).toBe(400);
  expect(((await r.json()) as { error: { type: string } }).error.type).toBe("provider_paused");
  const state = (await w.db.store.pool.query("select run_state from core.sandboxes where id = $1", [w.sbx])).rows[0]?.run_state;
  expect(state).toMatchObject({ paused: { kind: "quota", message: expect.any(String) } });
  // A limit the plan reports inside a 200 stream pauses the run too; the event itself goes on and ends the turn.
  await w.db.owner.tx((tx) => tx.query("update core.sandboxes set run_state = null"));
  const failed = { type: "response.failed", response: { id: "resp_f", error: { code: "usage_limit_reached", message: "limit" } } };
  const s2 = await world({ agent: {}, provider: "chatgpt", chatgpt: () => new Response(`data: ${JSON.stringify(failed)}\n\n`, { headers: { "content-type": "text/event-stream" } }) });
  const r2 = await s2.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(await r2.text()).toContain("response.failed");
  const state2 = (await s2.db.store.pool.query("select run_state from core.sandboxes where id = $1", [s2.sbx])).rows[0]?.run_state;
  expect(state2).toMatchObject({ paused: { kind: "quota" } });
});

test("an agent run's streamed text reaches the live preview as the attempt that holds it; a coding session's never does", async () => {
  const got: { ref: AttemptRef; delta: string }[] = [];
  const w = await world({ agent: {}, stream: (ref, delta) => void got.push({ ref, delta }) });
  expect((await w.post("/stream", { text: "Checking the deploy" })).status).toBe(204);
  expect(got).toEqual([{ ref: w.ref, delta: "Checking the deploy" }]);
  expect((await w.post("/stream", { nope: 1 })).status).toBe(400);
  const code = await world({ stream: (ref, delta) => void got.push({ ref, delta }) });
  expect((await code.post("/stream", { text: "x" })).status).toBe(403);
  expect(got).toHaveLength(1);
});

test("a box's app session browses its app read-only through the gate, as the attempt's agent, while every check holds", async () => {
  const w = await world();
  // A stand-in gate: it asks the kernel about the session's token on every request, as the real one does (/v1/gate/app-session).
  const seen: { method: string; url: string; host: string | null; token: string | null; cookie: string | null; identity?: string }[] = [];
  const gate = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      if (req.headers.get("x-aidenhq-gate") !== "gate-secret") return new Response("unauthorized", { status: 401 });
      const token = req.headers.get("x-aidenhq-app-session");
      const host = req.headers.get("host");
      const s = token && host ? await w.sessions.check(token, host.replace(/\.app-session\.internal$/, "")) : undefined;
      seen.push({ method: req.method, url: new URL(req.url).pathname + new URL(req.url).search, host, token, cookie: req.headers.get("cookie"), ...(s ? { identity: s.identity } : {}) });
      if (!s) return new Response("unauthorized", { status: 401 });
      const h = new Headers({ "content-type": "text/html", "x-aidenhq-identity": s.identity });
      h.append("set-cookie", "theme=dark; Path=/");
      h.append("set-cookie", "aidenhq-app-session=forged; Path=/");
      return new Response("<h1>roadmap</h1>", { headers: h });
    },
  });
  w.gate.url = `http://127.0.0.1:${gate.port}`;
  try {
    let recheck = true;
    let rechecks = 0;
    const allowed = async () => (rechecks++, recheck);
    await w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'apps-platform', 'official', 'd', 'loaded', true)", [w.ws]);
      await tx.query("insert into core.apps (workspace_id, name, module, owner, decl, address) values ($1, 'roadmap', 'apps-platform', 'a', '{}', '10.232.0.2:8080')", [w.ws]);
      await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'code', 'code_session', 'write'), ($1, 'apps', 'app_view', 'read')", [w.ws]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'code_session'), ($1, $2, 'apps', 'app_view')", [w.ws, w.agent]);
    });
    const q = w.db.store.pool.query.bind(w.db.store.pool);
    const m = await w.sessions.mint(q, w.ref, { sandbox: w.sbx, gen: 1 }, "roadmap", allowed);
    if (!("cookie" in m)) throw new Error(m.refused);
    expect(m.cookie.name).toBe("aidenhq-app-session");
    expect(await w.sessions.mint(q, w.ref, { sandbox: w.sbx, gen: 1 }, "nope", allowed)).toEqual({ refused: "no enabled app nope" });
    const get = (path: string, h: Record<string, string> = {}, method = "GET") =>
      fetch(`${w.http.url}/sandbox/app-session/${path}`, { method, headers: { [LAUNCHER_HEADER]: LAUNCHER_KEY, cookie: `theme=light; aidenhq-app-session=${m.cookie.value}; better-auth.session_token=board`, "x-aidenhq-app-session": "forged", ...h } });

    const r = await get("roadmap/plans?week=2");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("<h1>roadmap</h1>");
    // The app's own cookie comes back; neither a cookie named like an AidenHQ credential nor the identity header ever does.
    expect(r.headers.getSetCookie()).toEqual(["theme=dark; Path=/"]);
    expect(r.headers.get("x-aidenhq-identity")).toBeNull();
    // Never cached: each load meets the per-request check.
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(seen[0]).toMatchObject({ method: "GET", url: "/plans?week=2", host: "roadmap.app-session.internal", token: m.cookie.value, cookie: "theme=light" });
    // The kernel's own read-only member identity, as the attempt's agent: the box never holds it.
    const claims = JSON.parse(Buffer.from((seen[0]?.identity ?? "").split(".")[1] ?? "", "base64url").toString());
    expect(claims).toMatchObject({ iss: "aidenhq-apps", aud: "roadmap", sub: "agent:a", kind: "agent", role: "member", methods: ["GET", "HEAD"], idp: "aidenhq-apps" });
    expect(await w.sessions.check(m.cookie.value, "roadmap")).toMatchObject({ origin: "http://roadmap.app-session.localhost:8200" });
    expect((await get("roadmap", {}, "HEAD")).status).toBe(200);

    // Only the launcher sends it; a write, another app's host, or no session is refused before the gate sees anything.
    const n = seen.length;
    expect((await fetch(`${w.http.url}/sandbox/app-session/roadmap/`, { headers: { cookie: `aidenhq-app-session=${m.cookie.value}` } })).status).toBe(403);
    expect(await w.sessions.relay(new Request("http://k/x", { method: "POST", headers: { cookie: `aidenhq-app-session=${m.cookie.value}` } }), "roadmap", "x")).toHaveProperty("status", 405);
    const other = await get("notes/");
    expect([other.status, await other.text()]).toEqual([401, "sign in first\n"]);
    const none = await get("roadmap/", { cookie: `aidenhq-app-session=ahqb_${"A".repeat(43)}` });
    expect([none.status, await none.text()]).toEqual([401, "sign in first\n"]);
    expect(seen).toHaveLength(n);

    // Each way a session ends signs it out for good: the attempt's app_view grant revoked, the module's word withdrawn, the
    // session marked untrusted, the box's work item held by another attempt.
    const ends: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["grant", () => w.db.owner.tx((tx) => tx.query("delete from core.grants where tool = 'app_view'")), () => w.db.owner.tx((tx) => tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'apps', 'app_view')", [w.ws, w.agent]))],
      ["module", async () => ((recheck = false), w.db.owner.tx((tx) => tx.query("select 1"))), async () => (recheck = true)],
      ["untrusted", () => w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task])), () => w.db.owner.tx((tx) => tx.query("delete from core.code_untrusted"))],
    ];
    for (const [why, end, undo] of ends) {
      // The module is asked again only after half a minute: a session minted just now is asked again at once when it ends.
      const s = await w.sessions.mint(q, w.ref, { sandbox: w.sbx, gen: 1 }, "roadmap", why === "module" ? async () => false : allowed);
      if (!("cookie" in s)) throw new Error(s.refused);
      expect([why, (await get("roadmap/", { cookie: `aidenhq-app-session=${s.cookie.value}` })).status]).toEqual([why, 200]);
      await end();
      if (why === "module") {
        expect(await w.sessions.check(s.cookie.value, "roadmap")).toBeDefined(); // within its half minute
        w.clock.skew += 31_000;
      }
      expect([why, (await get("roadmap/", { cookie: `aidenhq-app-session=${s.cookie.value}` })).status]).toEqual([why, 401]);
      await undo();
      expect([why, (await get("roadmap/", { cookie: `aidenhq-app-session=${s.cookie.value}` })).status]).toEqual([why, 401]);
    }
    await w.db.owner.tx((tx) => tx.query("update core.sandboxes set state = 'exited'"));
    expect((await get("roadmap/")).status).toBe(401);
  } finally {
    await gate.stop(true);
  }
});

test("an agent box's MCP is its run's: every tool it offers, as the item's owner, one call at a time", async () => {
  const order: string[] = [];
  const as: string[] = [];
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const tools = [
    { name: "core__task_get", description: "read a task", inputSchema: { type: "object" }, ack: false },
    { name: "gh__pr_comment", description: "comment", inputSchema: { type: "object" }, ack: false },
    { name: "core__task_comment", description: "comment on a task", inputSchema: { type: "object" }, ack: true },
  ];
  const calls: AgentCalls = {
    tools: async (c) => (c.untrusted ? tools.filter((t) => t.name.startsWith("core__")) : tools),
    listed: async () => {}, released: async () => {},
    offers: async (c, name) => (c.untrusted ? tools.filter((t) => t.name.startsWith("core__")) : tools).some((t) => t.name === name),
    async call(c, name, args) {
      as.push(`${c.ref.attempt} ${c.item}${c.untrusted ? " untrusted" : ""}`);
      order.push(`start ${name}`);
      if (name === "gh__pr_comment") await held;
      order.push(`end ${name}`);
      return { text: `did ${name} ${JSON.stringify(args)}`, isError: false };
    },
  };
  const w = await world({ agentCalls: calls, agent: {} });
  const client = await w.mcp();
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["core__task_get", "gh__pr_comment", "core__task_comment"]);
  // A call asked while another runs waits for it.
  const a = client.callTool({ name: "gh__pr_comment", arguments: { body: "x" } });
  await until("the first call starts", async () => order.length === 1);
  const b = client.callTool({ name: "core__task_get", arguments: {} });
  await Bun.sleep(200);
  expect(order).toEqual(["start gh__pr_comment"]);
  // Marked untrusted while the second call waits: it starts as an untrusted run's call.
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  release();
  const [ra, rb] = await Promise.all([a, b]);
  expect(order).toEqual(["start gh__pr_comment", "end gh__pr_comment", "start core__task_get", "end core__task_get"]);
  // A connection's write result ran while the mark landed: withheld like a read's.
  expect(ra.isError).toBe(true);
  expect(JSON.stringify(ra.content)).not.toContain("did gh__pr_comment");
  // The core's acknowledgement of its own write is released whatever happened since.
  expect(JSON.stringify((await client.callTool({ name: "core__task_comment", arguments: {} })).content)).toContain("did core__task_comment");
  expect(rb.isError).toBeFalsy();
  // Each call acts as the attempt that holds the box's work item now, as its token resolves when the call starts.
  expect(as).toEqual(["run-1 w1", "run-1 w1 untrusted", "run-1 w1 untrusted"]);
  // A task marked untrusted: only what an untrusted run is offered is listed.
  expect((await (await w.mcp()).listTools()).tools.map((t) => t.name)).toEqual(["core__task_get", "core__task_comment"]);
  // A successor not yet claimed: the harness retries.
  await w.db.owner.tx(async (tx) => {
    await tx.query("update core.pending set live_run = 'run-2'");
    await tx.query("update core.attempts set state = 'superseded'");
  });
  const between = await fetch(`${w.http.url}/sandbox/mcp`, { method: "POST", headers: { ...w.headers(), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  expect(between.status).toBe(503);
});

test("a mark that lands during an agent run's call withholds a connection tool's result", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let started = () => {};
  const inCall = new Promise<void>((r) => (started = r));
  const w = await world({
    agent: {},
    agentCalls: {
      tools: async (c) => (c.untrusted ? [] : [{ name: "gh__pr_read", description: "", inputSchema: {}, ack: false }]),
      listed: async () => {}, released: async () => {},
      offers: async (c, name) => !c.untrusted && name === "gh__pr_read",
      call: async () => (started(), await held, { text: "SECRET-DATA", isError: false }),
    },
  });
  const client = await w.mcp();
  const call = client.callTool({ name: "gh__pr_read", arguments: {} });
  await inCall;
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  release();
  const r = await call;
  expect(r.isError).toBe(true);
  expect(JSON.stringify(r.content)).not.toContain("SECRET-DATA");
});

test("an agent box whose attempt does not wait on it is told to ask again", async () => {
  const w = await world({ agent: {}, agentCalls: { tools: async () => undefined, listed: async () => {}, released: async () => {}, offers: async () => false, call: async () => ({ text: "", isError: true }) } });
  const r = await fetch(`${w.http.url}/sandbox/mcp`, { method: "POST", headers: { ...w.headers(), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  expect(r.status).toBe(503);
});

test("a coding session's box is never served as an agent run", async () => {
  let asked = 0;
  const w = await world({ agentCalls: { tools: async () => (asked++, []), listed: async () => {}, released: async () => {}, offers: async () => false, call: async () => (asked++, { text: "", isError: false }) } });
  await (await w.mcp()).listTools();
  expect(asked).toBe(0);
});

test("an agent run's `aidenhq publish` uploads its branch through the box listener, then calls its code.publish (reviewed when asked)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-publish-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  await makeRepo(join(dir, "acme", "app.git"), 1);
  await makeRepo(join(dir, "acme", "secret.git"), 1);
  const fake: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "t0k", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "t0k", expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] };
  const called: { name: string; args: unknown }[] = [];
  const tools = ["code__publish", "code__publish_reviewed"].map((name) => ({ name, description: name, inputSchema: { type: "object" }, ack: false }));
  const agentCalls: AgentCalls = {
    tools: async () => tools,
    listed: async () => {}, released: async () => {},
    offers: async (_c, name) => tools.some((t) => t.name === name),
    call: async (_c, name, args) => (called.push({ name, args }), name === "code__publish" ? { text: "error: needs_review:\nthis push needs review", isError: true } : { text: "{\"repo\":\"acme/app\"}", isError: false }),
  };
  const w = await world({ agent: { repos: ["acme/app"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), agentCalls, listed: (r) => r === "acme/app" });
  const grant = (tool: string) =>
    w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'code', $2, 'write') on conflict do nothing", [w.ws, tool]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', $3)", [w.ws, w.agent, tool]);
    });
  // The launcher's box listener in front of the kernel, as the computer reaches it.
  const fwd = boxServer({ kernelUrl: w.http.url, key: LAUNCHER_KEY });
  await new Promise<void>((r) => fwd.listen(0, "127.0.0.1", r));
  cleanup.push(() => void fwd.close());
  const gateway = `http://127.0.0.1:${(fwd.address() as AddressInfo).port}`;
  // The run's workspace: the clone the runner brought, a commit on a branch.
  const ws = join(dir, "workspace");
  await sh(dir, "git", "clone", "-q", join(dir, "acme", "app.git"), join(ws, "app"));
  await sh(join(ws, "app"), "git", "remote", "set-url", "origin", "aidenhq://acme/app");
  await sh(join(ws, "app"), "git", "checkout", "-q", "-b", "agent/1/fix");
  await Bun.write(join(ws, "app", "fix.txt"), "fixed\n");
  await sh(join(ws, "app"), "git", "add", "-A");
  await sh(join(ws, "app"), "git", "commit", "-q", "-m", "fix");
  const sha = await sh(join(ws, "app"), "git", "rev-parse", "HEAD");
  // The record self-review.ts leaves beside the clone's git data for a branch's head: `aidenhq publish` takes only a head with one.
  const reviewed = (dir: string, branch: string, head: string) => Bun.write(join(dir, ".git", `self-review-${createHash("sha256").update(branch).digest("hex")}.json`), JSON.stringify({ base: head, head, open: 0, runs: 1 }));
  // Run alongside the kernel in this process, so never a blocking spawn.
  const cli = async (repo: string, branch: string, verb = "publish") => {
    const p = Bun.spawn(["sh", join(import.meta.dir, "../../image/bin/aidenhq"), verb, repo, branch], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", AIDENHQ_SANDBOX_TOKEN: w.token, AIDENHQ_GATEWAY_URL: gateway, AIDENHQ_WORKSPACE: ws },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };

  // A head no self-review ran on is not sent: exit 2, nothing uploaded and no call made, until the record names exactly that head.
  const unreviewed = await cli("acme/app", "agent/1/fix");
  expect(unreviewed.code).toBe(2);
  expect(unreviewed.err).toContain(`acme/app agent/1/fix at ${sha.slice(0, 12)} has no self-review`);
  expect(unreviewed.err).toContain("nothing was published");
  expect(called).toEqual([]);
  await reviewed(join(ws, "app"), "agent/1/fix", "0".repeat(40));
  expect((await cli("acme/app", "agent/1/fix")).code).toBe(2);
  await reviewed(join(ws, "app"), "agent/1/fix", sha);
  // An agent that may not publish code stages nothing.
  const refused = await cli("acme/app", "agent/1/fix");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("may not publish code");
  await grant("publish");
  const r = await cli("acme/app", "agent/1/fix");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toContain(`acme/app agent/1/fix at ${sha.slice(0, 12)}`);
  // The branch is on the code host now: the clone's origin/<branch> says so (self-review reads it to tell a push onto an open PR).
  expect(await sh(join(ws, "app"), "git", "rev-parse", "refs/remotes/origin/agent/1/fix")).toBe(sha);
  // The push needs review: the command asks code.publish, then code.publish_reviewed, for the repo and branch it uploaded.
  expect(called).toEqual([
    { name: "code__publish", args: { repo: "acme/app", branch: "agent/1/fix", head: sha } },
    { name: "code__publish_reviewed", args: { repo: "acme/app", branch: "agent/1/fix", head: sha } },
  ]);
  // Staged in the kernel's cache under this run and branch: what code.publish pushes.
  expect(await sh(dir, "git", "--git-dir", join(w.dir, "git", "acme", "app.git"), "rev-parse", stagedRef(w.sbx, "agent/1/fix"))).toBe(sha);

  // A repo outside the scope takes no upload, and no call is made.
  await sh(dir, "git", "clone", "-q", join(dir, "acme", "secret.git"), join(ws, "secret"));
  await sh(join(ws, "secret"), "git", "remote", "set-url", "origin", "aidenhq://acme/secret");
  await sh(join(ws, "secret"), "git", "commit", "-q", "--allow-empty", "-m", "x");
  await reviewed(join(ws, "secret"), "main", await sh(join(ws, "secret"), "git", "rev-parse", "HEAD"));
  const out = await cli("acme/secret", "main");
  expect(out.code).toBe(1);
  expect(out.err).toContain("acme/secret is not one of the repositories agents work on");
  // Nor does an untrusted run, nor a bundle that isn't one commit of the repo.
  const post = (body: BodyInit, t = w.token) => fetch(`${w.http.url}/sandbox/git/acme/app/publish?branch=agent/1/fix`, { method: "POST", headers: w.headers(t), body });
  expect((await post("not a bundle")).status).toBe(422);
  await w.db.owner.tx((tx) => tx.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [w.ws, w.task]));
  expect((await post("not a bundle")).status).toBe(403);
  expect(called).toHaveLength(2);
});

test("an agent run's `aidenhq clone` makes or refreshes a clone from the kernel's bundle, and `ship checkout` puts a PR's head on ship-pr-<n>", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-clone-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const [first] = await makeRepo(join(dir, "acme", "app.git"), 1);
  if (!first) throw new Error("no commit made");
  await makeRepo(join(dir, "acme", "secret.git"), 1);
  const fake: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "t0k", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "t0k", expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] };
  const w = await world({ agent: { repos: ["acme/app"] }, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), listed: (r) => r === "acme/app" });
  const fwd = boxServer({ kernelUrl: w.http.url, key: LAUNCHER_KEY });
  await new Promise<void>((r) => fwd.listen(0, "127.0.0.1", r));
  cleanup.push(() => void fwd.close());
  const gateway = `http://127.0.0.1:${(fwd.address() as AddressInfo).port}`;
  const ws = join(dir, "workspace");
  await sh(dir, "mkdir", "-p", ws);
  // GitHub's address for the repo is the bare repo here (a PR's head is fetched from github.com with the box's read token).
  const gitconfig = join(dir, "gitconfig");
  await Bun.write(gitconfig, `[url "file://${join(dir, "acme", "app.git")}"]\n\tinsteadOf = https://github.com/acme/app\n`);
  // The box's `gh` answers the PR's head repository: the repo itself, or the fork the test names.
  const bin = join(dir, "bin");
  await sh(dir, "mkdir", "-p", bin);
  await Bun.write(join(bin, "gh"), '#!/bin/sh\nprintf "%s\\tagent/5/fix\\n" "${FAKE_PR_HEAD_REPO:-acme/app}"\n');
  await sh(dir, "chmod", "755", join(bin, "gh"));
  let headRepo = "acme/app";
  const aidenhqIn = async (workspace: string, ...args: string[]) => {
    const p = Bun.spawn(["sh", join(import.meta.dir, "../../image/bin/aidenhq"), ...args], { stdout: "pipe", stderr: "pipe", env: { PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_PR_HEAD_REPO: headRepo, HOME: dir, GIT_CONFIG_GLOBAL: gitconfig, AIDENHQ_SANDBOX_TOKEN: w.token, AIDENHQ_GATEWAY_URL: gateway, AIDENHQ_WORKSPACE: workspace } });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };
  const aidenhq = (...args: string[]) => aidenhqIn(ws, ...args);

  // A folder of the repo's name taken by another repository: the clone goes to <org>--<name>, as the run's start does.
  const crowded = join(dir, "crowded");
  await sh(dir, "mkdir", "-p", join(crowded, "app"));
  await sh(join(crowded, "app"), "git", "init", "-q", "-b", "main");
  expect((await aidenhqIn(crowded, "clone", "acme/app")).out).toContain(`acme/app: cloned into ${join(crowded, "acme--app")}`);
  await sh(dir, "rm", "-rf", join(crowded, "acme--app"));
  expect((await aidenhqIn(crowded, "clone", "acme/app")).out).toContain(`cloned into ${join(crowded, "acme--app")}`);

  // No clone yet: one is made at /workspace/<name>, its origin the kernel's address.
  const made = await aidenhq("clone", "acme/app");
  expect(made.err).toBe("");
  expect(made.out).toContain(`acme/app: cloned into ${join(ws, "app")}`);
  expect(await sh(join(ws, "app"), "git", "config", "--get", "remote.origin.url")).toBe("aidenhq://acme/app");
  expect(await sh(join(ws, "app"), "git", "rev-parse", "refs/remotes/origin/main")).toBe(first);
  // The remote moves on: a refresh brings origin/main, never touching the agent's own branch or files.
  const upstream = mkdtempSync(join(tmpdir(), "p6b-up-"));
  cleanup.push(() => rmSync(upstream, { recursive: true, force: true }));
  await sh(upstream, "git", "clone", "-q", join(dir, "acme", "app.git"), "w");
  const up = join(upstream, "w");
  await Bun.write(join(up, "g.txt"), "g\n");
  await sh(up, "git", "add", "-A");
  await sh(up, "git", "commit", "-q", "-m", "second");
  await sh(up, "git", "push", "-q", "origin", "main");
  const second = await sh(up, "git", "rev-parse", "HEAD");
  await sh(join(ws, "app"), "git", "checkout", "-q", "-b", "mine");
  const refreshed = await aidenhq("clone", "acme/app");
  expect(refreshed.out).toContain(`acme/app: origin/main is at ${second.slice(0, 12)} in ${join(ws, "app")}`);
  expect(await sh(join(ws, "app"), "git", "rev-parse", "refs/remotes/origin/main")).toBe(second);
  expect(await sh(join(ws, "app"), "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe("mine");
  expect((await aidenhq("clone", "--keep", "acme/app")).out).toContain("kept as it is");
  // The full address people paste is the same repository.
  expect((await aidenhq("clone", "--keep", " https://github.com/acme/app.git ")).out).toContain("acme/app: kept as it is");
  const gitlab = await aidenhq("clone", "https://gitlab.com/acme/app");
  expect(gitlab.code).toBe(2);
  expect(gitlab.err).toContain("for example acme/api or https://github.com/acme/api");
  // A repo outside the run's own is refused, and a bad name never reaches the kernel.
  const out = await aidenhq("clone", "acme/secret");
  expect(out.code).toBe(1);
  expect(out.err).toContain("was refused (403)");
  expect((await aidenhq("clone", "not-a-repo")).code).toBe(2);
  // A dot-prefixed repository name is the parser's to accept: the kernel refuses this one as outside the run's scope, never as a bad name.
  const dotted = await aidenhq("clone", "https://github.com/acme/.github");
  expect(dotted.code).toBe(1);
  expect(dotted.err).toContain("the bundle of acme/.github was refused (403)");

  // A PR's head: `refs/pull/5/head` of the repo, fetched with the box's read token and put on ship-pr-5.
  await sh(up, "git", "checkout", "-q", "-b", "pr");
  await Bun.write(join(up, "pr.txt"), "pr\n");
  await sh(up, "git", "add", "-A");
  await sh(up, "git", "commit", "-q", "-m", "pr work");
  const head = await sh(up, "git", "rev-parse", "HEAD");
  await sh(up, "git", "push", "-q", "origin", "HEAD:refs/pull/5/head");
  const link = "https://github.com/acme/app/pull/5";
  expect((await aidenhq("ship", "checkout", link, "b".repeat(40))).err).toContain("is at");
  // A fork's PR is outside code: never checked out in this box. A malformed argument is refused before anything is asked.
  headRepo = "evil/app";
  expect((await aidenhq("ship", "checkout", link, head)).err).toContain("a fork's code is outside code");
  headRepo = "acme/app";
  expect((await aidenhq("ship", "checkout", `${link}\nhttps://github.com/acme/app/pull/6`, head)).code).toBe(2);
  expect((await aidenhq("ship", "checkout", "https://githubxcom/acme/app/pull/5", head)).code).toBe(2);
  expect((await aidenhq("ship", "checkout", link, `${head}\n${head}`)).code).toBe(2);
  // Uncommitted work is never dropped.
  await Bun.write(join(ws, "app", "scratch.txt"), "x\n");
  expect((await aidenhq("ship", "checkout", link, head)).err).toContain("uncommitted changes");
  await sh(join(ws, "app"), "rm", "scratch.txt");
  // An ignored file the PR tracks would be overwritten without a word: refused as well.
  await Bun.write(join(ws, "app", ".git", "info", "exclude"), "pr.txt\n");
  await Bun.write(join(ws, "app", "pr.txt"), "mine\n");
  const clash = await aidenhq("ship", "checkout", link, head);
  expect(clash.code).toBe(2);
  expect(clash.err).toContain("an ignored file the PR tracks (pr.txt)");
  await sh(join(ws, "app"), "rm", "pr.txt");
  const got = await aidenhq("ship", "checkout", link, head);
  expect(got.err).toBe("");
  expect(got.out).toContain(`${link}: ship-pr-5 is checked out at ${head.slice(0, 12)}`);
  expect(await sh(join(ws, "app"), "git", "rev-parse", "HEAD")).toBe(head);
  expect(await sh(join(ws, "app"), "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe("ship-pr-5");
  expect(await sh(join(ws, "app"), "git", "rev-parse", "refs/ship/base/pr-5")).toBe(head);
  // The PR's head branch is recorded too: the fix published from it is the same round to self-review.
  expect(await sh(join(ws, "app"), "git", "config", "--get", "ship.pr-5.branch")).toBe("agent/5/fix");
  // The PR moves on (a head the clone doesn't hold yet): the branch moves with it, no work of the agent's is lost.
  await sh(join(ws, "app"), "git", "checkout", "-q", "mine");
  await Bun.write(join(up, "pr2.txt"), "pr2\n");
  await sh(up, "git", "add", "-A");
  await sh(up, "git", "commit", "-q", "-m", "pr work 2");
  const head2 = await sh(up, "git", "rev-parse", "HEAD");
  await sh(up, "git", "push", "-q", "-f", "origin", "HEAD:refs/pull/5/head");
  expect((await aidenhq("ship", "checkout", link, head2)).out).toContain(`ship-pr-5 is checked out at ${head2.slice(0, 12)}`);
  // Commits on ship-pr-5 the head lacks are kept: a second checkout refuses until they are published from a branch of their own.
  await Bun.write(join(ws, "app", "mine.txt"), "m\n");
  await sh(join(ws, "app"), "git", "add", "-A");
  await sh(join(ws, "app"), "git", "commit", "-q", "-m", "mine");
  await sh(join(ws, "app"), "git", "checkout", "-q", "mine");
  expect((await aidenhq("ship", "checkout", link, head2)).err).toContain("has commits beyond");
  expect((await aidenhq("ship", "checkout", "https://github.com/acme/app/issues/5", head)).code).toBe(2);
}, 60_000);

// An Engineer's self-review runs the gate's models in its box: the run launched through agentRuns is allowed them beside its own,
// billed to its own envelope; a model in neither list is still refused.
test("an agent box's gateway allows the code-review models the module names, billed to the run", async () => {
  const SOL = "openai/gpt-6.2-sol";
  const w = await world({ agent: {}, price: (m) => (m === SOL ? { ...PRICE, id: SOL } : "unlisted") });
  const at = { ws: w.ws, agent: w.agent, task: w.task, attempt: w.ref.attempt, fence: 1, item: "w1", authority: "owner" as const, origKey: "o" } as never;
  const ask = { prompt: "p", fullPrompt: "p", handbook: "", model: MODEL, effort: "high", skills: [], repos: ["acme/app"], notes: [], tools: [], catalog: { all: [], core: [] }, web: false, agentName: "A", provider: "openrouter" as const };
  const runs = agentRuns({ store: w.db.store, limits: async () => limits, launcher: launcherClient({ url: "http://10.0.0.1:8200", key: () => "launcher-key" }), boxUrl: "http://10.0.0.1:8200", now: () => new Date(), reviewModels: async () => [SOL] });
  const launched = await runs.launch(at, ask, "codex:1");
  if ("kind" in launched) throw new Error(launched.why);
  const spec = (await w.db.store.pool.query("select spec, envelope from core.sandboxes where workspace_id = $1 and id = $2", [w.ws, launched.id])).rows[0];
  expect(spec.spec.models).toEqual([MODEL, SOL]);
  // A run that names no repository has no self-review: its list is its own model alone.
  const bare = await runs.launch(at, { ...ask, repos: [] }, "codex:2");
  if ("kind" in bare) throw new Error(bare.why);
  expect((await w.db.store.pool.query("select spec from core.sandboxes where id = $1", [bare.id])).rows[0].spec.models).toEqual([MODEL]);

  const token = w.id.mintSandboxToken(launched.id, 1);
  w.or.reply(sse({ type: "response.created", response: { id: "gen-s1" } }, { type: "response.completed", response: { id: "gen-s1", usage: { input_tokens: 10, output_tokens: 5, cost: 0.01 } } }));
  const ok = await w.post("/api/v1/responses", { model: SOL, input: "review", stream: true }, w.headers(token));
  expect(ok.status).toBe(200);
  expect(await ok.text()).toContain("response.completed");
  expect(w.or.requests[0]?.body["model"]).toBe(SOL);
  const charged = (await w.db.store.pool.query("select count(*)::int as n from core.spend where parent_id = $1 and model = $2", [spec.envelope, SOL])).rows[0];
  expect(charged.n).toBe(1);
  const no = await w.post("/api/v1/responses", { model: "openai/gpt-other", input: "x" }, w.headers(token));
  expect(((await no.json()) as { error: { type: string } }).error.type).toBe("model_not_allowed");
  expect(w.or.requests).toHaveLength(1);
}, 60_000);

test("an agent run's `aidenhq apply` stages the instance repository's branch only for code.apply, and needs no self-review", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p6b-apply-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  await makeRepo(join(dir, "acme", "inst.git"), 1);
  const fake: CodeHost = { reach: async () => true, reachable: async () => true, as: async () => ({ token: "t0k", as: "app" }), defaultBranch: async () => "main", token: async () => ({ token: "t0k", expiresAt: new Date(Date.now() + 3_600_000) }), remote: (r) => join(dir, `${r}.git`), openPulls: async () => [] };
  const called: { name: string; args: unknown }[] = [];
  const agentCalls: AgentCalls = { tools: async () => [], listed: async () => {}, released: async () => {}, offers: async () => false, call: async (_c, name, args) => (called.push({ name, args }), { text: "{\"landed\":true}", isError: false }) };
  // The instance repository is outside every list a publish reaches (`listed`).
  const w = await world({ agent: {}, codeHost: codeHostFor({ local: localCodeHost(dir), github: fake }), agentCalls, listed: () => false, instanceRepo: "acme/inst" });
  const grant = (tool: string) =>
    w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'code', $2, 'write') on conflict do nothing", [w.ws, tool]);
      await tx.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', $3)", [w.ws, w.agent, tool]);
    });
  const fwd = boxServer({ kernelUrl: w.http.url, key: LAUNCHER_KEY });
  await new Promise<void>((r) => fwd.listen(0, "127.0.0.1", r));
  cleanup.push(() => void fwd.close());
  const gateway = `http://127.0.0.1:${(fwd.address() as AddressInfo).port}`;
  const ws = join(dir, "workspace");
  await sh(dir, "git", "clone", "-q", join(dir, "acme", "inst.git"), join(ws, "inst"));
  await sh(join(ws, "inst"), "git", "remote", "set-url", "origin", "aidenhq://acme/inst");
  await sh(join(ws, "inst"), "git", "checkout", "-q", "-b", "fleet/kit");
  await Bun.write(join(ws, "inst", "modules", "kit", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\n");
  await sh(join(ws, "inst"), "git", "add", "-A");
  await sh(join(ws, "inst"), "git", "commit", "-q", "-m", "kit");
  const sha = await sh(join(ws, "inst"), "git", "rev-parse", "HEAD");
  const cli = async (verb: string) => {
    const p = Bun.spawn(["sh", join(import.meta.dir, "../../image/bin/aidenhq"), verb, "acme/inst", "fleet/kit"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", AIDENHQ_SANDBOX_TOKEN: w.token, AIDENHQ_GATEWAY_URL: gateway, AIDENHQ_WORKSPACE: ws },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };
  // Nothing granted: nothing staged. A publish grant never reaches the instance repository.
  expect((await cli("apply")).err).toContain("may not apply to the instance repository");
  await grant("publish");
  expect((await cli("apply")).err).toContain("may not apply to the instance repository");
  expect((await cli("publish")).err).toContain("self-review");
  await grant("apply");
  const r = await cli("apply");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toContain(`acme/inst fleet/kit at ${sha.slice(0, 12)}: {"landed":true}`);
  expect(called).toEqual([{ name: "code__apply", args: { repo: "acme/inst", branch: "fleet/kit", head: sha } }]);
  expect(await sh(dir, "git", "--git-dir", join(w.dir, "git", "acme", "inst.git"), "rev-parse", stagedRef(w.sbx, "fleet/kit"))).toBe(sha);
}, 60_000);

test("a model no upstream serves with the deferral protocol is asked again without it, and never asked again", async () => {
  const OTHER = "openai/gpt-nodefer";
  const w = await world({ spec: { models: [MODEL, OTHER] }, price: (m) => (m === OTHER ? PRICE : "unlisted") });
  const tools = [{ type: "function", name: "exec_command" }];
  w.or.reply({ status: 400, body: JSON.stringify({ error: { code: 400, message: "No endpoint supports deferred tools for this model." } }) }, { events: answer("fine") }, { events: answer("ok") }, { events: answer("ok") });
  expect(await (await w.post("/api/v1/responses", { model: OTHER, input: "a", stream: true, tools })).text()).toContain("fine");
  await (await w.post("/api/v1/responses", { model: OTHER, input: "b", stream: true, tools })).text();
  // Another model still asks.
  await (await w.post("/api/v1/responses", { model: MODEL, input: "c", stream: true, tools })).text();
  expect(w.or.requests.map((r) => r.body["deferred_tools"] !== undefined)).toEqual([true, false, false, true]);
});

test("a call for a provider whose list never loaded fails loudly as transient, with no upstream call and no wait", async () => {
  const OTHER = "openai/gpt-late";
  const w = await world({ spec: { models: [MODEL, OTHER] }, price: (m) => (m === OTHER ? "cold" : "unlisted") });
  const t0 = Date.now();
  const refused = await w.post("/api/v1/responses", { model: OTHER, input: "a", stream: true });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: { type: string; message: string; cold?: boolean } }).error).toMatchObject({ type: "transient", cold: true, message: expect.stringContaining("no model list") });
  expect(Date.now() - t0).toBeLessThan(2_000);
  expect(w.or.requests).toHaveLength(0);
  expect(await w.children()).toHaveLength(0);
});

// A scripted upstream for what the fake server cannot do: comments, raw sockets, counting what arrives.
function upstream(handler: (n: number, req: Request) => Response | Promise<Response>) {
  const state = { n: 0 };
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (req) => handler(++state.n, req) });
  cleanup.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, count: () => state.n };
}
const enc = new TextEncoder();
const frame = (e: Record<string, unknown>) => enc.encode(`data: ${JSON.stringify(e)}\n\n`);
const okStream = (gen = "gen-ok") => new Response(new ReadableStream({ start: (c) => (c.enqueue(frame({ type: "response.created", response: { id: gen } })), c.enqueue(frame({ type: "response.output_text.delta", delta: "hi" })), c.enqueue(frame({ type: "response.completed", response: { id: gen, usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } })), c.close()) }), { headers: { "content-type": "text/event-stream" } });

test("a 502 and a 503 that name no generation are asked again by the gateway, honouring Retry-After; each try is its own recorded row", async () => {
  const up = upstream((n) => (n === 1 ? new Response(JSON.stringify({ error: { message: "Bad Gateway: Unknown error" } }), { status: 502 }) : n === 2 ? new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503, headers: { "retry-after": "1" } }) : okStream()));
  const w = await world({ upstream: up.url });
  const t0 = Date.now();
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(r.status).toBe(200);
  expect(await r.text()).toContain("hi");
  expect(up.count()).toBe(3);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(1_000);
  const rows = await until("settled", async () => {
    const k = await w.records();
    return k.length === 3 && k.every((c) => c.status === "settled") ? k : undefined;
  });
  expect(rows.map((r) => [r.outcome, r.http_status])).toEqual([["transient", 502], ["transient", 503], ["ok", 200]]);
  expect(rows[2]).toMatchObject({ latency_ms: expect.any(Number), first_token_ms: expect.any(Number) });
});

test("a model with no zero-data-retention route fails fast as model_unavailable, is remembered, and is asked again once the memory clears", async () => {
  const zdr = { error: { code: 404, message: "No endpoints found matching your data policy (Zero data retention). Configure: https://openrouter.ai/settings/privacy" } };
  const up = upstream((n) => (n === 1 ? new Response(JSON.stringify(zdr), { status: 404 }) : okStream()));
  const w = await world({ upstream: up.url });
  const first = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(first.status).toBe(400);
  expect(((await first.json()) as { error: { type: string; message: string } }).error).toMatchObject({ type: "model_unavailable", message: expect.stringContaining("data policy") });
  const again = await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true });
  expect(((await again.json()) as { error: { type: string } }).error.type).toBe("model_unavailable");
  expect(up.count()).toBe(1);
  expect((await w.records()).map((r) => [r.status, r.outcome])).toEqual([["settled", "model_unavailable"]]);
  // A price refresh (or the entry's age) forgets it: the model is tried again.
  w.memory.clear();
  expect((await w.post("/api/v1/responses", { model: MODEL, input: "c", stream: true })).status).toBe(200);
  expect(up.count()).toBe(2);
});

test("a stream that sent an event and then ended with no output is ambiguous even when it named no generation of ours; one that sent nothing is asked again", async () => {
  const bare = upstream((n) => (n === 1 ? new Response(new ReadableStream({ start: (c) => (c.enqueue(frame({ type: "response.created", response: { id: "resp_plan1" } })), c.close()) }), { headers: { "content-type": "text/event-stream" } }) : okStream()));
  const w = await world({ upstream: bare.url });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(((await r.json()) as { error: { type: string } }).error.type).toBe("ambiguous");
  expect(bare.count()).toBe(1);
  const empty = upstream((n) => (n === 1 ? new Response(new ReadableStream({ start: (c) => c.close() }), { headers: { "content-type": "text/event-stream" } }) : okStream()));
  const w2 = await world({ upstream: empty.url });
  expect((await w2.post("/api/v1/responses", { model: MODEL, input: "a", stream: true })).status).toBe(200);
  expect(empty.count()).toBe(2);
  expect((await w2.records()).map((x) => x.outcome)).toEqual(["transient", "ok"]);
});

test("an announced empty item is not the first token: the first-output deadline keeps running", async () => {
  const slow = upstream(() => new Response(new ReadableStream({ async start(c) {
    c.enqueue(frame({ type: "response.created", response: { id: "gen-slow" } }));
    c.enqueue(frame({ type: "response.output_item.added", item: { type: "message", role: "assistant", content: [] } }));
    await Bun.sleep(900);
    c.enqueue(frame({ type: "response.output_text.delta", delta: "late" }));
    c.enqueue(frame({ type: "response.completed", response: { id: "gen-slow", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } }));
    c.close();
  } }), { headers: { "content-type": "text/event-stream" } }));
  const w = await world({ upstream: slow.url, gw: { firstTokenMs: 5_000, idleMs: 300 } });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(r.status).toBe(200);
  expect(await r.text()).toContain("late");
});

test("a box that goes away while an upstream answers with a deferral refusal gets no corrected second call", async () => {
  const up = upstream(async () => (await Bun.sleep(500), new Response(JSON.stringify({ error: { code: 400, message: "No endpoint supports deferred tools for this model." } }), { status: 400 })));
  const w = await world({ upstream: up.url });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 150);
  await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools: [{ type: "function", name: "exec_command" }] }, w.headers(), stop.signal).catch(() => undefined);
  await Bun.sleep(1_000);
  expect(up.count()).toBe(1);
});

test("an agent run's terminal provider answer is kept in its run state as the typed outcome", async () => {
  const zdr = { error: { code: 404, message: "No endpoints found matching your data policy (Zero data retention)." } };
  const up = upstream(() => new Response(JSON.stringify(zdr), { status: 404 }));
  const w = await world({ agent: {}, upstream: up.url });
  expect((await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true })).status).toBe(400);
  const state = (await w.db.store.pool.query("select run_state from core.sandboxes where id = $1", [w.sbx])).rows[0]?.run_state;
  expect(state).toMatchObject({ provider: { kind: "model_unavailable", message: expect.stringContaining("data policy") } });
});

test("a call that was sent and got no answer is ambiguous: asked once, never replayed, its hold stays", async () => {
  const up = upstream(() => new Promise<Response>(() => undefined));
  const w = await world({ upstream: up.url, gw: { firstTokenMs: 300 } });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(r.status).toBe(400);
  expect(((await r.json()) as { error: { type: string } }).error.type).toBe("ambiguous");
  await Bun.sleep(300);
  expect(up.count()).toBe(1);
  expect(await w.records()).toMatchObject([{ status: "reserved", outcome: "ambiguous" }]);
});

test("keep-alive comments never defeat the first-token deadline or the idle deadline", async () => {
  // Only comments, forever: the first-token deadline passes.
  const pings = upstream(() => new Response(new ReadableStream({ start: (c) => void setInterval(() => { try { c.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n")); } catch { /* closed */ } }, 30) }), { headers: { "content-type": "text/event-stream" } }));
  const w = await world({ upstream: pings.url, gw: { firstTokenMs: 400, idleMs: 400 } });
  const t0 = Date.now();
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(((await r.json()) as { error: { type: string } }).error.type).toBe("ambiguous");
  expect(Date.now() - t0).toBeLessThan(5_000);
  expect(pings.count()).toBe(1);
  // Output, then only comments: the stream is cut at the idle deadline, not kept alive.
  const quiet = upstream(() => new Response(new ReadableStream({ start: (c) => { c.enqueue(frame({ type: "response.created", response: { id: "gen-q" } })); c.enqueue(frame({ type: "response.output_text.delta", delta: "hi" })); setInterval(() => { try { c.enqueue(enc.encode(": ping\n\n")); } catch { /* closed */ } }, 30); } }), { headers: { "content-type": "text/event-stream" } }));
  const w2 = await world({ upstream: quiet.url, gw: { firstTokenMs: 400, idleMs: 400 } });
  const r2 = await w2.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  const t1 = Date.now();
  await r2.text().catch(() => undefined);
  expect(Date.now() - t1).toBeLessThan(5_000);
  expect((await until("the cut call is closed", async () => (await w2.records()).find((c) => c.status !== "reserved")))).toMatchObject({ outcome: "ambiguous", first_token_ms: expect.any(Number) });
});

test("a ChatGPT 403 is the request's, never a lost sign-in: no pause is recorded for the run", async () => {
  const w = await world({ agent: {}, provider: "chatgpt", chatgpt: () => new Response(JSON.stringify({ error: { message: "Forbidden" } }), { status: 403 }) });
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true });
  expect(r.status).toBe(400);
  expect(((await r.json()) as { error: { type: string } }).error.type).toBe("request");
  const state = (await w.db.store.pool.query("select run_state from core.sandboxes where id = $1", [w.sbx])).rows[0]?.run_state;
  expect(state?.paused).toBeUndefined();
  expect(state?.provider?.kind).toBe("request");
  // A 401 still is one.
  const s = await world({ agent: {}, provider: "chatgpt", chatgpt: () => new Response(JSON.stringify({ error: { message: "expired" } }), { status: 401 }) });
  expect(((await (await s.post("/api/v1/responses", { model: MODEL, input: "a", stream: true })).json()) as { error: { type: string } }).error.type).toBe("provider_signed_out");
});

test("healthy output is never held, and an empty tool call is still recorded as lost arguments once the answer ends", async () => {
  let finish = () => {};
  const gate = new Promise<void>((r) => (finish = r));
  const up = upstream(() => new Response(new ReadableStream({ async start(c) {
    c.enqueue(frame({ type: "response.created", response: { id: "gen-nb" } }));
    c.enqueue(frame({ type: "response.output_item.done", item: fnCall("c1", "slack_read", "{}") }));
    await gate;
    c.enqueue(frame({ type: "response.completed", response: { id: "gen-nb", usage: { input_tokens: 1, output_tokens: 1, cost: 0.01 } } }));
    c.close();
  } }), { headers: { "content-type": "text/event-stream" } }));
  const w = await world({ upstream: up.url });
  const tools = [{ type: "function", name: "slack_read", parameters: { type: "object", properties: { ch: { type: "string" } }, required: ["ch"] } }];
  const r = await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools });
  // The box has the call while the upstream is still open.
  const first = await Promise.race([r.body?.getReader().read(), Bun.sleep(5_000).then(() => "held" as const)]);
  expect(first).not.toBe("held");
  finish();
  const lost = await until("the lost call is recorded", async () => {
    const q = (await w.db.store.pool.query("select body from events.log where workspace_id = $1 and kind = 'tool.args_lost'", [w.ws])).rows;
    return q.length ? q : undefined;
  });
  expect(lost.map((q) => q.body)).toEqual([{ agent: "a", model: MODEL, tool: "slack_read", offered: 1 }]);
  expect(up.count()).toBe(1);
});

test("a box that goes away while the gateway waits out a Retry-After causes no further call or child row", async () => {
  const up = upstream(() => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "retry-after": "5" } }));
  const w = await world({ upstream: up.url });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 400);
  await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true }, w.headers(), stop.signal).catch(() => undefined);
  await Bun.sleep(1_200);
  expect(up.count()).toBe(1);
  expect(await w.records()).toHaveLength(1);
});

// Last in the file: an account that refuses the protocol is remembered for the process.
test("OpenRouter is asked to defer none of a run's tools, unless there are too many or its account refuses the ask", async () => {
  const w = await world();
  const ns = (n: number) => ({ type: "namespace", name: "mcp__aidenhq", tools: Array.from({ length: n }, (_, i) => ({ type: "function", name: `t${i}`, parameters: { type: "object", properties: {} } })) });
  const ask = { profile: "universal", protocol: "v1", search: { type: "bm25", max_results: 5 }, validation: "runtime", min_deferred_tools: 100 };
  w.or.reply({ events: answer("ok") }, { events: answer("ok") }, { events: answer("ok") });
  await (await w.post("/api/v1/responses", { model: MODEL, input: "a", stream: true, tools: [{ type: "function", name: "exec_command" }, ns(60)] })).text();
  // At its limit the protocol would defer every tool: the request goes up as it came.
  await (await w.post("/api/v1/responses", { model: MODEL, input: "b", stream: true, tools: [{ type: "function", name: "exec_command" }, ns(99)] })).text();
  await (await w.post("/api/v1/responses", { model: MODEL, input: "c", stream: true })).text();
  expect(w.or.requests.map((r) => r.body["deferred_tools"])).toEqual([ask, undefined, undefined]);
  // The agent at the limit is recorded once as an event (never an owner notice), and its request still went up whole.
  const told = await until("the agent at the limit is reported", async () => {
    const r = await w.db.owner.tx((tx) => tx.query("select body->>'offered' as offered from events.log where workspace_id = $1 and kind = 'tool.over_limit'", [w.ws]));
    return r.rows.length ? r.rows : undefined;
  });
  expect(told.length).toBe(1);
  expect(told[0]?.offered).toBe("100");
  expect((await w.db.owner.tx((tx) => tx.query("select 1 from events.log where workspace_id = $1 and source = 'tool-limit'", [w.ws]))).rows).toEqual([]);
  // An account the protocol is not open to: asked again without it, and never asked again.
  w.or.reply({ status: 403, body: JSON.stringify({ error: { code: 403, message: "Deferred-tool protocol is unavailable for this workspace." } }) }, { events: answer("fine") }, { events: answer("ok") });
  expect(await (await w.post("/api/v1/responses", { model: MODEL, input: "d", stream: true, tools: [ns(3)] })).text()).toContain("fine");
  await (await w.post("/api/v1/responses", { model: MODEL, input: "e", stream: true, tools: [ns(3)] })).text();
  expect(w.or.requests.slice(3).map((r) => r.body["deferred_tools"])).toEqual([ask, undefined, undefined]);
});
