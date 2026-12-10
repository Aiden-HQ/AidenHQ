import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AgentId, AttemptId, TaskId, WorkspaceId, type AttemptRef } from "../../src/kinds/index.ts";
import { Turn, createChatGPT, createModels, createOpenRouter, disposition, modelCall, ModelError, type CatalogStore, type Provider, type TurnRequest } from "../../src/models/index.ts";
import { billedCall, modelStep, noteCall, reconcileSpend, releaseUnstarted, stampGeneration, type ModelAttempt } from "../../src/policy/index.ts";
import type { Store } from "../../src/store/index.ts";
import { billedTurn } from "../../src/loop/index.ts";
import { withDb } from "../harness.ts";
import { answer, fakeServer, listed } from "../fake-openrouter.ts";

// Provider outcomes at the models boundary: what a call comes to, what is remembered and what a start can price.

let stop: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stop.splice(0)) await s();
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
    await tx.query(`insert into core.tasks (workspace_id, id, number, title, assignee_agent_id, created_by, created_authority) values ($1, $2, 1, 't', $3, '{"kind":"system"}', 'owner')`, [ws, task, agent]);
    await tx.query("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [ws, item, agent, task]);
    await tx.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $2, $3, $4, 'k', $5, 'owner', 1)", [ws, id, agent, task, item]);
  });
  const ref: AttemptRef = { ws, agent, task, attempt: id, fence: 1, authority: "owner" };
  return { ref, item, step: (_name, fn) => fn(), effectKey: (name) => `${item}:${name}` };
}
const req = (model: string): TurnRequest => ({ model, effort: "", instructions: "", input: [{ role: "user", content: "hi" }], tools: [], affinity: "a1", maxOutput: 4096 });
const limits = () => ({ dayUsd: 10, monthUsd: 100 });
const ports = (store: Store, ws: WorkspaceId) => ({
  stamp: (id: string, gen: string) => store.tx((tx) => stampGeneration(tx, ws, id, gen)),
  release: (id: string, call?: Parameters<typeof releaseUnstarted>[3]) => store.tx((tx) => releaseUnstarted(tx, ws, id, call)),
  note: (id: string, call: Parameters<typeof noteCall>[3]) => store.tx((tx) => noteCall(tx, ws, id, call)),
});
const spend = async (store: Store, ws: string) => (await store.tx((tx) => tx.query("select try, status, outcome, http_status, generation_id from core.spend where workspace_id = $1 order by try", [ws]))).rows;

