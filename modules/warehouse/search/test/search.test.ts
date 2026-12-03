// Task search (search.ts) against real Postgres SQL (PGlite with pgvector): the rebuild's generation guard and idempotency,
// deletion only on a confirmed 404, keyword and meaning hits together with summaries off, and a failed query embedding
// answering with keyword hits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PER_SIDE, createSearch, embeddingsReady, gatewayModels, type Issue, type Models } from "../src/search.ts";

async function setup({ issues, failEmbed = () => false, listFails = () => false, hang = () => false, facts = async () => ({ facts: [], tail: 0 }), summarize, slowEmbed, reconcileTimeoutMs, embeddings = { on: true }, record }: { record?: (p: { rows: number; error: string | null }) => Promise<void>; embeddings?: { on: boolean }; issues: Map<string, Issue>; failEmbed?: (texts: string[]) => boolean; listFails?: (offset: number) => boolean; hang?: () => boolean; reconcileTimeoutMs?: number; facts?: Parameters<typeof createSearch>[0]["facts"]; summarize?: () => Models["summarize"]; slowEmbed?: () => Promise<void> }) {
  const pg = new PGlite({ extensions: { vector } });
  await pg.exec("CREATE EXTENSION vector; CREATE SCHEMA src_meta; CREATE SEQUENCE src_meta.seq; CREATE SCHEMA src_tasks;");
  const db = new DatabaseSync(":memory:");
  let t = Date.parse("2026-11-23T10:00:00Z");
  const embeds: string[][] = [];
  // Meaning, faked: one axis per topic, so "critique" is near a code-review task without sharing a word with it.
  const axis = (s: string) => [/review|critique/i.test(s) ? 1 : 0, /kernel|scheduler/i.test(s) ? 1 : 0, 0.05];
  const models: Models = {
    model: "acme/embed-1", threshold: 0.8,
    embed: async (texts) => { embeds.push(texts); await slowEmbed?.(); if (failEmbed(texts)) throw new Error("upstream down"); return texts.map(axis); },
  };
  const search = createSearch({
    db, facts, sql: () => pg as never, migrate: (ddl) => pg.exec(ddl).then(() => undefined), embeddings: () => embeddings.on, record, models: () => ({ ...models, ...(summarize?.() ? { summarize: summarize() } : {}) }), now: () => t, reconcileTimeoutMs,
    cp: {
      company: async () => "co-1",
      issue: async (id) => issues.get(id) ?? null,
      comments: async () => [],
      list: async (_c, offset, limit) => { if (hang()) return new Promise<Issue[]>(() => {}); if (listFails(offset)) throw new Error("control plane 502"); return [...issues.values()].slice(offset, offset + limit); },
    },
    local: async () => ({ prs: [], paths: [], final: "" }), agentName: async () => null, projectName: async () => null,
  });
  const drain = async () => { t += 60_000; while (await search.tick()) t += 60_000; };
  return { pg, db, search, embeds, drain, advance: (ms: number) => (t += ms), now: () => t };
}

const issue = (id: string, title: string, over: Partial<Issue> = {}): Issue => ({ id, companyId: "co-1", identifier: `WOR-${id.slice(-2)}`, title, description: "", status: "todo", updatedAt: "2026-11-23T09:00:00Z", ...over });

test("a rebuild is idempotent, and an older generation never overwrites a newer row", async () => {
  const issues = new Map([["t-01", issue("t-01", "Code-review lens for module repos")]]);
  const { pg, search, embeds, drain } = await setup({ issues });
  search.mark("t-01");
  await drain();
  const row = async () => (await pg.query<{ title: string; gen: number; has: boolean }>("SELECT title, gen, embedding IS NOT NULL AS has FROM src_tasks.task_search WHERE task_id = 't-01'")).rows[0]!;
  assert.deepEqual({ ...(await row()), gen: undefined }, { title: "Code-review lens for module repos", gen: undefined, has: true });
  const first = Number((await row()).gen);
  // Unchanged input: rebuilt at a newer generation without asking for the embedding again.
  search.mark("t-01");
  await drain();
  assert.equal(embeds.length, 1);
  assert.ok(Number((await row()).gen) > first);
  // A late answer from an older generation changes nothing.
  issues.set("t-01", issue("t-01", "Stale title"));
  await search.rebuild("t-01", first);
  assert.equal((await row()).title, "Code-review lens for module repos");
});

