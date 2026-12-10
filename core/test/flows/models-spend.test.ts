import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentId, AttemptId, TaskId, WorkspaceId, type AttemptRef } from "../../src/kinds/index.ts";
import { Turn, createChatGPT, createModels, createOpenRouter, modelCall, type Provider, type TurnRequest } from "../../src/models/index.ts";
import { modelStep, releaseUnstarted, stampGeneration, type ModelAttempt } from "../../src/policy/index.ts";
import type { Store } from "../../src/store/index.ts";
import { until } from "../until.ts";
import { withDb } from "../harness.ts";
import { answer, fakeServer, listed } from "../fake-openrouter.ts";

// Model calls through the phase 1 model step: what each try leaves in core.spend.

let stop: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stop) await s();
  stop = [];
});

async function attempt(store: Store): Promise<ModelAttempt> {
  const ws = WorkspaceId.parse(randomUUID());
  const agent = AgentId.parse(randomUUID());
  const task = TaskId.parse(randomUUID());
  const id = AttemptId.parse(randomUUID());
  const item = `work:${agent}:${task}:1`;
  await store.tx(async (tx) => {
    await tx.query("insert into core.workspaces (id) values ($1)", [ws]);
    await tx.query("insert into core.agents (workspace_id, id, key, name, model) values ($1, $2, 'a', 'A', 'm')", [ws, agent]);
    await tx.query(
      `insert into core.tasks (workspace_id, id, number, title, assignee_agent_id, created_by, created_authority) values ($1, $2, 1, 't', $3, '{"kind":"system"}', 'owner')`,
      [ws, task, agent],
    );
    await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [ws, item, agent, task]);
    await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $2, $3, $4, 'k', $5, 'owner', 1)", [ws, id, agent, task, item]);
  });
  const ref: AttemptRef = { ws, agent, task, attempt: id, fence: 1, authority: "owner" };
  // No journal: each call runs its step again, as the engine's retry of an unfinished step does.
  return { ref, item, step: (_name, fn) => fn(), effectKey: (name) => `${item}:${name}` };
}

const Row = z.object({ try: z.number(), status: z.string(), cost: z.number(), generation_id: z.string().nullable() });
const rows = async (store: Store, ws: string) =>
  (await store.tx((tx) => tx.query("select try, status, cost_usd::float8 as cost, generation_id from core.spend where workspace_id = $1 order by try", [ws]))).rows.map((r) => Row.parse(r));

const req = (model: string): TurnRequest => ({ model, effort: "", instructions: "", input: [{ role: "user", content: "hi" }], tools: [], affinity: "a1", maxOutput: 4096 });
const limits = () => ({ dayUsd: 10, monthUsd: 100 });
// The policy's own stamp and release, bound to this try's reservation.
const ports = (store: Store, ws: WorkspaceId) => ({
  stamp: (id: string, gen: string) => store.tx((tx) => stampGeneration(tx, ws, id, gen)),
  release: (id: string) => store.tx((tx) => releaseUnstarted(tx, ws, id)),
});

test("late stamp after reclaim touches nothing", async () => {
  const db = await withDb();
  const or = fakeServer({ models: { data: [listed("m")] } });
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: or.url })], active: () => undefined, log: () => undefined });
  stop.push(async () => {
    models.close();
    await or.stop();
    await db.drop();
  });
  const a = await attempt(db.store);
  const step = modelStep(db.store, a, { limits });
  // Try 1's headers come late; try 2 (the engine's retry) closes try 1's reservation and answers first, with no generation id.
  let lateHeaders = () => {};
  const gate = new Promise<void>((r) => (lateHeaders = r));
  or.reply({ headersGate: gate, headers: { "x-generation-id": "gen-late" }, events: answer("one", { cost: 0.01 }) }, { events: answer("two", { cost: 0.02 }) });
  const first = step("model#1", { schema: Turn, estimateUsd: 0.5, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) });
  // Try 1 has reserved and reached the server (which hands it the gated reply) before try 2 starts.
  await until("try 1's request", async () => or.requests.length === 1);
  const second = await step("model#1", { schema: Turn, estimateUsd: 0.5, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) });
  expect(second).toMatchObject({ kind: "final", text: "two" });
  const mid = await rows(db.store, a.ref.ws);
  expect(mid).toEqual([
    { try: 1, status: "estimated", cost: 0.5, generation_id: null },
    { try: 2, status: "settled", cost: 0.02, generation_id: null },
  ]);
  // The late headers stamp nothing: the reservation they named was already closed.
  lateHeaders();
  expect(await first).toMatchObject({ kind: "final", text: "two" });
  expect((await rows(db.store, a.ref.ws))[1]).toEqual({ try: 2, status: "settled", cost: 0.02, generation_id: null });
});

