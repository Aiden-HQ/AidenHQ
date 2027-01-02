import { afterEach, beforeEach, expect, test } from "bun:test";
import { dueClock } from "../../src/proc/index.ts";
import { EMBEDDING_MODEL, createModels, createOpenRouter, type Models } from "../../src/models/index.ts";
import { indexTask, search, searchTasks, startSearchIndexer, type SearchPorts } from "../../src/search/index.ts";
import { block, close, comment, createAgent, createTask, reopen } from "../../src/work/index.ts";
import { AttemptId, log, onErrorReport, type ErrorReport } from "../../src/kinds/index.ts";
import { errorRow } from "../../src/lifecycle/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

let w: World;
const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  await w?.close();
});


// A scripted OpenRouter embeddings endpoint: a text's vector points along the axis of the concept its words name.
const CONCEPTS = [/invoice|billing|statement|payment/i, /deploy|release|rollout/i];
const vectorOf = (text: string) => {
  const v = new Array<number>(3072).fill(0);
  const i = CONCEPTS.findIndex((c) => c.test(text));
  v[i < 0 ? 2 : i] = 1;
  return v;
};
function fakeEmbeddings() {
  const requests: { model: unknown; zdr: unknown; input: string[] }[] = [];
  // `fail`: a server error with no generation id, which may have been processed; `refused`: OpenRouter's error answer to a
  // request it would not take; `charged`: the vendor failed after starting (a generation id on its error); `bare`: an
  // answer with no usage.
  const state = { fail: false, refused: false, charged: false, bare: false };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET") return Response.json({ data: [] });
      expect(url.pathname).toBe("/embeddings");
      const body = (await req.json()) as { model: unknown; input: string[]; provider?: { zdr?: unknown } };
      requests.push({ model: body.model, zdr: body.provider?.zdr, input: body.input });
      if (state.fail) return new Response(JSON.stringify({ error: { message: "down" } }), { status: 500 });
      if (state.refused) return new Response(JSON.stringify({ error: { code: 400, message: "bad input" } }), { status: 400 });
      if (state.charged) return new Response(JSON.stringify({ error: { message: "lost" } }), { status: 502, headers: { "x-generation-id": "gen-lost" } });
      const data = body.input.map((t, index) => ({ index, embedding: vectorOf(t) }));
      if (state.bare) return Response.json({ model: body.model, data });
      return Response.json({ id: "gen-1", model: body.model, data, usage: { prompt_tokens: 10, cost: 0.00001 } });
    },
  });
  closers.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests, state };
}

async function setup(o: { limits?: { dayUsd: number; monthUsd: number }; embeddings?: boolean; summaries?: SearchPorts["summaries"]; ready?: SearchPorts["ready"]; clock?: Parameters<typeof dueClock>[1] } = {}) {
  const fake = fakeEmbeddings();
  w = await world(o.limits ? { limits: o.limits } : {});
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: fake.url })], // The gateway's lines are wired as the kernel wires them: as errors.
    active: () => undefined, log: (m, f) => log("error", "lifecycle", m, f ?? "") });
  closers.push(() => models.close());
  const ports: SearchPorts = { model: EMBEDDING_MODEL, billing: w.core.billing, ...(o.embeddings === false ? {} : { embed: (texts, x) => models.embed(texts, x) }), ...(o.summaries ? { summaries: o.summaries } : {}), ...(o.ready ? { ready: o.ready } : {}) };
  const indexer = startSearchIndexer(w.core.store, ports, { clock: dueClock(w.core.store.pool, o.clock ?? { tickMs: 3_600_000 }) });
  closers.push(() => indexer.close());
  const task = (title: string, body = "") => w.tx((x) => createTask(x, { title, body, assignee: { user: w.ownerId }, by: w.owner, authority: "owner" }));
  const find = async (q: string, requestId: string = crypto.randomUUID()) => {
    return searchTasks(w.core.store, ports, w.ws, q, { limit: 20, requestId });
  };
  // Whether a query's own embedding was bought and used, under that request id.
  const embedded = async (q: string, requestId: string) => (await find(q, requestId)).semantic;
  return { fake, ports, indexer, task, find, embedded };
}

test("FTS finds a task by a word in a comment", async () => {
  const s = await setup({ embeddings: false });
  const t = await s.task("quarterly planning");
  await s.task("something else");
  await s.indexer.pass();
  expect((await s.find("zeppelin")).rows).toEqual([]);
  await w.tx((x) => comment(x, t, { body: "we should ask about the zeppelin budget", by: w.owner }));
  await s.indexer.pass();
  const r = await s.find("zeppelin");
  expect(r.rows.map((x) => x.id)).toEqual([t]);
  expect(r.semantic).toBe(false);
  expect((await s.find("T-1")).rows[0]?.id).toBe(t);
});