test("a failed embed still indexes the row for keywords and comes back for its vector", async () => {
  const issues = new Map([["t-02", issue("t-02", "Kernel scheduler drains on restart")]]);
  let down = true;
  const { search, drain, advance } = await setup({ issues, failEmbed: () => down });
  search.mark("t-02");
  await drain();
  assert.equal(search.pending(), 1, "still dirty");
  down = false;
  const hit = await search.search("scheduler");
  assert.deepEqual(hit.hits.map((h) => h.identifier), ["WOR-02"]);
  advance(3600_000);
  await drain();
  assert.equal(search.pending(), 0);
  assert.deepEqual((await search.search("restart policies of the kernel")).hits.map((h) => h.identifier), ["WOR-02"], "a meaning hit once the vector landed");
});

test("a failing embedding model is recorded as a failed pass, and a working one clears it", async () => {
  const issues = new Map([["t-02", issue("t-02", "Kernel scheduler drains on restart")]]);
  let down = true;
  const passes: { rows: number; error: string | null }[] = [];
  const { search, drain, advance } = await setup({ issues, failEmbed: () => down, record: async (p) => void passes.push(p) });
  search.mark("t-02");
  await drain();
  assert.match(passes.at(-1)!.error ?? "", /the embedding model fails: upstream down/);
  down = false;
  advance(3600_000);
  await drain();
  assert.deepEqual(passes.at(-1), { rows: 1, error: null });
});

test("one task the provider rejects is not a model outage: the probe still embeds, so no failed pass", async () => {
  const issues = new Map([["t-02", issue("t-02", "Kernel scheduler drains on restart")], ["t-03", issue("t-03", "Warehouse backups")]]);
  const passes: { rows: number; error: string | null }[] = [];
  // Only t-02's document is refused (too long, a bad character): the model works for everything else.
  const { search, drain } = await setup({ issues, failEmbed: (texts) => texts[0]!.includes("Kernel scheduler"), record: async (p) => void passes.push(p) });
  search.mark("t-02");
  search.mark("t-03");
  await drain();
  assert.ok(passes.length > 0 && passes.every((p) => p.error === null), "no failed pass for one bad item");
  assert.equal(search.pending(), 1, "the rejected task is still retried");
});

test("a model that dies with nothing to rebuild is reported from a query's failure, which still answers keyword hits", async () => {
  const issues = new Map([["t-05", issue("t-05", "Code-review lenses")]]);
  const passes: { rows: number; error: string | null }[] = [];
  let down = false;
  const { search, drain, advance } = await setup({ issues, failEmbed: () => down, record: async (p) => void passes.push(p) });
  search.mark("t-05");
  await drain();
  down = true;
  const r = await search.search("lenses review");
  assert.deepEqual({ semantic: r.semantic, hits: r.hits.map((h) => h.identifier) }, { semantic: false, hits: ["WOR-05"] });
  advance(3600_000);
  await drain();
  assert.match(passes.at(-1)!.error ?? "", /the embedding model fails: upstream down/, "a query-only outage reaches the health signal");
});

test("deletion needs a complete listing and a 404; a late write can't bring a tombstone back", async () => {
  const issues = new Map([["t-03", issue("t-03", "Warehouse backups")], ["t-04", issue("t-04", "Review the board")]]);
  let failing = false;
  const { pg, search, drain } = await setup({ issues, listFails: (offset) => failing && offset === 0 });
  search.mark("t-03");
  search.mark("t-04");
  await drain();
  const gone = issues.get("t-03")!;
  issues.delete("t-03");
  failing = true;
  assert.deepEqual(await search.reconcile(), { listed: 0, marked: 0, complete: false }, "a failed listing marks nothing");
  failing = false;
  assert.equal((await search.reconcile()).complete, true);
  await drain();
  const live = async () => (await pg.query<{ task_id: string }>("SELECT task_id FROM src_tasks.task_search WHERE NOT deleted ORDER BY 1")).rows.map((r) => r.task_id);
  assert.deepEqual(await live(), ["t-04"], "t-03 confirmed gone");
  issues.set("t-03", gone);
  await search.rebuild("t-03", 1);
  assert.deepEqual(await live(), ["t-04"], "an older generation can't resurrect it");
});

