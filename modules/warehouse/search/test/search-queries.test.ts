// Task search (search.ts) against real Postgres SQL, continued: deletion and query ranking. See search.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PER_SIDE } from "../src/search.ts";
import { issue, setup } from "./search-kit.ts";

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