test("the project, label and agent filters apply before the page is cut, so an older match is never dropped", async () => {
  const s = await setup({ embeddings: false });
  const agent = await w.agent("coder");
  const [project] = (await w.q("insert into core.projects (workspace_id, name) values ($1, 'Site') returning id", [w.ws])) as { id: string }[];
  const old = await s.task("ledger audit old");
  await w.q("update core.tasks set project_id = $2, labels = '{finance}', assignee_agent_id = $3, assignee_user_id = null where id = $1", [old, project!.id, agent]);
  // Newer, better matches that the chips exclude; with a one-row page they would hide the old one.
  const mine = await s.task("ledger audit");
  const other = await s.task("ledger audit audit");
  await w.q("update core.tasks set labels = '{ops}' where id = $1", [other]);
  await s.indexer.pass();
  const ids = async (filter: { project?: string[]; label?: string[]; agent?: string[] }) => (await w.core.store.tx((tx) => search(tx, w.ws, "ledger audit", { limit: 1, model: EMBEDDING_MODEL, filter }))).rows.map((r) => r.id);
  // The live route reads through searchTasks, which must carry the chips too.
  expect((await searchTasks(w.core.store, s.ports, w.ws, "ledger audit", { limit: 1, filter: { label: ["finance"] }, requestId: crypto.randomUUID() })).rows.map((r) => r.id)).toEqual([old]);
  expect(await ids({ project: [project!.id] })).toEqual([old]);
  expect(await ids({ label: ["finance"] })).toEqual([old]);
  expect(await ids({ agent: [agent] })).toEqual([old]);
  expect(await ids({ project: ["none"], label: ["ops"] })).toEqual([other]);
  expect(await ids({ agent: ["me"], label: ["finance"] })).toEqual([]);
  expect(await ids({ agent: ["me"] })).toHaveLength(1);
  expect([mine, other]).toContain((await ids({ agent: ["me"] }))[0]!);
});
test("meaning finds a task with no shared word", async () => {
  const s = await setup();
  const t = await s.task("Invoice reconciliation");
  await s.task("Release rollout checklist");
  await s.indexer.pass();
  const r = await s.find("billing statement");
  expect(r.semantic).toBe(true);
  expect(r.rows.map((x) => x.id)).toEqual([t]);
  expect(s.fake.requests.every((q) => q.model === EMBEDDING_MODEL && q.zdr === true)).toBe(true);
});

test("a write's searchable paths and links find its task, whatever the code host", async () => {
  // The tool says what it changed and made (here in an MCP result's structured part); core reads no vendor's answer shape.
  const searchable = { paths: ["kernel/src/jobs.ts"], links: [{ title: "Faster jobs", url: "https://git.example.org/acme/app/-/merge_requests/7" }] };
  w = await world({ executor: { execute: async () => ({ outcome: "delivered", result: { content: [], structuredContent: { id: 7, searchable } } }) }, review: async () => ({ decision: "approve", reason: "fine" }) });
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'git', 'commit', 'write')", [w.ws]);
  const agent = await w.agent("coder");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'git', 'commit')", [w.ws, agent]);
  w.bodies.set(agent, async (a) => {
    await a.tool("commit", { connection: "git", tool: "commit", args: { path: "kernel/src/jobs.ts", message: "speed up" } });
    return {};
  });
  const t = await w.task(agent, { title: "speed up the queue" });
  await w.settled(t);
  const indexer = startSearchIndexer(w.core.store, { model: EMBEDDING_MODEL, billing: w.core.billing }, { clock: dueClock(w.core.store.pool, { tickMs: 3_600_000 }) });
  closers.push(() => indexer.close());
  await indexer.pass();
  const find = (q: string) => w.core.store.tx((tx) => search(tx, w.ws, q, { limit: 10, model: EMBEDDING_MODEL }));
  for (const q of ["jobs.ts", "kernel", "jobs", "kernel/src/jo", "Faster", "git.example.org"]) expect((await find(q)).rows.map((x) => x.id)).toEqual([t]);
  expect((await find("elsewhere")).rows).toEqual([]);
});

test("a not-yet-embedded task is found by keyword, marked keyword-only", async () => {
  const s = await setup();
  const t = await s.task("Invoice reconciliation");
  await s.indexer.pass();
  // Its text changes while the embedding model is down: the row has no vector and the query's own embedding fails too.
  s.fake.state.fail = true;
  await w.tx((x) => comment(x, t, { body: "still reconciling the ledger", by: w.owner }));
  await s.indexer.pass();
  const r = await s.find("ledger");
  expect(r.rows.map((x) => x.id)).toEqual([t]);
  expect(r.semantic).toBe(false);
  expect((await w.q("select embedding is null as none, embedded_hash is distinct from doc_hash as pending, embed_tries as tries from core.task_search"))[0]).toEqual({ none: true, pending: true, tries: 1 });
  // Inside the backoff nothing is tried; after it, with the model back, the row gets its vector under a new spend key.
  s.fake.state.fail = false;
  await s.indexer.pass();
  expect((await w.q("select embedding is null as none from core.task_search"))[0]).toEqual({ none: true });
  await w.q("update core.task_search set embed_after = now() - interval '1 second'");
  await s.indexer.pass();
  expect((await w.q("select embedding is not null as has, embedded_hash = doc_hash as settled from core.task_search"))[0]).toEqual({ has: true, settled: true });
  expect((await w.q("select effect_key from core.spend where effect_key like '%:1'")).length).toBe(1);
});