test("keyword and meaning hits come back together with summaries off; a failed query embedding keeps the keyword hits", async () => {
  const issues = new Map([["t-05", issue("t-05", "Code-review lenses")], ["t-06", issue("t-06", "Critique module for pull requests")], ["t-07", issue("t-07", "Kernel restarts")]]);
  let queryDown = false;
  const { search, drain } = await setup({ issues, failEmbed: (texts) => queryDown && texts[0] === "lenses review" });
  for (const id of issues.keys()) search.mark(id);
  await drain();
  const both = await search.search("lenses review");
  assert.equal(both.semantic, true);
  assert.deepEqual(both.hits.map((h) => h.identifier).sort(), ["WOR-05", "WOR-06"], "WOR-05 by its words, WOR-06 by meaning");
  assert.equal(both.hits[0]!.identifier, "WOR-05", "matched both ways, it ranks first");
  queryDown = true;
  const words = await search.search("lenses review");
  assert.deepEqual({ semantic: words.semantic, hits: words.hits.map((h) => h.identifier) }, { semantic: false, hits: ["WOR-05"] });
  assert.deepEqual((await search.search("WOR-0")).hits.map((h) => h.identifier).sort(), ["WOR-05", "WOR-06", "WOR-07"], "a half-typed identifier is a prefix");
});

test("keyword mode: no embed, no requeue, later pages served", async () => {
  const issues = new Map([["t-05", issue("t-05", "Code-review lenses")], ["t-06", issue("t-06", "Critique module for pull requests")]]);
  for (let i = 10; i < 14; i++) issues.set(`t-${i}`, issue(`t-${i}`, `Review item ${i}`, { status: "done", completedAt: `2026-11-0${i - 9}T00:00:00Z` }));
  const emb = { on: false };
  const { search, drain, embeds, pg } = await setup({ issues, embeddings: emb });
  for (const id of issues.keys()) search.mark(id);
  await drain();
  assert.equal(search.pending(), 0, "a missing vector never requeues");
  const first = await search.search("review", { closedBefore: "2026-12-01T00:00:00Z", limit: 2 });
  const later = await search.search("review", { closedBefore: "2026-12-01T00:00:00Z", limit: 2, after: first.next! });
  assert.deepEqual({ embeds: embeds.length, semantic: first.semantic, later: later.semantic, served: later.done.length }, { embeds: 0, semantic: false, later: false, served: 2 });
  emb.on = true;
  await drain();
  assert.equal(embeds.length, issues.size, "when an embedding model appears the rows get vectors");
  assert.equal((await pg.query("SELECT 1 FROM src_tasks.task_search WHERE embedding IS NULL")).rows.length, 0);
});

test("tasks closed before the window page out newest first by a cursor", async () => {
  const closed = (id: string, at: string) => issue(id, "Lens cleanup", { status: "done", completedAt: at, updatedAt: at });
  const issues = new Map([["t-10", issue("t-10", "Lens work in progress")], ["t-11", closed("t-11", "2026-09-01T00:00:00Z")], ["t-12", closed("t-12", "2026-10-01T00:00:00Z")], ["t-13", closed("t-13", "2026-08-01T00:00:00Z")], ["t-14", closed("t-14", "2026-11-22T00:00:00Z")]]);
  const { search, drain } = await setup({ issues });
  for (const id of issues.keys()) search.mark(id);
  await drain();
  const first = await search.search("lens", { closedBefore: "2026-11-21T00:00:00Z", limit: 2 });
  assert.deepEqual(first.hits.map((h) => h.id).sort(), ["t-10", "t-14"]);
  assert.deepEqual(first.recent.map((h) => h.id), ["t-14"], "a close inside the window comes as a card too");
  assert.deepEqual(first.done.map((h) => h.id), ["t-12", "t-11"]);
  const rest = await search.search("lens", { closedBefore: "2026-11-21T00:00:00Z", limit: 2, after: first.next! });
  assert.deepEqual({ done: rest.done.map((h) => h.id), next: rest.next }, { done: ["t-13"], next: null });
});

