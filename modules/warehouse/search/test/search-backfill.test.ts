// Task search (search.ts) against real Postgres SQL, continued: backfill, facts, summaries and the reconcile pass. See search.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { embeddingsReady, gatewayModels } from "../src/search.ts";
import { issue, setup } from "./search-kit.ts";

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