test("a failed embedding is counted as one error with its cause, and its spend row names the model and provider", async () => {
  const s = await setup();
  s.fake.state.fail = true;
  const reports: ErrorReport[] = [];
  onErrorReport((r) => reports.push(r));
  closers.push(() => onErrorReport(undefined));
  await s.task("Invoice reconciliation");
  await s.indexer.pass();
  // The fake lists no models, so the price refresh fails on its own (a plain Error); only the embedding's lines are judged.
  const rows = reports.map((r) => errorRow(r, { files: new Set(), assets: new Set() })).filter((r) => r.name !== "Error");
  expect(rows).toMatchObject([{ component: "search", name: "ModelError", status: 500 }]);
  expect(await w.q("select model, provider from core.spend")).toEqual([{ model: EMBEDDING_MODEL, provider: "openrouter" }]);
});

test("the embedder bills the ledger, and an unchanged text keeps its vector through a status change", async () => {
  const s = await setup();
  const t = await s.task("Invoice reconciliation");
  await s.indexer.pass();
  const spend = await w.q("select effect_key, component, status, cost_usd::float as cost, attempt_id, model, outcome, http_status, provider from core.spend");
  expect(spend).toHaveLength(1);
  const hash = (await w.q("select doc_hash from core.task_search"))[0].doc_hash;
  // A model call like any other: its outcome, HTTP status and the provider that served it are on its row.
  expect(spend[0]).toEqual({ effect_key: `embed:${t}:${EMBEDDING_MODEL}:${hash}`, component: "search", status: "settled", cost: 0.00001, attempt_id: null, model: EMBEDDING_MODEL, outcome: "ok", http_status: 200, provider: "openrouter" });
  expect((await w.q("select embedding is not null as has, model from core.task_search"))[0]).toEqual({ has: true, model: EMBEDDING_MODEL });
  // "an unchanged text keeps its vector, and a status change asks for no new one" (same setup): a close asks for nothing more.
  await w.tx((x) => close(x, t, "done", w.owner));
  await s.indexer.pass();
  expect(s.fake.requests).toHaveLength(1);
  expect((await s.find("done")).rows.map((x) => x.id)).toEqual([t]);
});

test("the embedder stops at the spend limit and the row stays keyword-only", async () => {
  const s = await setup({ limits: { dayUsd: 1e-12, monthUsd: 1e-12 } });
  const t = await s.task("Invoice reconciliation");
  await s.indexer.pass();
  expect(s.fake.requests).toHaveLength(0);
  expect(await w.q("select 1 from core.spend")).toHaveLength(0);
  expect((await w.q("select embedding is null as none, embedded_hash is null as stale from core.task_search"))[0]).toEqual({ none: true, stale: true });
  const r = await s.find("invoice");
  expect(r.rows.map((x) => x.id)).toEqual([t]);
  expect(r.semantic).toBe(false);
});

test("a retried embed key bills once", async () => {
  const s = await setup();
  await s.task("Invoice reconciliation");
  await s.indexer.pass();
  expect(s.fake.requests).toHaveLength(1);
  // The vector is lost (a restored backup): the same key is held, so nothing is bought again.
  await w.q("update core.task_search set embedding = null, embedded_hash = null, model = null");
  await s.indexer.pass();
  expect(s.fake.requests).toHaveLength(1);
  expect(await w.q("select 1 from core.spend")).toHaveLength(1);
  // A query retried under one request id is embedded and billed once.
  expect(await s.embedded("billing", "req-1")).toBe(true);
  expect(await s.embedded("billing", "req-1")).toBe(false);
  expect(s.fake.requests).toHaveLength(2);
  expect((await w.q("select effect_key from core.spend where effect_key like 'embed:q:%'")).map((r) => r.effect_key)).toEqual(["embed:q:req-1"]);
});