test("each side brings its best PER_SIDE, so a word every task shares doesn't return them all", async () => {
  const issues = new Map(Array.from({ length: PER_SIDE + 5 }, (_, i) => { const id = `t-${String(100 + i)}`; return [id, issue(id, `Review lens ${i}`, { identifier: `WOR-${100 + i}` })] as const; }));
  const { search, drain } = await setup({ issues });
  for (const id of issues.keys()) search.mark(id);
  await drain();
  assert.equal((await search.search("lens")).hits.length, PER_SIDE, "keyword side");
  assert.equal((await search.search("critique")).hits.length, PER_SIDE, "meaning side");
  // Older closes that outrank them take none of the hits' room: each gets its own best PER_SIDE.
  for (const id of [...issues.keys()].slice(0, PER_SIDE)) issues.set(id, { ...issues.get(id)!, title: "Review lens lens lens", status: "done", completedAt: "2026-09-01T00:00:00Z" });
  for (const id of issues.keys()) search.mark(id);
  await drain();
  const r = await search.search("lens", { closedBefore: "2026-11-21T00:00:00Z", limit: 100 });
  assert.deepEqual({ hits: r.hits.length, done: r.done.length }, { hits: 5, done: PER_SIDE });
});

test("a task whose identifier is the query ranks first and meaning brings nothing; a term's words match as a phrase", async () => {
  const issues = new Map([
    ["t-20", issue("t-20", "Kernel scheduler", { identifier: "REVIEW-1" })],
    ["t-21", issue("t-21", "Lens work after REVIEW-1", { identifier: "REVIEW-10", description: "Follows REVIEW-1." })],
    ["t-22", issue("t-22", "Code review lenses", { identifier: "WOR-22" })],
    ["t-23", issue("t-23", "task_wait answers early", { identifier: "WOR-23" })],
    ["t-24", issue("t-24", "A task that should wait_code-review", { identifier: "WOR-24" })],
    ["t-25", issue("t-25", "Wait for code review", { identifier: "WOR-25" })],
  ]);
  const { search, drain } = await setup({ issues });
  for (const id of issues.keys()) search.mark(id);
  await drain();
  // "REVIEW-1" is near WOR-22 in (fake) meaning; its own task and the tasks citing it are what it finds.
  assert.deepEqual((await search.search("REVIEW-1")).hits.map((h) => h.identifier), ["REVIEW-1", "REVIEW-10"]);
  assert.deepEqual((await search.search("task_wait")).hits.map((h) => h.identifier), ["WOR-23"], "not task and wait anywhere");
  assert.deepEqual((await search.search("code-rev", { keyword: true })).hits.map((h) => h.identifier).sort(), ["WOR-22", "WOR-24", "WOR-25"], "a half-typed compound is a prefix");
  assert.deepEqual((await search.search("wait_code-review", { keyword: true })).hits.map((h) => h.identifier), ["WOR-24"], "as typed, not with a gap");
  assert.deepEqual((await search.search("code-review", { keyword: true })).hits.map((h) => h.identifier).sort(), ["WOR-22", "WOR-24", "WOR-25"], "a compound finds its words spaced too");
});