test("a ChatGPT 403 is the request's, not a lost sign-in: nothing is marked signed out", async () => {
  const db = await withDb();
  stop.push(() => db.drop());
  const chatgpt = createChatGPT({ store: { secret: () => undefined, saveSecret: () => undefined }, log: () => undefined, now: Date.now });
  const base = createOpenRouter({ secret: { secret: () => "k" } });
  const provider: Provider = { ...base, id: "chatgpt", classify: chatgpt.classify, prices: async () => [{ id: "m", in: 1, cachedIn: 1, out: 1, output: 1000 }], send: async () => new Response(JSON.stringify({ error: { message: "Forbidden" } }), { status: 403 }) };
  const signedOut: string[] = [];
  const models = createModels({ providers: [provider], active: () => ({ provider: "chatgpt" }), authFailed: async (id) => void signedOut.push(id), log: () => undefined });
  stop.push(async () => models.close());
  await models.refresh();
  const a = await attempt(db.store);
  const err = await modelStep(db.store, a, { limits })("m#1", { schema: Turn, estimateUsd: 0.1, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ModelError);
  expect(err instanceof ModelError && err.kind).toBe("request");
  expect(signedOut).toEqual([]);
  // A 401 still is one.
  const lost: Provider = { ...provider, send: async () => new Response(JSON.stringify({ error: { message: "expired" } }), { status: 401 }) };
  const m2 = createModels({ providers: [lost], active: () => ({ provider: "chatgpt" }), authFailed: async (id) => void signedOut.push(id), log: () => undefined });
  stop.push(async () => m2.close());
  await m2.refresh();
  await modelStep(db.store, a, { limits })("m#2", { schema: Turn, estimateUsd: 0.1, call: modelCall(m2, req("m"), ports(db.store, a.ref.ws)) }).catch(() => undefined);
  expect(signedOut).toEqual(["chatgpt"]);
});

test("a restart prices from the saved list while the vendor is offline; a first start fails loudly; a corrupt copy is said and ignored", async () => {
  const saved = new Map<string, unknown>();
  const catalogs: CatalogStore = { load: async (p, a) => saved.get(`${p}/${a}`), save: async (p, a, m) => void saved.set(`${p}/${a}`, JSON.parse(JSON.stringify(m))) };
  const logs: string[] = [];
  const log = (m: string) => void logs.push(m);
  const or = fakeServer({ models: { data: [listed("m")] } });
  stop.push(() => or.stop());
  const online = createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: or.url })], active: () => undefined, log, catalogs });
  stop.push(async () => online.close());
  await online.refresh();
  expect(saved.size).toBe(1);
  // The same install, restarted with the vendor unreachable.
  const down = createOpenRouter({ secret: { secret: () => "k" }, upstream: "http://127.0.0.1:9" });
  const restarted = createModels({ providers: [down], active: () => undefined, log, catalogs });
  stop.push(async () => restarted.close());
  await restarted.hydrate();
  await restarted.refresh();
  expect(restarted.catalog()).not.toBe("cold");
  expect(restarted.estimateUsd(req("m"), 10).usd).toBeGreaterThan(0);
  // Another key is another account: its list is not this one's.
  const other = createModels({ providers: [createOpenRouter({ secret: { secret: () => "other-key" }, upstream: "http://127.0.0.1:9" })], active: () => undefined, log, catalogs });
  stop.push(async () => other.close());
  await other.hydrate();
  await other.refresh();
  expect(other.catalog()).toBe("cold");
  const cold = (() => { try { return other.estimateUsd(req("m"), 10); } catch (e) { return e; } })();
  expect(cold instanceof ModelError && [cold.kind, disposition(cold.kind)]).toEqual(["transient", "resume"]);
  expect(String((cold as Error).message)).toContain("no model list");
  // A copy that does not parse is said and counts as none.
  saved.set(`openrouter/${[...saved.keys()][0]?.split("/")[1]}`, [{ id: 5 }]);
  const corrupt = createModels({ providers: [down], active: () => undefined, log, catalogs });
  stop.push(async () => corrupt.close());
  await corrupt.hydrate();
  await corrupt.refresh();
  expect(corrupt.catalog()).toBe("cold");
  expect(logs.some((l) => l.includes("unreadable"))).toBe(true);
});

test("a try's outcome is typed and recorded: 503 with no generation is transient, with one ambiguous, a ZDR 404 is remembered", async () => {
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
  const run = (n: string) => modelStep(db.store, a, { limits })(n, { schema: Turn, estimateUsd: 0.1, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) }).catch((e: unknown) => e);
  or.reply({ status: 503, headers: { "retry-after": "2" }, body: JSON.stringify({ error: { message: "down" } }) }, { status: 502, headers: { "x-generation-id": "gen-x" }, body: JSON.stringify({ error: { message: "bad" } }) }, { status: 404, body: JSON.stringify({ error: { code: 404, message: "No endpoints found matching your data policy (Zero data retention)." } }) });
  const t = await run("s#1");
  expect(t instanceof ModelError && [t.kind, t.retryAfterMs, disposition(t.kind)]).toEqual(["transient", 2000, "resume"]);
  const amb = await run("s#2");
  expect(amb instanceof ModelError && [amb.kind, disposition(amb.kind)]).toEqual(["ambiguous", "resume"]);
  const gone = await run("s#3");
  expect(gone instanceof ModelError && gone.kind).toBe("model_unavailable");
  const before = or.requests.length;
  const again = await run("s#4");
  expect(again instanceof ModelError && again.kind).toBe("model_unavailable");
  expect(or.requests.length).toBe(before);
  expect((await spend(db.store, a.ref.ws)).map((r) => [r.status, r.outcome, r.http_status])).toEqual([
    ["settled", "transient", 503],
    ["reserved", "ambiguous", 502],
    ["settled", "model_unavailable", 404],
    ["settled", "model_unavailable", null],
  ]);
  models.memory.clear();
  or.reply({ events: answer("ok", { cost: 0.01 }) });
  expect(await run("s#5")).toMatchObject({ kind: "final" });
});