test("an embedding whose cost is unknown keeps its estimate; one never sent costs nothing", async () => {
  const s = await setup();
  const spend = async (like: string) => (await w.q("select status, cost_usd::float as cost, reserved_usd::float as reserved, outcome from core.spend where effect_key like $1", [like]))[0];
  s.fake.state.refused = true;
  expect(await s.embedded("invoice", "unsent")).toBe(false);
  expect(await spend("embed:q:unsent")).toMatchObject({ status: "settled", cost: 0, outcome: "request" });
  s.fake.state.refused = false;
  // A 5xx with no generation id may have been processed: its estimate stands.
  s.fake.state.fail = true;
  expect(await s.embedded("invoice", "ambiguous")).toBe(false);
  expect(await spend("embed:q:ambiguous")).toMatchObject({ status: "reserved", cost: null, outcome: expect.any(String) });
  s.fake.state.fail = false;
  s.fake.state.charged = true;
  expect(await s.embedded("invoice", "charged")).toBe(false);
  expect(await spend("embed:q:charged")).toMatchObject({ status: "reserved", cost: null });
  s.fake.state.charged = false;
  s.fake.state.bare = true;
  await s.task("Invoice reconciliation");
  await s.indexer.pass();
  const bare = await spend("embed:%-%:%");
  expect(bare?.status).toBe("settled");
  expect(bare?.cost).toBe(bare?.reserved);
  expect(bare?.cost).toBeGreaterThan(0);
});

test("a second indexer never erases the vector the first one stored", async () => {
  const s = await setup({ embeddings: false });
  await s.task("Invoice reconciliation");
  await s.indexer.pass();
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "sk-test" }, upstream: s.fake.url })], active: () => undefined, log: () => undefined });
  closers.push(() => models.close());
  const ports: SearchPorts = { model: EMBEDDING_MODEL, billing: w.core.billing, embed: (texts, x) => models.embed(texts, x) };
  const entered = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const slow: SearchPorts = {
    ...ports,
    billing: {
      ...w.core.billing,
      reserveKeyed: async (tx, ws, o) => {
        entered.resolve();
        await go.promise;
        return w.core.billing.reserveKeyed(tx, ws, o);
      },
    },
  };
  // Each indexer starts a pass at once: the slow one has picked the stale row and waits to reserve it.
  const behind = startSearchIndexer(w.core.store, slow, { clock: dueClock(w.core.store.pool, { tickMs: 3_600_000 }) });
  closers.push(() => behind.close());
  await entered.promise;
  const first = startSearchIndexer(w.core.store, ports, { clock: dueClock(w.core.store.pool, { tickMs: 3_600_000 }) });
  closers.push(() => first.close());
  await first.pass();
  expect((await w.q("select embedding is not null as has from core.task_search"))[0]).toEqual({ has: true });
  go.resolve();
  await behind.pass();
  expect((await w.q("select embedding is not null as has from core.task_search"))[0]).toEqual({ has: true });
  expect(s.fake.requests).toHaveLength(1);
});

test("a renamed agent's tasks are found by the new name", async () => {
  const s = await setup({ embeddings: false });
  const agent = await w.tx((x) => createAgent(x, { key: "scout", name: "Scout", model: "test" }));
  const t = await w.tx((x) => createTask(x, { title: "Quarterly numbers", assignee: { agent }, by: w.owner, authority: "owner" }));
  await s.indexer.pass();
  const saved = await w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject: { kind: "agent", agent, field: "name" }, value: "Ranger", base: 0 }], "board");
  expect(saved).not.toHaveProperty("kind");
  await s.indexer.pass();
  expect((await s.find("Ranger")).rows.map((x) => x.id)).toEqual([t]);
  expect((await s.find("Scout")).rows).toEqual([]);
});

// The model is in no hash: a row is stale when its text moved or its vector is another model's, and each model's embedding
// is its own spend key. A database from before the upgrade (hashes carried the model) is rehashed by its migration, so
// nothing is embedded or billed again for text and model that did not change.
test("a change of embedding model re-embeds each row once, under the new model's spend key, and clears a backoff earned under the old one", async () => {
  const s = await setup();
  const t = await s.task("Invoice reconciliation");
  await s.indexer.pass();
  await s.indexer.close();
  const old = (await w.q("select doc_hash from core.task_search where task_id = $1", [t]))[0].doc_hash;
  const next = async (model: string, embedded: string[]) => {
    const embed = s.ports.embed;
    if (!embed) throw new Error("the setup embeds");
    const idx = startSearchIndexer(w.core.store, { ...s.ports, model, embed: (texts, x) => (embedded.push(...texts), embed(texts, x)) }, { clock: dueClock(w.core.store.pool, { tickMs: 3_600_000 }) });
    closers.push(() => idx.close());
    return idx;
  };
  // The same model again: nothing to embed.
  const same: string[] = [];
  await (await next(EMBEDDING_MODEL, same)).pass();
  expect(same).toHaveLength(0);
  // Another model: the vector is replaced once, charged under the new model's key.
  const embedded: string[] = [];
  const before = s.fake.requests.length;
  const idx = await next("next/embedder", embedded);
  await idx.pass();
  expect(embedded).toHaveLength(1);
  expect(s.fake.requests.length).toBe(before + 1);
  const row = (await w.q("select doc_hash, model, embedded_hash = doc_hash as settled from core.task_search where task_id = $1", [t]))[0];
  expect(row).toEqual({ doc_hash: old, model: "next/embedder", settled: true });
  expect((await w.q("select effect_key from core.spend where status = 'settled' and component = 'search' order by effect_key")).map((r) => r.effect_key)).toEqual([`embed:${t}:${EMBEDDING_MODEL}:${old}`, `embed:${t}:next/embedder:${old}`].sort());
  await idx.pass();
  expect(s.fake.requests.length).toBe(before + 1);
  // A backoff earned under that model does not hold another one back: the row waits an hour, and the next model embeds it now.
  await w.q("update core.task_search set embedded_hash = null, model = null, embedding = null, embed_tries = 3, embed_after = now() + interval '1 hour', embed_model = 'next/embedder'");
  const third: string[] = [];
  await (await next("third/embedder", third)).pass();
  expect(third).toHaveLength(1);
});