test("live changes go before the backfill, and a fresh edit pulls a backed-off retry forward", async () => {
  const issues = new Map(Array.from({ length: 30 }, (_, i) => [`t-${20 + i}`, issue(`t-${20 + i}`, `Backlog item ${i}`)] as const));
  let down = true;
  const { pg, db, search, advance, now } = await setup({ issues, failEmbed: (texts) => down && texts[0]!.includes("Flaky") });
  const title = async (id: string) => (await pg.query<{ title: string }>("SELECT title FROM src_tasks.task_search WHERE task_id = $1", [id])).rows[0]?.title;
  assert.equal((await search.reconcile()).marked, 30);
  // A task changed after the backfill was queued: the next tick (24 rebuilds) takes it first.
  issues.set("t-60", issue("t-60", "Flaky embed"));
  search.mark("t-60");
  advance(30_000);
  await search.tick();
  assert.equal(await title("t-60"), "Flaky embed");
  // Its embed failed: backed off (as after many failures, an hour). An edit brings it back within the quiet window.
  db.prepare("UPDATE search_dirty SET due = ? WHERE task = 't-60'").run(now() + 3600_000);
  down = false;
  issues.set("t-60", issue("t-60", "Renamed task"));
  search.mark("t-60");
  advance(30_000);
  await search.tick();
  await search.tick();
  assert.equal(await title("t-60"), "Renamed task");
});

test("an older closed hit carries its crew: the agents on its subtasks", async () => {
  const at = "2026-09-01T00:00:00Z";
  const issues = new Map([
    ["t-70", issue("t-70", "Lens rollout", { status: "done", completedAt: at, updatedAt: at, assigneeAgentId: "a-1" })],
    ["t-71", issue("t-71", "Part one", { parentId: "t-70", assigneeAgentId: "a-2" })],
    ["t-72", issue("t-72", "Part two", { parentId: "t-70", assigneeAgentId: "a-1" })],
  ]);
  const { search, drain } = await setup({ issues });
  for (const id of issues.keys()) search.mark(id);
  await drain();
  const r = await search.search("lens", { closedBefore: "2026-11-21T00:00:00Z" });
  assert.deepEqual(r.done.map((h) => [h.id, h.crew]), [["t-70", ["a-2"]]]);
});

test("a task.updated fact (a title edit) marks the task and it is rebuilt", async () => {
  const issues = new Map([["t-80", issue("t-80", "Old title")]]);
  const log: { seq: number; type: string; task: string | null }[] = [];
  const { pg, search, drain, advance } = await setup({ issues, facts: async (since) => ({ facts: log.filter((f) => f.seq > (since ?? 0)), tail: log.at(-1)?.seq ?? 0 }) });
  search.mark("t-80");
  await drain();
  await search.tick(); // the fact cursor starts at the tail
  issues.set("t-80", issue("t-80", "New title", { updatedAt: "2026-11-23T11:00:00Z" }));
  log.push({ seq: 1, type: "task.updated", task: "t-80" });
  await search.tick(); // follows the fact: marked, due after the quiet window
  advance(20_000);
  await drain();
  assert.equal((await pg.query<{ title: string }>("SELECT title FROM src_tasks.task_search WHERE task_id = 't-80'")).rows[0]!.title, "New title");
});

test("a queue behind the rows (a crash, a restored backup) moves past them instead of dropping the change", async () => {
  const issues = new Map([["t-90", issue("t-90", "Before", { status: "blocked" })]]);
  const { pg, db, search, drain } = await setup({ issues });
  search.mark("t-90");
  await drain();
  db.prepare("UPDATE search_meta SET v = '0' WHERE k = 'gen'").run(); // the counter starts over below the stored row
  issues.set("t-90", issue("t-90", "After", { status: "blocked" }));
  search.mark("t-90");
  await drain(); // refused by the stored row: marked again above it
  await drain();
  assert.equal((await pg.query<{ title: string }>("SELECT title FROM src_tasks.task_search WHERE task_id = 't-90'")).rows[0]!.title, "After");
  assert.equal(search.pending(), 0);
  assert.deepEqual((await search.search("blocked")).hits.map((h) => h.id), ["t-90"], "its status is a keyword");
});

