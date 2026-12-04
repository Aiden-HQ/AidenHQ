// Task search (search.ts) against real Postgres SQL (PGlite with pgvector): the rebuild's generation guard and idempotency, and a
// failing embedding model. search-queries.test.ts and search-backfill.test.ts hold the rest, on search-kit.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { issue, setup } from "./search-kit.ts";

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