test("a database made before the upgrade is rehashed by its migration: unchanged text and model embed zero times, a switch embeds each row once", async () => {
  const s = await setup();
  const t = await s.task("Invoice reconciliation");
  await s.indexer.pass();
  await s.indexer.close();
  const row = (await w.q("select doc, doc_hash from core.task_search where task_id = $1", [t]))[0];
  // The row as the old code left it: the hash carried the model, the new columns did not exist.
  const legacy = new Bun.CryptoHasher("sha256").update(`${EMBEDDING_MODEL}\n${row.doc}`).digest("hex");
  await w.q("update core.task_search set content_hash = $2, embed_hash = $2, doc_hash = null, embedded_hash = null, embed_model = null where task_id = $1", [t, legacy]);
  const migration = await Bun.file(new URL("../fixtures/squashed-migrations/202612121500_task_search_model_free.sql", import.meta.url)).text();
  await w.q(/update core\.task_search[^;]*;/.exec(migration)?.[0] ?? "");
  expect((await w.q("select doc_hash, embedded_hash from core.task_search where task_id = $1", [t]))[0]).toEqual({ doc_hash: row.doc_hash, embedded_hash: row.doc_hash });
  const embed = s.ports.embed;
  if (!embed) throw new Error("the setup embeds");
  const calls: string[] = [];
  const run = async (model: string) => {
    const idx = startSearchIndexer(w.core.store, { ...s.ports, model, embed: (texts, x) => (calls.push(model), embed(texts, x)) }, { clock: dueClock(w.core.store.pool, { tickMs: 3_600_000 }) });
    closers.push(() => idx.close());
    await idx.pass();
  };
  await run(EMBEDDING_MODEL);
  expect(calls).toEqual([]);
  await run("next/embedder");
  expect(calls).toEqual(["next/embedder"]);
});

test("a backoff from before the upgrade holds the current model, and a row embedded under no recorded backoff is untouched", async () => {
  const s = await setup();
  const t = await s.task("Invoice reconciliation");
  s.fake.state.fail = true;
  await s.indexer.pass();
  await s.indexer.close();
  s.fake.state.fail = false;
  // The backoff as an upgraded database holds it: no model recorded.
  await w.q("update core.task_search set embed_model = null");
  const idx = startSearchIndexer(w.core.store, s.ports, { clock: dueClock(w.core.store.pool, { tickMs: 3_600_000 }) });
  closers.push(() => idx.close());
  const before = s.fake.requests.length;
  await idx.pass();
  expect(s.fake.requests.length).toBe(before);
  expect((await w.q("select embedded_hash is distinct from doc_hash as pending from core.task_search where task_id = $1", [t]))[0]).toEqual({ pending: true });
});

// A scripted chat model: every task it is asked about gets the same summary, or the call fails.
function summarizer(state: { on: boolean; fail: boolean; mandatory?: boolean }) {
  const asked: string[] = [];
  const efforts: string[] = [];
  // The summary pick's model as OpenRouter's list describes it: the default takes a disabled reasoning; a mandatory
  // one refuses it and takes only its own efforts.
  const model = {
    id: "cheap/model",
    in: 0,
    cachedIn: 0,
    out: 0,
    output: 600,
    reasoning: true,
    ...(state.mandatory ? { reasoningMandatory: true, reasoningEfforts: ["low", "medium", "high"] } : {}),
  };
  const nope = () => {
    throw new Error("not used by task search");
  };
  const models: Models = {
    resolve: () => ({ model: "cheap/model", effort: "low" }),
    provider: () => "openrouter",
    estimateUsd: () => ({ usd: 0.001, maxOutput: 600, provider: "openrouter" as const }),
    turn: async (r) => {
      asked.push(JSON.stringify(r.input));
      efforts.push(r.effort);
      if (state.fail) throw new Error("the model is down");
      return { value: { kind: "final", text: JSON.stringify({ summary: "Reconciled the quarterly zeppelin ledger.", tags: ["Finance", "Ledger"] }), output: [] }, receipt: { model: "cheap/model", tokens: { input: 5, cached: 0, output: 5 }, costUsd: 0.00001 } };
    },
    trueUp: nope,
    generation: nope,
    embed: nope,
    resolveAgent: nope,
    refresh: nope,
    hydrate: nope,
    account: () => "",
    memory: { get: () => undefined, set: () => undefined, remove: () => undefined, clear: () => undefined },
    catalog: () => ({ provider: "openrouter", models: [model] }),
    close: () => undefined,
  };
  return { asked, efforts, summaries: { on: () => state.on, models } };
}