test("a plan call settles at its estimate, priced on the tokens it used", async () => {
  const db = await withDb();
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const access = `${b64({})}.${b64({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })}.s`;
  const tokens = { client_id: "app_EMoamEEZ73f0CkXaXp7hrann", access_token: access, refresh_token: "r", id_token: "", expires_at: Date.now() + 3_600_000, account_id: "acct", user: "u1", saved_at: "" };
  const codex = fakeServer({ prefix: "/backend-api/codex", models: { models: [{ slug: "gpt-6-luna" }] } });
  const store = { secret: (n: string) => (n === "chatgpt_tokens" ? JSON.stringify(tokens) : undefined), saveSecret: () => undefined };
  const chatgpt: Provider = createChatGPT({ store, log: () => undefined, now: Date.now, apiBase: codex.url });
  const models = createModels({ providers: [chatgpt], active: () => ({ provider: "chatgpt" }), log: () => undefined });
  stop.push(async () => {
    models.close();
    await codex.stop();
    await db.drop();
  });
  await models.refresh();
  const a = await attempt(db.store);
  await modelStep(db.store, a, { limits })("model#1", { schema: Turn, estimateUsd: 1, call: modelCall(models, req("gpt-6-luna"), ports(db.store, a.ref.ws)) });
  // 100 input and 10 output tokens at the luna estimate ($0.50 and $4 per million).
  expect(await rows(db.store, a.ref.ws)).toEqual([{ try: 1, status: "settled", cost: (100 * 0.5 + 10 * 4) / 1e6, generation_id: null }]);
});

test("a call refused before any generation consumes no budget", async () => {
  const db = await withDb();
  const or = fakeServer({ models: { data: [listed("m")] } });
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: or.url })], active: () => undefined, log: () => undefined });
  stop.push(async () => {
    models.close();
    await or.stop();
    await db.drop();
  });
  await models.refresh();
  const a = await attempt(db.store);
  // The whole day's limit fits this one estimate only if the refused try released its hold.
  const step = modelStep(db.store, a, { limits: () => ({ dayUsd: 0.6, monthUsd: 100 }) });
  or.reply({ status: 402, body: JSON.stringify({ error: { message: "insufficient credits" } }) }, { events: answer("ok", { cost: 0.01 }) });
  await expect(step("model#1", { schema: Turn, estimateUsd: 0.5, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) })).rejects.toThrow();
  expect(await step("model#1", { schema: Turn, estimateUsd: 0.5, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) })).toMatchObject({ kind: "final", text: "ok" });
  expect(await rows(db.store, a.ref.ws)).toEqual([
    { try: 1, status: "settled", cost: 0, generation_id: null },
    { try: 2, status: "settled", cost: 0.01, generation_id: null },
  ]);
});

test("a stream that fails before any output costs nothing; one that fails after output keeps its hold", async () => {
  const db = await withDb();
  const or = fakeServer({ models: { data: [listed("m")] } });
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: or.url })], active: () => undefined, log: () => undefined });
  stop.push(async () => {
    models.close();
    await or.stop();
    await db.drop();
  });
  await models.refresh();
  const a = await attempt(db.store);
  const step = modelStep(db.store, a, { limits });
  // An upstream's rate limit, reported in the stream after the generation was named (the advisor's 7 phantom $1.92 rows).
  const limited = { type: "response.failed", response: { id: "gen-rl", status: "failed", error: { code: 429, message: "temporarily rate-limited upstream" } } };
  // The same failure after some text was generated.
  const midway = { type: "response.failed", response: { id: "gen-mid", status: "failed", error: { code: 502, message: "upstream went away" } } };
  or.reply({ events: [{ type: "response.created", response: { id: "gen-rl" } }, limited] }, { events: [{ type: "response.created", response: { id: "gen-mid" } }, { type: "response.output_text.delta", delta: "half an ans" }, midway] });
  await expect(step("advice", { schema: Turn, estimateUsd: 1.92, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) })).rejects.toThrow(/rate-limited/);
  await expect(step("other", { schema: Turn, estimateUsd: 0.5, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) })).rejects.toThrow(/went away/);
  const got = (await db.store.tx((tx) => tx.query("select step, status, cost_usd::float8 as cost, generation_id from core.spend where workspace_id = $1 order by step", [a.ref.ws]))).rows;
  expect(got).toEqual([
    { step: "advice", status: "settled", cost: 0, generation_id: "gen-rl" },
    { step: "other", status: "reserved", cost: null, generation_id: "gen-mid" },
  ]);
});