test("a failed summary comes back for it, and turning summaries off redoes the summarized rows", async () => {
  const issues = new Map([["t-95", issue("t-95", "Summarize me")]]);
  let on = true, down = true;
  const summarize = async () => { if (down) throw new Error("timeout"); return { summary: "About lenses.", tags: ["lens"] }; };
  const { pg, search, drain, advance } = await setup({ issues, summarize: () => (on ? summarize : undefined) });
  search.mark("t-95");
  await drain();
  assert.equal(search.pending(), 1, "indexed, and back for its summary");
  down = false;
  advance(3600_000);
  await drain();
  const summary = async () => (await pg.query<{ summary: string | null }>("SELECT summary FROM src_tasks.task_search WHERE task_id = 't-95'")).rows[0]!.summary;
  assert.equal(await summary(), "About lenses.");
  on = false;
  assert.equal((await search.reconcile()).marked, 1);
  await drain();
  assert.equal(await summary(), null);
});

test("the backfill runs rebuilds in parallel, bounded, live changes first, each at its own generation", async () => {
  const issues = new Map(Array.from({ length: 40 }, (_, i) => [`t-${100 + i}`, issue(`t-${100 + i}`, `Backfill item ${i}`)] as const));
  let flying = 0, peak = 0;
  const { pg, search, advance } = await setup({ issues, slowEmbed: async () => { peak = Math.max(peak, ++flying); await new Promise((r) => setTimeout(r, 5)); flying--; } });
  assert.equal((await search.reconcile()).marked, 40);
  issues.set("t-200", issue("t-200", "Live edit"));
  search.mark("t-200");
  advance(60_000);
  assert.equal(await search.tick(), 41);
  assert.ok(peak > 1 && peak <= 8, `in flight at once: ${peak}`);
  const rows = (await pg.query<{ task_id: string; gen: number }>("SELECT task_id, gen FROM src_tasks.task_search ORDER BY gen")).rows;
  assert.equal(rows.length, 41);
  assert.equal(new Set(rows.map((r) => r.gen)).size, 41, "one generation per task");
  assert.equal(search.pending(), 0);
});

test("a summary the model cut off is a failure, and the request is role:default over responses", async () => {
  const bodies: any[] = [];
  const real = globalThis.fetch;
  let text = '{"summary": "Cut o';
  globalThis.fetch = (async (_u: unknown, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    const done = { type: "response.completed", response: { model: "m", output: [], usage: { input_tokens: 1, output_tokens: 1 } } };
    return new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\ndata: ${JSON.stringify(done)}\n\n`);
  }) as never;
  try {
    const m = gatewayModels({ url: "http://gw", token: () => "k", model: "acme/embed-1", threshold: 0.8, summaries: () => true })();
    await assert.rejects(m.summarize!("task text"), /cut off/);
    text = '{"summary":"Done.","tags":["a"]}';
    assert.deepEqual(await m.summarize!("task text"), { summary: "Done.", tags: ["a"] });
    assert.equal(bodies[0].model, "role:default");
    assert.ok(bodies[0].max_output_tokens >= 1000);
  } finally { globalThis.fetch = real; }
});

test("a reconcile pass that hangs is abandoned at its deadline and the next cycle runs it again", async () => {
  const issues = new Map([["t-300", issue("t-300", "Hung listing")]]);
  let hung = true;
  const { search } = await setup({ issues, hang: () => hung, reconcileTimeoutMs: 50 });
  await assert.rejects(search.reconcileDue(), /timed out/);
  hung = false;
  assert.deepEqual(await search.reconcileDue(), { listed: 1, marked: 1, complete: true });
});

test("a paused provider reads as no embeddings: keyword only, so a later page is never refused", () => {
  // The gateway's /api/v1/provider says an embedding model exists and is metered; a quota or auth pause still serves no call.
  assert.deepEqual(
    [embeddingsReady({ embeddings: true, state: "ready" }), embeddingsReady({ embeddings: true, state: "quota" }), embeddingsReady({ embeddings: true, state: "auth" }), embeddingsReady({ embeddings: false, state: "ready" }), embeddingsReady({})],
    [true, false, false, false, false],
  );
});