test("a summary for a model that requires reasoning asks for its lowest accepted effort, never a disable", async () => {
  const m = summarizer({ on: true, fail: false, mandatory: true });
  const s = await setup({ embeddings: false, summaries: m.summaries });
  await s.task("Invoice reconciliation", "Match the invoices to the bank statement.");
  await s.indexer.pass();
  expect(m.efforts).toEqual(["low"]);
});

test("a summary written for a changed task joins its document, is found by its words, and turning summaries off drops it", async () => {
  const state = { on: true, fail: true };
  const m = summarizer(state);
  const s = await setup({ embeddings: false, summaries: m.summaries });
  const t = await s.task("Invoice reconciliation", "Match the invoices to the bank statement.");
  // A failed model call leaves the task as it was, and the row backs off.
  await s.indexer.pass();
  expect((await w.q("select summary, summary_tries from core.task_search where task_id = $1", [t]))[0]).toEqual({ summary: null, summary_tries: 1 });
  expect((await s.find("zeppelin")).rows).toEqual([]);
  await w.q("update core.task_search set summary_after = null where task_id = $1", [t]);
  state.fail = false;
  await s.indexer.pass();
  expect(m.asked).toHaveLength(2);
  expect(m.asked[1]).toContain("Match the invoices");
  // Reasoning would eat the output cap: the call asks for none.
  expect(m.efforts).toEqual(["none", "none"]);
  expect((await w.q("select summary, tags from core.task_search where task_id = $1", [t]))[0]).toEqual({ summary: "Reconciled the quarterly zeppelin ledger.", tags: ["finance", "ledger"] });
  expect((await s.find("zeppelin")).rows.map((x) => x.id)).toEqual([t]);
  // The task's own words unchanged: nothing is summarised again. A change of words drops the old summary and the pass writes a new one.
  await s.indexer.pass();
  expect(m.asked).toHaveLength(2);
  await w.tx((x) => comment(x, t, { body: "paid in full", by: w.owner }));
  await s.indexer.pass();
  expect(m.asked).toHaveLength(3);
  // Off: the next pass rebuilds the row without its summary.
  state.on = false;
  await s.indexer.pass();
  expect((await w.q("select summary from core.task_search where task_id = $1", [t]))[0]).toEqual({ summary: null });
  expect((await s.find("zeppelin")).rows).toEqual([]);
  expect((await s.find("invoice")).rows.map((x) => x.id)).toEqual([t]);
});

test("a routine's feed task is found by its words and never summarised or embedded", async () => {
  const m = summarizer({ on: true, fail: false });
  const s = await setup({ summaries: m.summaries });
  const t = await s.task("Invoice intake");
  await w.q(`update core.tasks set created_by = '{"kind": "schedule", "standing": true}' where id = $1`, [t]);
  await s.indexer.pass();
  expect(m.asked).toEqual([]);
  expect(s.fake.requests).toHaveLength(0);
  expect((await s.find("invoice")).rows.map((x) => x.id)).toEqual([t]);
});

test("a row indexed before summaries existed is summarised once they are on, and a bad answer costs its charge and backs off", async () => {
  const state = { on: false, fail: false };
  const m = summarizer(state);
  const s = await setup({ embeddings: false, summaries: m.summaries });
  const t = await s.task("Invoice reconciliation");
  await s.indexer.pass();
  await w.q("update core.task_search set base_hash = null where task_id = $1", [t]);
  state.on = true;
  await s.indexer.pass();
  expect((await w.q("select summary is not null as has, base_hash is not null as hashed from core.task_search where task_id = $1", [t]))[0]).toEqual({ has: true, hashed: true });
  // An answer that is no summary is paid for as the vendor charged it, and the row waits before the next try.
  m.summaries.models.turn = async () => ({ value: { kind: "final", text: "not json", output: [] }, receipt: { model: "cheap/model", tokens: { input: 1, cached: 0, output: 1 }, costUsd: 0.5 } });
  await w.tx((x) => comment(x, t, { body: "paid", by: w.owner }));
  await s.indexer.pass();
  expect((await w.q("select summary_tries from core.task_search where task_id = $1", [t]))[0]).toEqual({ summary_tries: 1 });
  expect(Number((await w.q("select coalesce(sum(cost_usd), 0) as c from core.spend where component = 'search' and cost_usd >= 0.5"))[0].c)).toBeGreaterThanOrEqual(0.5);
});