test("a call that ends with no generation, no usage and no output is a transient pre-output failure, and an error answer that goes quiet is recorded ambiguous", async () => {
  const db = await withDb();
  const base = createOpenRouter({ secret: { secret: () => "k" } });
  const events = (...e: object[]) => new Response(e.map((x) => `data: ${JSON.stringify(x)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  const quiet = new Response(new ReadableStream({ start: (c) => c.error(new Error("reset")) }), { status: 500 });
  const sends = [events({ type: "response.completed", response: {} }), quiet];
  const provider: Provider = { ...base, prices: async () => [{ id: "m", in: 1, cachedIn: 1, out: 1, output: 1000 }], send: async () => sends.shift()! };
  const models = createModels({ providers: [provider], active: () => undefined, log: () => undefined });
  stop.push(async () => {
    models.close();
    await db.drop();
  });
  await models.refresh();
  const a = await attempt(db.store);
  const run = (n: string) => modelStep(db.store, a, { limits })(n, { schema: Turn, estimateUsd: 0.1, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) }).catch((e: unknown) => e);
  const empty = await run("e#1");
  expect(empty instanceof ModelError && [empty.kind, disposition(empty.kind)]).toEqual(["transient", "resume"]);
  const cut = await run("e#2");
  expect(cut instanceof ModelError && cut.kind).toBe("ambiguous");
  expect((await spend(db.store, a.ref.ws)).map((r) => [r.status, r.outcome, r.http_status])).toEqual([
    ["settled", "transient", 200],
    ["reserved", "ambiguous", 500],
  ]);
});

test("an abort settles the reservation: released when it never started, closed by the reconciler once its attempt stops when it did", async () => {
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
  // Stopped before the request left: nothing ran.
  const early = new AbortController();
  early.abort(new Error("stopped"));
  await step("s#1", { schema: Turn, estimateUsd: 0.1, signal: early.signal, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) }).catch(() => undefined);
  expect((await spend(db.store, a.ref.ws))[0]).toMatchObject({ status: "settled", outcome: "transient" });
  // Stopped while the vendor is working on it: the hold stays until the attempt is no longer running, then closes.
  const live = new AbortController();
  or.reply({ headersGate: new Promise(() => undefined), headers: { "x-generation-id": "gen-hang" }, events: answer("never") });
  const running = step("s#2", { schema: Turn, estimateUsd: 0.1, signal: live.signal, call: modelCall(models, req("m"), ports(db.store, a.ref.ws)) }).catch(() => undefined);
  const t0 = Date.now();
  while (or.requests.length < 1 && Date.now() - t0 < 5_000) await Bun.sleep(20);
  live.abort(new Error("stopped"));
  await running;
  expect((await spend(db.store, a.ref.ws))[1]).toMatchObject({ status: "reserved" });
  await db.store.tx((tx) => tx.query("update core.attempts set state = 'failed' where workspace_id = $1 and id = $2", [a.ref.ws, a.ref.attempt]));
  await reconcileSpend(db.store);
  expect((await spend(db.store, a.ref.ws))[1]?.status).not.toBe("reserved");
});

test("a side call waiting out a Retry-After stops when its attempt stops holding the task, and makes no further call", async () => {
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
  const effectKey = (item: string, name: string) => `${item}:${name}`;
  or.reply({ status: 429, headers: { "retry-after": "120" }, body: JSON.stringify({ error: { message: "slow down", code: 429 } }) });
  setTimeout(() => void db.store.tx((tx) => tx.query("update core.attempts set state = 'failed' where workspace_id = $1 and id = $2", [a.ref.ws, a.ref.attempt])), 500);
  const out = await billedTurn({ store: db.store, models, billedCall: (ref, step, o) => billedCall(ref, step, o, { store: db.store, limits, effectKey }) }, a.ref, "side#1", req("m"));
  expect(out).toBeInstanceOf(ModelError);
  expect(or.requests).toHaveLength(1);
}, 30_000);