// What a summary call bought commits with its charge: a summary that cannot be stored leaves the charge reserved for the
// reconciler, never settled with nothing to show for it.
test("a summary's charge settles in the transaction that stores it", async () => {
  const state = { on: true, fail: false };
  const m = summarizer(state);
  const s = await setup({ embeddings: false, summaries: m.summaries });
  const t = await s.task("Ledger close");
  // Postgres refuses a NUL in text, so the summary's write fails after the answer came back.
  m.summaries.models.turn = async () => ({ value: { kind: "final", text: JSON.stringify({ summary: "bad\u0000byte" }), output: [] }, receipt: { model: "cheap/model", tokens: { input: 1, cached: 0, output: 1 }, costUsd: 0.5 } });
  await s.indexer.pass().catch(() => undefined);
  expect((await w.q("select summary from core.task_search where task_id = $1", [t]))[0]).toEqual({ summary: null });
  expect(await w.q("select status from core.spend where component = 'search' and effect_key like 'summary:%'")).toEqual([{ status: "reserved" }]);
});

test("a task no event named is indexed, and hidden text never reaches the index or a model", async () => {
  const state = { on: true, fail: false };
  const m = summarizer(state);
  const s = await setup({ summaries: m.summaries });
  const t = await s.task("Quarterly invoice run", "Pay the suppliers.\n<!-- aidenhq-secret: hunter2 -->");
  await s.indexer.pass();
  await w.q("delete from core.task_search where task_id = $1", [t]);
  // Tasks no event names are looked for once per process, when the indexer first reads the workspace.
  await s.indexer.pass();
  expect((await s.find("suppliers")).rows).toEqual([]);
  const restarted = startSearchIndexer(w.core.store, s.ports, { clock: dueClock(w.core.store.pool, { tickMs: 3_600_000 }) });
  closers.push(() => restarted.close());
  await restarted.pass();
  expect((await s.find("suppliers")).rows.map((x) => x.id)).toEqual([t]);
  expect((await s.find("hunter2")).rows).toEqual([]);
  expect(m.asked.join()).not.toContain("hunter2");
  // (The query the test typed is embedded too: only the task documents count.)
  expect(s.fake.requests.flatMap((q) => q.input).filter((x) => x.startsWith("T-1 ")).join()).not.toContain("hunter2");
});

test("while the embedder is not ready nothing is reserved, sent or marked failed", async () => {
  let ready = false;
  const s = await setup({ ready: () => ready });
  const t = await s.task("Invoice reconciliation");
  await s.indexer.pass();
  expect(s.fake.requests).toHaveLength(0);
  expect((await w.q("select embed_tries from core.task_search where task_id = $1", [t]))[0]).toEqual({ embed_tries: 0 });
  expect((await w.q("select count(*)::int as n from core.spend where component = 'search'"))[0].n).toBe(0);
  ready = true;
  await s.indexer.pass();
  expect(s.fake.requests).toHaveLength(1);
});

test("a rebuild that finds nothing changed writes nothing, and a change writes the row", async () => {
  const s = await setup({ embeddings: false });
  const t = await s.task("Invoice reconciliation", "Match the invoices.");
  await s.indexer.pass();
  const version = async () => (await w.q("select xmin::text as v, updated_at from core.task_search where task_id = $1", [t]))[0];
  const before = await version();
  await w.core.store.tx((tx) => indexTask(tx, w.ws, t));
  await s.indexer.pass();
  expect(await version()).toEqual(before);
  await w.tx((x) => comment(x, t, { body: "paid in full", by: w.owner }));
  await s.indexer.pass();
  expect((await version())?.v).not.toBe(before?.v);
});

test("the summary pass moves past rows that fell behind their task, and covers only open or recently closed tasks", async () => {
  const state = { on: false, fail: false };
  const m = summarizer(state);
  const s = await setup({ embeddings: false, summaries: m.summaries });
  const stale: string[] = [];
  for (let i = 0; i < 11; i++) stale.push(await s.task(`Stale task ${i}`, "first words"));
  const old = await s.task("Closed long ago", "done and dusted");
  const recent = await s.task("Closed yesterday", "done and dusted");
  await s.indexer.pass();
  await w.tx((x) => close(x, old, "done", w.owner));
  await w.tx((x) => close(x, recent, "done", w.owner));
  await w.q("update core.tasks set closed_at = now() - interval '31 days' where id = $1", [old]);
  await w.q("update core.tasks set closed_at = now() - interval '1 day' where id = $1", [recent]);
  // The words of every open task move on with no event: more rows behind their task than one batch holds.
  await w.q("update core.tasks set body = 'second words' where id = any($1::uuid[])", [stale]);
  state.on = true;
  await s.indexer.pass();
  await s.indexer.pass();
  const summarised = (await w.q("select task_id from core.task_search where summary is not null")).map((r) => r.task_id).sort();
  expect(summarised).toEqual([...stale, recent].sort());
  expect(m.asked.join()).toContain("second words");
});

test("the due check alone tries an embedding and a summary again once their backoff ends", async () => {
  const state = { on: true, fail: true };
  const s = await setup({ summaries: summarizer(state).summaries, clock: { tickMs: 20, backstopMs: 3_600_000 } });
  s.fake.state.fail = true;
  const t = await s.task("Invoice reconciliation");
  const row = async () => (await w.q("select embed_tries, summary_tries, embedding is not null as embedded, summary from core.task_search where task_id = $1", [t]))[0];
  await until("both back off", async () => ((r) => Number(r?.embed_tries) > 0 && Number(r?.summary_tries) > 0)(await row()));
  s.fake.state.fail = state.fail = false;
  await w.q("update core.task_search set embed_after = now(), summary_after = now() where task_id = $1", [t]);
  await until("both land", async () => ((r) => r?.embedded === true && r.summary !== null)(await row()));
});

test("a rebuild drops a summary written for older words, even when the task is outside the summary window", async () => {
  const state = { on: true, fail: false };
  const m = summarizer(state);
  const s = await setup({ embeddings: false, summaries: m.summaries });
  const other = await w.agent("auditor");
  const t = await s.task("Invoice reconciliation", "Match the invoices to the bank statement.");
  await s.indexer.pass();
  expect((await w.q("select summary from core.task_search where task_id = $1", [t]))[0]?.summary).toBe("Reconciled the quarterly zeppelin ledger.");
  await w.tx((x) => close(x, t, "done", w.owner));
  await w.q("update core.tasks set closed_at = now() - interval '40 days' where id = $1", [t]);
  const asked = m.asked.length;
  // An agent's comment does not reopen a closed task, so it stays outside the summary window while its text changes.
  await w.tx((x) => comment(x, t, { body: "paid in full", by: { kind: "agent", agent: other, attempt: AttemptId.parse(crypto.randomUUID()) } }));
  await s.indexer.pass();
  // Outside the window the pass asks nothing, so the rebuild itself must drop the summary written for the old words.
  expect(m.asked).toHaveLength(asked);
  expect((await w.q("select summary, tags, summary_of from core.task_search where task_id = $1", [t]))[0]).toEqual({ summary: null, tags: null, summary_of: null });
  expect((await s.find("zeppelin")).rows).toEqual([]);
  expect((await s.find("paid")).rows.map((x) => x.id)).toEqual([t]);
});

test("a task's close time is set on close and cleared on reopen", async () => {
  const s = await setup({ embeddings: false });
  const t = await s.task("Closing task");
  const closedAt = async () => (await w.q("select closed_at from core.tasks where id = $1", [t]))[0]?.closed_at;
  expect(await closedAt()).toBeNull();
  await w.tx((x) => close(x, t, "done", w.owner));
  expect(await closedAt()).toBeInstanceOf(Date);
  await w.tx((x) => reopen(x, t, { by: w.owner, authority: "owner" }));
  expect(await closedAt()).toBeNull();
});

test("the blocked keyword finds an open task while a blocker is open and stops matching once the last one closes", async () => {
  const s = await setup({ embeddings: false });
  const waiting = await s.task("quarterly planning");
  const first = await s.task("first prerequisite");
  const second = await s.task("second prerequisite");
  await s.indexer.pass();
  expect((await s.find("blocked")).rows).toEqual([]);
  expect(await w.tx((x) => block(x, waiting, [first, second], { actor: w.owner, authority: "owner" }))).toEqual({ ok: true });
  await s.indexer.pass();
  expect((await s.find("blocked")).rows.map((r) => r.id)).toEqual([waiting]);
  await w.tx((x) => close(x, first, "done", w.owner));
  await s.indexer.pass();
  expect((await s.find("blocked")).rows.map((r) => r.id)).toEqual([waiting]);
  await w.tx((x) => close(x, second, "done", w.owner));
  await s.indexer.pass();
  expect((await s.find("blocked")).rows).toEqual([]);
});

test("a task blocked before the keyword existed gets it when the indexer starts", async () => {
  const s = await setup({ embeddings: false });
  const waiting = await s.task("quarterly planning");
  const first = await s.task("prerequisite");
  await w.tx((x) => block(x, waiting, [first], { actor: w.owner, authority: "owner" }));
  await s.indexer.pass();
  await w.q("update core.task_search set tsv = to_tsvector('simple', 'quarterly planning') where task_id = $1", [waiting]);
  expect((await s.find("blocked")).rows).toEqual([]);
  const later = startSearchIndexer(w.core.store, s.ports, { clock: dueClock(w.core.store.pool, { tickMs: 3_600_000 }) });
  closers.push(() => later.close());
  await later.pass();
  expect((await s.find("blocked")).rows.map((r) => r.id)).toEqual([waiting]);
});
