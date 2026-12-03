// The event log (events.ts): batch ingest and push-back, summons' hand-backs, one selector within grants and scope, routine ranges.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createEvents, EventsError, JOB_GRACE_MS, QUEUE_EVENTS, RUN_MATCHED_BYTES, type GrantsTable } from "../src/events.ts";
import { openEventsDb, type EventsDb } from "../src/events-db.ts";
import { matches } from "../sdk/src/selector.ts";

const R1 = "11111111-1111-4111-8111-111111111111", R2 = "22222222-2222-4222-8222-222222222222";
const ev = (id: string, o: Record<string, unknown> = {}) => ({ connection: "slack", resource: "C1", id, kind: "message", author: "U1", text: `hello ${id}`, ...o });

async function rig(o: { pending?: () => { events: number; bytes: number }; replay?: (c: any, url: string, body: { since: string; run: string }) => Promise<{ status: number; json: unknown }> } = {}) {
  let t = Date.parse("2026-11-30T10:00:00Z");
  const dir = mkdtempSync(join(tmpdir(), "events-"));
  const store: EventsDb = openEventsDb({ file: join(dir, "events.db"), now: () => t, pruneEveryMs: 3_600_000 });
  if (o.pending) store.pending = o.pending;
  const grants: GrantsTable = {
    agents: { a1: { key: "triage", tools: { slack: ["slack_read_channel"] } }, a2: { key: "watch", tools: { slack: ["slack_read_channel"] } } } as never,
    routine_events: {
      [R1]: { key: "slack-triage", agent: "a1", live: true, selector: { connection: "slack", resource: "*", kind: ["message"], bot: false } },
      [R2]: { key: "digest", agent: "a2", live: false, selector: { connection: "slack", resource: ["C1"], contains: ["deploy"] } },
    },
  };
  const subs: Record<string, Record<string, any>> = { ship: { github: { connection: "github", resource: "*", kind: ["push"] } }, watcher: { slack: { connection: "slack", resource: "*" } } };
  const issues = new Map<string, string>();
  const runs: { routine: string; key: string }[] = [];
  let answer: (key: string) => Promise<{ status: number; issue?: string }> = async (key) => { issues.set(`task-${key}`, "todo"); return { status: 201, issue: `task-${key}` }; };
  let routineLookup: (id: string) => Promise<{ status: string; assignee: string } | undefined> = async (id) => ({ status: "active", assignee: id === R2 ? "a2" : "a1" });
  const kdb = new DatabaseSync(":memory:");
  // kernel.db's jobs (jobs.ts): a task's run as the sweep reads it. A row's state is what admission/jobs.ts write.
  kdb.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, task TEXT NOT NULL, identifier TEXT, state TEXT NOT NULL, at INTEGER NOT NULL DEFAULT 0, acked INTEGER)");
  kdb.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT NOT NULL, agent TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', job TEXT)");
  // `acked`: the dispatcher has settled an ended job (posted its outcome or armed its retry). An admitted/running row is never acked.
  const job = (task: string, state: string, identifier = task, acked: number | null = ["admitted", "running"].includes(state) ? null : 1) =>
    void kdb.prepare("INSERT INTO jobs (id, task, identifier, state, acked) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET state = excluded.state, acked = excluded.acked").run(`j-${task}`, task, identifier, state, acked);
  const wake = (task: string, state = "open", job: string | null = null) => void kdb.prepare("INSERT OR REPLACE INTO wakes (key, task, agent, state, job) VALUES (?, ?, 'a1', ?, ?)").run(`w-${task}`, task, state, job);
  const events = createEvents({
    store, db: kdb, grants: () => grants, subscriptions: () => subs,
    connections: () => ({ slack: { module: "slack", events: { reads: ["slack_read_channel"], reconcile: "http://slack-live:8090/reconcile" } } as never, github: { module: "github", events: { reads: ["github_read"] } } as never }),
    ...(o.replay ? { replay: o.replay } : {}),
    run: async (routineId, key) => { runs.push({ routine: routineId, key }); return answer(key); },
    routine: (id) => routineLookup(id),
    issue: async (id) => (issues.has(id) ? { status: issues.get(id)! } : undefined),
    summon: { attests: () => true, claim: () => false, claimed: () => {} },
    now: () => t,
  });
  await events.activate();
  const done = async () => { events.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); };
  const post = (module: string, ...list: unknown[]) => events.ingest(module, { events: list });
  return { events, store, kdb, grants, subs, issues, runs, job, wake, post, done, tick: (ms: number) => void (t += ms), answer: (f: typeof answer) => void (answer = f), routine: (f: typeof routineLookup) => void (routineLookup = f) };
}
const status = async (f: () => unknown) => { try { await f(); } catch (e) { assert.ok(e instanceof EventsError, String(e)); return e.status; } return 200; };

test("a batch: valid events commit together, an invalid one is refused by index, a repeat is a duplicate", async () => {
  const r = await rig();
  try {
    const a = await r.post("slack", ev("e1"), { connection: "slack" }, ev("e2"));
    assert.deepEqual(a.results.map((x) => ("seq" in x ? "ok" : "refused" in x ? x.index : "dup")), ["ok", 1, "ok"]);
    assert.deepEqual((await r.post("slack", ev("e1"))).results, [{ id: "e1", duplicate: true }]);
    // Another module's connection refuses the whole batch; so does a body that isn't { events }.
    assert.equal(await status(() => r.post("github", ev("e3"))), 403);
    assert.equal(await status(() => r.events.ingest("slack", ev("e3"))), 422);
  } finally { await r.done(); }
});

test("over the queue the batch is 429: nothing claimed, nothing committed", async () => {
  const r = await rig({ pending: () => ({ events: QUEUE_EVENTS, bytes: 0 }) });
  try {
    let err: EventsError | undefined;
    try { await r.post("slack", ev("e1")); } catch (e) { err = e as EventsError; }
    assert.deepEqual([err?.status, err?.retry_after_s], [429, 2]);
    assert.equal((await r.store.call<{ tail: number }>("tail")).tail, 0);
  } finally { await r.done(); }
});

test("an edit and a delete are new events about the same object", async () => {
  const r = await rig();
  try {
    const a = await r.post("slack", ev("m1"), ev("m1:edit:5", { object: "m1", revision: "5" }), ev("m1:deleted", { object: "m1", deleted: true }));
    assert.deepEqual(a.results.map((x) => ("seq" in x ? x.seq : 0)), [1, 2, 3]);
    const page = await r.events.log("watcher", "slack", 0);
    assert.deepEqual(page.events.map((e) => [e.id, e.object ?? e.id, e.deleted ?? false]), [["m1", "m1", false], ["m1:edit:5", "m1", false], ["m1:deleted", "m1", true]]);
  } finally { await r.done(); }
});

test("a re-offer retried after a crash is appended once", async () => {
  const r = await rig();
  try {
    // Held (a summons took it): code readers see it flagged, the routine never.
    await r.post("slack", ev("h1", { to_agent: "*" }), ev("p1"));
    assert.deepEqual((await r.events.log("watcher", "slack", 0)).events.map((e) => [e.id, e.held ?? false]), [["h1", true], ["p1", false]]);
    await r.events.deliver(ev("h1"));
    await r.events.deliver(ev("h1"));
    assert.equal((await r.store.call<{ tail: number }>("tail")).tail, 3);
    // The watcher already had it (held): the hand-back is the routines' only.
    assert.deepEqual((await r.events.log("watcher", "slack", 2)).events, []);
  } finally { await r.done(); }
});

test("one matcher: kind, author, label, contains (any case), bot and data equality", () => {
  const e = { connection: "slack", resource: "C1", kind: "message", author: "U1", labels: ["x"], text: "Deploy is red", bot: false, data: { state: "open" } };
  assert.equal(matches({ connection: "slack", resource: "*", kind: ["push"] }, e), false);
  assert.equal(matches({ connection: "*", resource: "*", author: ["U2"] }, e), false);
  assert.equal(matches({ connection: "slack", resource: ["c1"], label: ["x"] }, e), true);
  assert.equal(matches({ connection: "slack", resource: "*", contains: ["DEPLOY"] }, e), true);
  assert.equal(matches({ connection: "slack", resource: "*", bot: true }, e), false);
  assert.deepEqual([matches({ connection: "slack", resource: "*", data: { state: "open" } }, e), matches({ connection: "slack", resource: "*", data: { merged: true } }, e)], [true, false]);
});

test("a sparse reader's watermark passes non-matches", async () => {
  const r = await rig();
  try {
    await r.events.log("ship", "github"); // registered at the tail (0)
    for (let i = 0; i < 6000; i += 500) await r.post("github", ...Array.from({ length: 500 }, (_, k) => ({ connection: "github", resource: "acme/a", id: `pr-${i + k}`, kind: "pull_request.opened" })));
    await r.post("github", { connection: "github", resource: "acme/a", id: "push-1", kind: "push" });
    const p1 = await r.events.log("ship", "github", 0);
    assert.deepEqual([p1.events.map((e) => e.id), p1.more], [["push-1"], false]);
    assert.equal(p1.next, 6001);
  } finally { await r.done(); }
});

test("a selector change resets the reader over a stale cursor: no retained events, a gap, and the reset cursor", async () => {
  const r = await rig();
  try {
    await r.post("slack", ev("e1"), ev("e2"), ev("e3"));
    const first = await r.events.log("watcher", "slack");
    assert.deepEqual([first.events, first.next], [[], 0], "a new reader starts at the live tail");
    r.subs.watcher!.slack = { connection: "slack", resource: "*", contains: ["hello"] };
    const reset = await r.events.log("watcher", "slack", first.next);
    assert.deepEqual([reset.events, reset.gap, reset.next], [[], true, 3], "the reset wins over the stale cursor");
    const cur = await r.store.call<{ acked: number }>("reader.get", { reader: "module:watcher:slack" });
    assert.equal(cur.acked, reset.next, "the reset cursor is kept, not overwritten by the stale after");
    // The next call sends the reset cursor, so it reads live events normally.
    await r.post("slack", ev("e4"));
    const live = await r.events.log("watcher", "slack", reset.next);
    assert.deepEqual([live.events.map((e) => e.id), live.gap, live.next], [["e4"], false, 4]);
  } finally { await r.done(); }
});

test("a reset by sync() before the module polls, or a retried lost reset, still keeps the stale cursor out", async () => {
  const r = await rig();
  try {
    await r.post("slack", ev("e1"), ev("e2"), ev("e3"));
    const first = await r.events.log("watcher", "slack");
    r.subs.watcher!.slack = { connection: "slack", resource: "*", contains: ["hello"] };
    // The kernel restarts or the config syncs before the module polls: the reset is the row's, not log()'s.
    await r.events.sync();
    const held = await r.events.log("watcher", "slack", first.next);
    assert.deepEqual([held.events, held.gap, held.next], [[], true, 3], "the sync's reset survives the module's stale cursor");
    // The reset answer is lost and the module retries the same stale cursor: no reset this call, but the row's fence still holds.
    const retried = await r.events.log("watcher", "slack", first.next);
    assert.deepEqual([retried.events, retried.gap, retried.next], [[], true, 3], "a retried stale cursor still gets the gap, not retained events");
    const cur = await r.store.call<{ acked: number }>("reader.get", { reader: "module:watcher:slack" });
    assert.equal(cur.acked, 3, "the reset cursor is kept");
    // The gap note clears after its day, while the reset rows are still retained: the cursor is the fence, not the note.
    await r.store.call("reader.put", { reader: "module:watcher:slack", set: { gap_at: null, gap_why: null } });
    const unmarked = await r.events.log("watcher", "slack", first.next);
    assert.deepEqual([unmarked.events, unmarked.gap, unmarked.next], [[], true, 3], "the stale cursor is fenced after the gap note clears");
    // The module takes the reset cursor: it reads live events and the fence is gone.
    await r.post("slack", ev("e4"));
    const live = await r.events.log("watcher", "slack", 3);
    assert.deepEqual([live.events.map((e) => e.id), live.gap, live.next], [["e4"], false, 4]);
    assert.deepEqual([(await r.events.log("watcher", "slack", 4)).events, live.gap], [[], false], "once the reset cursor is acknowledged, reads are normal again");
  } finally { await r.done(); }
});

test("a cursor past the tail after a selector reset resumes at the reset boundary, not the retained start", async () => {
  const r = await rig();
  try {
    await r.post("slack", ev("e1"), ev("e2"), ev("e3"));
    const first = await r.events.log("watcher", "slack");
    r.subs.watcher!.slack = { connection: "slack", resource: "*", contains: ["hello"] };
    // The reset is applied by sync() while the module is away; its own cursor is from another log (past this one's tail).
    await r.events.sync();
    const rewound = await r.events.log("watcher", "slack", 9999);
    assert.deepEqual([rewound.events, rewound.gap, rewound.next], [[], true, 3], "the fence wins over the past-tail rewind");
    assert.deepEqual((await r.events.log("watcher", "slack", rewound.next)).events, [], "nothing from before the reset is delivered");
    await r.post("slack", ev("e4"));
    assert.deepEqual((await r.events.log("watcher", "slack", rewound.next)).events.map((e) => e.id), ["e4"], "it reads live events from the boundary");
  } finally { await r.done(); }
});

test("a past-tail cursor with its own reset fence above the tail resumes at the retained start and clears the fence", async () => {
  const r = await rig();
  try {
    await r.post("slack", ev("e1"), ev("e2"), ev("e3"));
    // The reader's own cursor is from another log, above this one's tail; the selector change then records that same cursor as its
    // reset boundary, so the fence sits above the tail too and can never be acknowledged.
    await r.store.call("reader.put", { reader: "module:watcher:slack", set: { acked: 9999 } });
    r.subs.watcher!.slack = { connection: "slack", resource: "*", contains: ["hello"] };
    await r.events.sync();
    const fence = async () => r.store.call<number | null | undefined>("meta.get", { k: "reader.reset:module:watcher:slack" });
    const first = await r.events.log("watcher", "slack", 9999);
    assert.deepEqual([first.events, first.gap, first.next], [[], true, 0], "the cursor resumes at the retained start, never above the tail");
    assert.equal(await fence(), null, "a fence above the tail is dropped: no event can ever acknowledge it");
    assert.equal((await r.store.call<{ acked: number }>("reader.get", { reader: "module:watcher:slack" })).acked, 0, "the stored cursor is no longer past the tail");
    // The next call is an ordinary read: it delivers the retained rows and then the live ones.
    assert.deepEqual((await r.events.log("watcher", "slack", first.next)).events.map((e) => e.id), ["e1", "e2", "e3"]);
    await r.post("slack", ev("e4"));
    assert.deepEqual((await r.events.log("watcher", "slack", 3)).events.map((e) => e.id), ["e4"]);
  } finally { await r.done(); }
});

test("a reader recreated after a tidy is not rewound to an old reset fence", async () => {
  const r = await rig();
  try {
    await r.post("slack", ev("e1"), ev("e2"), ev("e3"));
    const first = await r.events.log("watcher", "slack");
    r.subs.watcher!.slack = { connection: "slack", resource: "*", contains: ["hello"] };
    // The reset is recorded, but the module never acknowledges it: the subscription is removed and its reader row tidied.
    await r.events.sync();
    delete r.subs.watcher!.slack;
    await r.events.sync();
    // Events arrive while the subscription is absent, then it is re-added and its reader recreated at the live tail.
    await r.post("slack", ev("e4"), ev("e5"));
    r.tick(2 * 3600_000);
    await r.events.sync();
    r.subs.watcher!.slack = { connection: "slack", resource: "*", contains: ["hello"] };
    await r.events.sync();
    const cur = await r.store.call<{ acked: number }>("reader.get", { reader: "module:watcher:slack" });
    assert.equal(cur.acked, 5, "the recreated reader starts at the live tail");
    // A poll with the old cursor answers the reader's own cursor, never the old fence: events from the absence stay unread.
    const page = await r.events.log("watcher", "slack", first.next);
    assert.deepEqual([page.events, page.gap, page.next], [[], true, 5], "the recreated reader is not rewound");
  } finally { await r.done(); }
});

test("a reader whose row only ever existed loses nothing when retention passes it: no gap, read false", async () => {
  const r = await rig();
  try {
    // The Steward's poll (GET /v1/events/readers) creates the row at the live tail; the module never reads its feed.
    assert.equal((await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!.read, false);
    await r.post("slack", ev("e1"), ev("e2"));
    r.tick(4 * 24 * 3600_000);
    await r.store.call("prune");
    assert.equal((await r.store.call<{ pruned: number }>("tail")).pruned, 2, "both events are past retention");
    const info = (await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!;
    assert.equal(info.read, false);
    assert.equal(info.gap, undefined, "a row that never read a page has nothing to lose");
    assert.equal(info.after, 2, "the cursor moves past retention silently");
    // The module's first read starts from there: it sees live events, not a gap for events it never wanted.
    await r.post("slack", ev("e3"));
    const page = await r.events.log("watcher", "slack", info.after);
    assert.deepEqual([page.events.map((e) => e.id), page.gap], [["e3"], false]);
  } finally { await r.done(); }
});

test("an upgraded module row is unknown: its existing retention note is kept, and no new one is recorded after the tidy clears it", async () => {
  const r = await rig();
  try {
    // An upgraded row: `read_at` is 0 (the migration could not tell whether it ever read). An earlier release recorded a retention gap.
    await r.events.readers();
    await r.post("slack", ev("e1"), ev("e2"));
    await r.store.call("reader.put", { reader: "module:watcher:slack", set: { read_at: 0, gap_at: Date.parse("2026-12-01T00:00:00Z"), gap_why: "retention" } });
    r.tick(4 * 24 * 3600_000);
    await r.store.call("prune");
    const kept = (await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!;
    assert.equal(kept.read, false);
    assert.equal(kept.unknown, true, "the migration marks it unknown");
    assert.equal(kept.gap?.why, "retention", "a pre-upgrade note is preserved, not retracted");
    assert.equal(kept.after, 2);
    // Once the 24-hour tidy clears that note, a further retention pass does not re-record it: only a row known to have read gets a new
    // retention gap. (No new evidence of loss is invented for a row the upgrade cannot classify.)
    await r.store.call("reader.tidy", { keep: ["module:watcher:slack"], gapsBefore: Date.parse("2026-12-02T00:00:00Z") });
    r.tick(1000);
    const cleared = (await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!;
    assert.equal(cleared.gap, undefined, "the cleared note does not re-file");
    // Its first read from the prune boundary sets read_at and finds no gap.
    const page = await r.events.log("watcher", "slack", 2);
    assert.deepEqual([page.events.map((e) => e.id), page.gap], [[], false]);
    assert.equal((await r.store.call<{ read_at: number | null }>("reader.get", { reader: "module:watcher:slack" })).read_at, Date.parse("2026-11-30T10:00:00Z") + 4 * 24 * 3600_000 + 1000, "the read set read_at");
  } finally { await r.done(); }
});

test("a routine that never read and fell past retention still records the gap: its first run consumes the backlog", async () => {
  const r = await rig();
  try {
    // The Steward's poll creates the paused digest routine's row at the tail; it never runs, so it never reads.
    const id = `routine:digest`;
    assert.equal((await r.events.readers()).find((x) => x.reader === id)!.read, false);
    await r.post("slack", ev("e1"), ev("e2"));
    r.tick(4 * 24 * 3600_000);
    await r.store.call("prune");
    const info = (await r.events.readers()).find((x) => x.reader === id)!;
    assert.equal(info.read, false, "it never acknowledged a page");
    assert.deepEqual(info.gap && [info.gap.why, info.after], ["retention", 2], "the routine lost its backlog and reports it");
  } finally { await r.done(); }
});

test("a reader that acknowledged a page and then fell behind retention still records the gap", async () => {
  const r = await rig();
  try {
    await r.post("slack", ev("e1"), ev("e2"));
    const page = await r.events.log("watcher", "slack", 0);
    assert.deepEqual([page.events.map((e) => e.id), page.next], [["e1", "e2"], 2]);
    assert.equal((await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!.read, true, "a page was read");
    // It is offline long enough for retention to pass its acknowledged cursor while more events arrive.
    r.tick(4 * 24 * 3600_000);
    await r.post("slack", ev("e3"));
    await r.store.call("prune");
    assert.equal((await r.store.call<{ pruned: number }>("tail")).pruned, 2);
    const info = (await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!;
    assert.equal(info.read, true);
    assert.deepEqual(info.gap && [info.gap.why, info.after], ["retention", 2], "the read reader's lost events are reported");
    assert.equal((await r.store.call<{ gap_why: string | null }>("reader.get", { reader: "module:watcher:slack" })).gap_why, "retention");
  } finally { await r.done(); }
});

test("a reset cursor still retained fences a stale cursor that is already below the prune boundary", async () => {
  const r = await rig();
  try {
    await r.post("slack", ev("e1"));
    r.tick(4 * 24 * 3600_000);
    const first = await r.events.log("watcher", "slack");
    await r.post("slack", ev("e2"), ev("e3"));
    r.subs.watcher!.slack = { connection: "slack", resource: "*", contains: ["hello"] };
    await r.events.sync();
    await r.store.call("prune");
    assert.equal((await r.store.call<{ pruned: number }>("tail")).pruned, 1, "e1 is past retention, e2 and e3 are not");
    const p = await r.events.log("watcher", "slack", first.next);
    assert.deepEqual([p.events, p.gap, p.next], [[], true, 3], "retention keeps the reset, it does not read e2/e3 under the stale cursor");
    assert.equal((await r.store.call<{ acked: number }>("reader.get", { reader: "module:watcher:slack" })).acked, 3, "the stale cursor does not rewind the reset");
  } finally { await r.done(); }
});

test("an ordinary lost-response retry reads again: only a selector/grants reset fences a cursor", async () => {
  const r = await rig();
  try {
    await r.events.log("watcher", "slack");
    await r.post("slack", ev("e1"), ev("e2"));
    const page = await r.events.log("watcher", "slack", 0);
    assert.deepEqual([page.events.map((e) => e.id), page.gap, page.next], [["e1", "e2"], false, 2]);
    // The module now acknowledges 2, then asks again from 0 (a replay it asked for): nothing reset, so it reads e1–e2 again rather
    // than being handed a gap it never had.
    assert.deepEqual((await r.events.log("watcher", "slack", 2)).next, 2);
    const retried = await r.events.log("watcher", "slack", 0);
    assert.deepEqual([retried.events.map((e) => e.id), retried.gap, retried.next], [["e1", "e2"], false, 2]);
  } finally { await r.done(); }
});

test("a reader whose grant or scope shrinks stops seeing those items on its next page", async () => {
  const r = await rig();
  try {
    r.grants.routine_events![R1]!.live = false;
    // Nothing delivered: not yet certain inside the 3-day retention, certainly never after it.
    const seenAt = async () => (await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!.seen_at;
    assert.ok(await seenAt());
    r.tick(4 * 24 * 3600_000);
    assert.equal(await seenAt(), undefined);
    await r.post("slack", ev("a", { resource: "C1" }), ev("b", { resource: "C2" }));
    assert.ok((await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!.seen_at);
    // The source narrows its scope to C1: the watcher's next page leaves C2 out.
    r.events.scope("slack", "slack", ["C1"]);
    assert.deepEqual((await r.events.log("watcher", "slack", 0)).events.map((e) => e.id), ["a"]);
    // The routine's agent loses its read tool: its run reads nothing, refused before it could reset the reader's cursor.
    (r.grants.agents as any).a1.tools.slack = [];
    assert.equal(await status(() => r.events.range({ task: "t1", agent: "a1", routine: "slack-triage" })), 403);
    const info = (await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!;
    assert.equal(info.gap?.why, "selector or grants changed");
  } finally { await r.done(); }
});

test("a live burst is one run; arrivals meanwhile join the next range; Paperclip done alone never moves the cursor", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ...Array.from({ length: 50 }, (_, i) => ev(`b${i}`)));
    await r.events.wake();
    assert.equal(r.runs.length, 1);
    const task = `task-${r.runs[0]!.key}`;
    await r.post("slack", ...Array.from({ length: 10 }, (_, i) => ev(`c${i}`)));
    await r.events.wake();
    assert.equal(r.runs.length, 1); // one run in flight
    const job = { task, agent: "a1", routine: "slack-triage" };
    let next = 0, n = 0;
    for (;;) { const p = await r.events.range(job, next) as { events: unknown[]; next: number; done: boolean }; n += p.events.length; next = p.next; if (p.done) break; }
    assert.equal(n, 50);
    // Done in Paperclip without an ack: the range comes back, one try counted.
    r.issues.set(task, "done");
    await r.events.sweep();
    assert.equal(r.runs.length, 2);
    assert.match(r.runs[1]!.key, /:1$/);
    const t2 = `task-${r.runs[1]!.key}`;
    const p = await r.events.range({ ...job, task: t2 }) as { next: number };
    await r.events.ack({ task: t2, agent: "a1", routine: "slack-triage" }, p.next);
    r.issues.set(t2, "done");
    await r.events.sweep();
    // The next range starts after what was acknowledged and holds the 10 that arrived meanwhile.
    const t3 = `task-${r.runs[2]!.key}`;
    const p3 = await r.events.range({ ...job, task: t3 }) as { events: { id: string }[] };
    assert.equal(p3.events[0]!.id, "c0");
  } finally { await r.done(); }
});

test("a fired range whose task is open but whose job ended is released; the next wake dispatches again", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ...Array.from({ length: 3 }, (_, i) => ev(`j${i}`)));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    // The task stays open in Paperclip, as when a run's job ends but nothing closes it. Its job row was admitted, then ended.
    r.job(task, "admitted");
    await r.events.sweep();
    assert.equal(r.runs.length, 1, "an admitted job holds the range: no second dispatch");
    // An ended job the dispatcher hasn't settled may still be retried: the range is held until it is acknowledged.
    r.job(task, "failed", task, null);
    await r.events.sweep();
    assert.equal(r.runs.length, 1, "an unsettled ended job holds the range: a retry could still claim it");
    r.job(task, "failed");
    await r.events.sweep();
    assert.equal(r.runs.length, 2, "the range is released and the wake dispatches the open one");
    assert.match(r.runs[1]!.key, /:1$/, "the reopen counted a try");
    const live = await r.store.call<{ state: string; task: string | null }>("range.live", { reader: "routine:slack-triage" });
    assert.deepEqual([live.state, live.task], ["fired", `task-${r.runs[1]!.key}`]);
    assert.equal(r.issues.get(task), "todo", "Paperclip's task is still open");
  } finally { await r.done(); }
});

test("an ended, settled job whose retry wake is still armed keeps its range", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("z1"));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    // Dispatch armed `retry.<job>` and acknowledged the ended job: the retry is still due, so releasing now would count a try
    // and could skip unacknowledged events once RANGE_TRIES repeats.
    r.job(task, "failed");
    r.wake(task);
    await r.events.sweep();
    assert.equal(r.runs.length, 1, "an armed retry holds the range: a new run would compete with it");
    r.kdb.prepare("UPDATE wakes SET state = 'done'").run();
    await r.events.sweep();
    assert.equal(r.runs.length, 2, "with the retry settled and no job, the range is released");
  } finally { await r.done(); }
});

test("a recipe run reads only what its job was admitted with: an update that widens `uses` and selector never reaches it", async () => {
  const r = await rig();
  try {
    // The job's frozen authority (whoami) holds only Slack's read tool, whatever the grants table says later.
    const frozen = { slack: ["slack_read_channel"] };
    await r.events.sync();
    // An approved update changes both `uses` and the selector to GitHub; the job still holds only its Slack tool.
    (r.grants.agents as any).a1.routines = { "slack-triage": { tools: { github: ["github_read"] } } };
    r.grants.routine_events![R1]!.selector = { connection: "github", resource: "*", kind: ["push"] };
    await r.post("github", { connection: "github", resource: "o/r", id: "g1", kind: "push" });
    // The run is refused before `row()`: its stale reader never moves the shared cursor past the GitHub event.
    const before = (await r.store.call<{ acked: number }>("reader.get", { reader: "routine:slack-triage" }))!.acked;
    assert.equal(await status(() => r.events.range({ task: "t1", agent: "a1", routine: "slack-triage", tools: frozen })), 403);
    assert.equal((await r.store.call<{ acked: number }>("reader.get", { reader: "routine:slack-triage" }))!.acked, before, "no cursor move from a stale run");
    // The agent now holds GitHub's read tool too: the current routine's reader reaches GitHub again (a fresh run is served).
    (r.grants.agents as any).a1.tools.github = ["github_read"];
    assert.deepEqual((await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!.connections, ["github"]);
    assert.equal(await status(() => r.events.range({ task: "t1", agent: "a1", routine: "slack-triage" })), 200);
  } finally { await r.done(); }
});

test("revoking the agent's read tool stops a recipe run whose frozen tools still name it", async () => {
  const r = await rig();
  try {
    (r.grants.agents as any).a1.routines = { "slack-triage": { tools: { slack: ["slack_read_channel"] } } };
    await r.events.sync();
    assert.deepEqual((await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!.connections, ["slack"]);
    // The frozen `uses` still names the tool; the owner revokes it from the agent: the run reads nothing.
    delete (r.grants.agents as any).a1.tools.slack;
    assert.deepEqual((await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!.connections, []);
    await r.post("slack", ev("a"));
    assert.equal(await status(() => r.events.range({ task: "t1", agent: "a1", routine: "slack-triage" })), 403);
  } finally { await r.done(); }
});

test("a stale run whose frozen tools reach another connection is refused before it resets the shared cursor", async () => {
  const r = await rig();
  try {
    // A recipe on connection "*" admitted to read Slack; an update moves its uses to GitHub (the agent holds both read tools).
    (r.grants.agents as any).a1.tools.github = ["github_read"];
    (r.grants.agents as any).a1.routines = { "slack-triage": { tools: { github: ["github_read"] } } };
    r.grants.routine_events![R1]!.selector = { connection: "*", resource: "*", kind: ["message"] };
    await r.events.sync();
    await r.post("slack", ev("s1"));
    await r.post("github", { connection: "github", resource: "o/r", id: "g1", kind: "message" });
    const frozen = { slack: ["slack_read_channel"] };
    const reader = await r.store.call<{ acked: number; sel: string }>("reader.get", { reader: "routine:slack-triage" });
    // Its frozen tools reach Slack, the current routine reads GitHub: the hashes differ, so it is refused, not merely empty.
    assert.equal(await status(() => r.events.range({ task: "t1", agent: "a1", routine: "slack-triage", tools: frozen })), 403);
    assert.deepEqual(await r.store.call("reader.get", { reader: "routine:slack-triage" }), reader, "the shared reader is untouched");
    assert.equal(await r.store.call("range.live", { reader: "routine:slack-triage" }), undefined, "no range bound by the stale run");
  } finally { await r.done(); }
});

test("a non-routine job on a fired task's range reads and acknowledges none of it", async () => {
  const r = await rig();
  try {
    await r.post("slack", ev("a"), ev("b"));
    const p = await r.events.range({ task: "t1", agent: "a1", routine: "slack-triage" }) as { next: number };
    // A reopened task's job has no routine: neither read nor ack may land on the routine's range.
    assert.equal(await status(() => r.events.range({ task: "t1", agent: "a1" })), 403);
    assert.equal(await status(() => r.events.ack({ task: "t1", agent: "a1" }, p.next)), 403);
    assert.deepEqual(await r.events.ack({ task: "t1", agent: "a1", routine: "slack-triage" }, p.next), { acked: p.next });
  } finally { await r.done(); }
});

test("a range an update rebound under the task is neither read nor acknowledged by the old run", async () => {
  const r = await rig();
  try {
    // A run of one routine on a task whose range another routine bound (an update rebound it): it may neither read nor ack it.
    (r.grants.agents as any).a2.tools.slack = ["slack_read_channel"];
    await r.post("slack", ev("a"), ev("b"));
    const p = await r.events.range({ task: "t1", agent: "a2", routine: "digest" }) as { next: number };
    assert.equal(await status(() => r.events.range({ task: "t1", agent: "a1", routine: "slack-triage" })), 403);
    assert.equal(await status(() => r.events.ack({ task: "t1", agent: "a1", routine: "slack-triage" }, p.next)), 403);
  } finally { await r.done(); }
});

test("a run whose job acknowledged events and then ended is done, not offered again", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("p1"), ev("p2"));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    r.job(task, "admitted");
    const p = await r.events.range({ task, agent: "a1", routine: "slack-triage" }) as { next: number };
    await r.events.ack({ task, agent: "a1", routine: "slack-triage" }, p.next);
    r.job(task, "done");
    await r.events.sweep();
    assert.equal(r.runs.length, 1, "nothing left to read: no new run");
    const live = await r.store.call<{ state: string } | undefined>("range.live", { reader: "routine:slack-triage" });
    assert.equal(live, undefined, "the range is done");
  } finally { await r.done(); }
});

test("a task with no job row yet keeps its range (queued behind the pool) until the grace passes", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("q1"));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    // No job row: the run's task is created but not yet admitted. Not released inside the grace.
    r.tick(JOB_GRACE_MS - 1);
    await r.events.sweep();
    assert.equal(r.runs.length, 1, "no double-dispatch while the job may still be admitted");
    r.tick(2);
    await r.events.sweep();
    assert.equal(r.runs.length, 2, "past the grace a task that never got a job row is released");
    assert.equal(r.issues.get(task), "todo");
  } finally { await r.done(); }
});

test("a task the dispatcher still holds a wake for keeps its range past the grace (no double-dispatch)", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("w1"));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    // Queued behind the computer pool for longer than the grace: its wake is still open, so the run hasn't started yet.
    r.wake(task);
    r.tick(10 * JOB_GRACE_MS);
    await r.events.sweep();
    assert.equal(r.runs.length, 1, "the pending wake holds the range");
    r.kdb.prepare("UPDATE wakes SET state = 'done'").run();
    await r.events.sweep();
    assert.equal(r.runs.length, 2, "with no wake and no job, the range is released");
  } finally { await r.done(); }
});

test("a refused /run waits RUN_REFUSED_MS before trying again, so a released range doesn't churn", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("n1"));
    // Paperclip takes the call but starts no run (its earlier run is still open): not_taken, no issue.
    r.answer(async () => ({ status: 202 }));
    await r.events.wake();
    assert.equal(r.runs.length, 1);
    r.answer(async (key) => { r.issues.set(`task-${key}`, "todo"); return { status: 201, issue: `task-${key}` }; });
    await r.events.wake();
    assert.equal(r.runs.length, 1, "inside the wait, the refused range is not retried");
    r.tick(60_000);
    await r.events.wake();
    assert.equal(r.runs.length, 2, "after the wait a new key is tried");
  } finally { await r.done(); }
});

test("the dispatch row is written before Paperclip is called; an ambiguous answer reuses the key", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("x1"));
    r.answer(async () => { throw new Error("timeout"); });
    await r.events.wake();
    r.answer(async (key) => { r.issues.set(`task-${key}`, "todo"); return { status: 201, issue: `task-${key}` }; });
    await r.events.wake();
    assert.equal(r.runs.length, 2);
    assert.equal(r.runs[0]!.key, r.runs[1]!.key);
  } finally { await r.done(); }
});

test("a scheduled run that binds the range while the dispatch awaits its routine keeps it; no run starts", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("y1"));
    // Hold the live reader's routine lookup (the dispatch's) until the scheduled run has bound the open range to s1; the
    // scheduled run's own lookup (its still-assigned check) passes.
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>((ok) => { release = ok; });
    const lookupStarted = new Promise<void>((ok) => { entered = ok; });
    let lookups = 0;
    r.routine(async (id) => {
      if (++lookups === 1) { entered(); await held; }
      return { status: "active", assignee: id === R2 ? "a2" : "a1" };
    });
    const waking = r.events.wake();
    await lookupStarted;
    const job = { task: "s1", agent: "a1", routine: "slack-triage" };
    const p = await r.events.range(job) as { events: { id: string }[] };
    assert.deepEqual(p.events.map((e) => e.id), ["y1"]);
    release();
    await waking;
    assert.equal(r.runs.length, 0);
    const live = await r.store.call<{ state: string; task: string | null }>("range.live", { reader: "routine:slack-triage" });
    assert.deepEqual([live.state, live.task], ["fired", "s1"]);
    assert.deepEqual(await r.events.ack(job, 1), { acked: 1 });
  } finally { await r.done(); }
});

test("a claim moves an open or dispatching range to dispatching and never takes a fired, done or skipped one", async () => {
  const r = await rig();
  try {
    const cut = (id: string, state?: string) => r.store.call<{ id: string; state: string }>("range.cut", { id, reader: "routine:slack-triage", from: 1, to: 1, state });
    const claim = (id: string) => r.store.call<{ state: string } | null>("range.claim", { id });
    await cut("r1");
    assert.equal((await claim("r1"))?.state, "dispatching");
    assert.equal((await claim("r1"))?.state, "dispatching");
    for (const state of ["fired", "done", "skipped"]) {
      await r.store.call("range.set", { id: "r1", set: { state } });
      assert.equal(await claim("r1"), null);
      assert.equal((await r.store.call<{ state: string }>("range.get", { id: "r1" })).state, state);
    }
  } finally { await r.done(); }
});

test("a scheduled run that binds the range between the dispatch's range read and its write keeps it", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("w1"));
    // The window the reviewer named: Paperclip's answer is in, the dispatch has read the range, and the scheduled run binds it to s1
    // right before the dispatch writes it back. The store's final range write is the seam: it binds first, then runs normally.
    const job = { task: "s1", agent: "a1", routine: "slack-triage" };
    const call = r.store.call.bind(r.store);
    let bound: Promise<unknown> | undefined;
    (r.store as { call: typeof r.store.call }).call = ((op: string, args?: unknown) => {
      if (!bound && (op === "range.set" || op === "range.settle")) { bound = r.events.range(job); return bound.then(() => call(op, args)); }
      return call(op, args);
    }) as typeof r.store.call;
    await r.events.wake();
    assert.ok(bound, "the dispatch reached its final range write");
    const p = await bound as { events: { id: string }[] };
    assert.deepEqual(p.events.map((e) => e.id), ["w1"]);
    const live = await r.store.call<{ state: string; task: string | null }>("range.live", { reader: "routine:slack-triage" });
    assert.deepEqual([live.state, live.task], ["fired", "s1"]);
    assert.deepEqual(await r.events.ack(job, 1), { acked: 1 });
  } finally { await r.done(); }
});

test("a settle moves a dispatching range and never overwrites a fired one", async () => {
  const r = await rig();
  try {
    const cut = (id: string) => r.store.call<{ id: string }>("range.cut", { id, reader: "routine:slack-triage", from: 1, to: 1 });
    const settle = (id: string, set: Record<string, unknown>) => r.store.call<{ state: string; task: string | null } | null>("range.settle", { id, set });
    await cut("r1");
    // Not claimed by the dispatch: the settle leaves an open range alone.
    const open = await settle("r1", { state: "fired", task: "x" });
    assert.deepEqual([open!.state, open!.task], ["open", null]);
    await r.store.call("range.claim", { id: "r1" });
    // Claimed: the dispatch settles it to `fired`.
    const set = await settle("r1", { state: "fired", task: "d1" });
    assert.deepEqual([set!.state, set!.task], ["fired", "d1"]);
    // A scheduled run's binding is never reopened by a later settle.
    const again = await settle("r1", { state: "open" });
    assert.deepEqual([again!.state, again!.task], ["fired", "d1"]);
  } finally { await r.done(); }
});

test("a scheduled run pages to its fixed tail within its budget; the rest is the next range", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    const big = "deploy " + "x".repeat(1500);
    for (let i = 0; i < 200; i += 50) await r.post("slack", ...Array.from({ length: 50 }, (_, k) => ev(`d${i + k}`, { text: big })));
    const job = { task: "s1", agent: "a2", routine: "digest" };
    r.issues.set("s1", "todo");
    let next: number | undefined, n = 0, p: any;
    do { p = await r.events.range(job, next); n += p.events.length; next = p.next; await r.events.ack(job, p.next); } while (!p.done);
    // The run stops once it has read its matched-bytes budget (each event's envelope is a little over 1,500 bytes).
    assert.ok(n >= Math.floor(RUN_MATCHED_BYTES / 1600) && n < 200, `read ${n}`);
    r.issues.set("s1", "done");
    await r.events.sweep();
    r.issues.set("s2", "todo");
    const q = await r.events.range({ ...job, task: "s2" }) as { events: { seq: number }[] };
    assert.equal(q.events[0]!.seq, next! + 1);
  } finally { await r.done(); }
});

test("three confirmed failures with no progress skip the range; partial progress never does", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ...Array.from({ length: 20 }, (_, i) => ev(`f${i}`)));
    for (let i = 0; i < 3; i++) {
      await r.events.wake();
      r.issues.set(`task-${r.runs.at(-1)!.key}`, "cancelled");
      await r.events.sweep();
    }
    const info = (await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!;
    assert.deepEqual([info.skipped, info.after], [1, 20]);
    // Partial progress: 10 acknowledged, then cancelled: no try, the remainder is the next range.
    await r.post("slack", ...Array.from({ length: 20 }, (_, i) => ev(`g${i}`)));
    await r.events.wake();
    const task = `task-${r.runs.at(-1)!.key}`, job = { task, agent: "a1", routine: "slack-triage" };
    await r.events.range(job);
    await r.events.ack(job, 30);
    r.issues.set(task, "cancelled");
    await r.events.sweep();
    const t2 = `task-${r.runs.at(-1)!.key}`;
    assert.notEqual(t2, task);
    const p = await r.events.range({ ...job, task: t2 }) as { events: { id: string }[] };
    assert.equal(p.events[0]!.id, "g10");
  } finally { await r.done(); }
});

test("a coalesced cancel releases the range without a try", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("k1"));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    await r.events.release(task);
    r.issues.set(task, "cancelled");
    await r.events.sweep();
    assert.equal((await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!.skipped, 0);
    assert.equal(r.runs.length, 2);
  } finally { await r.done(); }
});

test("reconcile is forwarded only for a granted connection, to its own service", async () => {
  const asked: { module: string; url: string; body: { since: string; run: string } }[] = [];
  const r = await rig({ replay: async (c, url, body) => (asked.push({ module: c.module, url, body }), { status: 200, json: { posted: 3, complete: true } }) });
  try {
    const out = await r.events.reconcile("watcher", "slack", "2026-11-23T10:00:00Z");
    assert.deepEqual([out.posted, out.complete, asked.length, asked[0]!.module, asked[0]!.url, asked[0]!.body.since, asked[0]!.body.run], [3, true, 1, "slack", "http://slack-live:8090/reconcile", "2026-11-23T10:00:00.000Z", out.run]);
    // A module that doesn't read the connection, and a connection without a reconcile URL, are refused before any call.
    assert.equal(await status(() => r.events.reconcile("ship", "slack", "2026-11-23T10:00:00Z")), 403);
    r.subs.ship!.github = { connection: "github", resource: "*" };
    assert.equal(await status(() => r.events.reconcile("ship", "github", "2026-11-23T10:00:00Z")), 404);
    assert.equal(asked.length, 1);
  } finally { await r.done(); }
});

test("legacy router tables are moved aside on activation, their rows intact, and a second start is quiet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "events-legacy-"));
  const store = openEventsDb({ file: join(dir, "events.db"), pruneEveryMs: 3_600_000 });
  const kdb = new DatabaseSync(":memory:");
  kdb.exec("CREATE TABLE event_queue (seq INTEGER PRIMARY KEY, body TEXT)");
  kdb.exec("CREATE TABLE event_batches (id TEXT PRIMARY KEY)");
  kdb.prepare("INSERT INTO event_queue (seq, body) VALUES (1, '{}'), (2, '{}'), (3, '{}')").run();
  kdb.prepare("INSERT INTO event_batches (id) VALUES ('b1')").run();
  const said: { msg: string; f?: Record<string, unknown> }[] = [];
  const events = createEvents({
    store, db: kdb, grants: () => ({}), run: async () => ({ status: 500 }), routine: async () => undefined, issue: async () => undefined, log: (msg, f) => void said.push({ msg, f }),
    connections: () => ({ slack: { module: "slack", events: {} } as never }), subscriptions: () => ({ watcher: { slack: { connection: "slack", resource: "*" } } }),
  });
  // A read of the database's own first statement (event_scopes, events.ts) is left out: only the router's tables move.
  const tables = () => (kdb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'event_%' AND name != 'event_scopes' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  try {
    assert.equal(await events.activate(), true, "the log starts over the legacy tables");
    assert.equal(events.active(), true);
    // Each table moved aside, and its rows are still there, never imported into the log.
    assert.deepEqual(tables(), ["event_batches_legacy_router", "event_queue_legacy_router"]);
    assert.equal((kdb.prepare("SELECT count(*) AS n FROM event_queue_legacy_router").get() as { n: number }).n, 3);
    assert.equal((kdb.prepare("SELECT count(*) AS n FROM event_batches_legacy_router").get() as { n: number }).n, 1);
    // No row is imported: only the sequence counter moves, past the legacy rows, so a legacy cursor reads what comes next.
    assert.equal((await store.call<{ tail: number }>("tail")).tail, 3);
    assert.deepEqual((await events.log("watcher", "slack", 0)).events, []);
    // The move is logged with its row counts, so the manual import knows what waits.
    const moved = said.find((x) => /moved the legacy router's tables aside/.test(x.msg));
    assert.deepEqual(moved?.f?.rows, { event_queue: 3, event_batches: 1 });
    // The log serves now: the batch is taken and read back.
    await events.ingest("slack", { events: [ev("e1")] });
    assert.deepEqual((await events.log("watcher", "slack", 0)).events.map((e) => e.id), ["e1"]);
    // A second start finds nothing to move and says nothing about it again.
    said.length = 0;
    assert.equal(await events.activate(), true);
    assert.equal(said.length, 0);
  } finally { events.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("activation continues past the legacy sequence space, so a module's legacy cursor still reads the new events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "events-legacy-"));
  const store = openEventsDb({ file: join(dir, "events.db"), pruneEveryMs: 3_600_000 });
  const kdb = new DatabaseSync(":memory:");
  // The legacy router's log reached 1000 before this install upgraded; Sessions' own store still holds that cursor.
  kdb.exec("CREATE TABLE event_log (seq INTEGER PRIMARY KEY, connection TEXT, resource TEXT, id TEXT, kind TEXT, body TEXT, at INTEGER)");
  kdb.prepare("INSERT INTO event_log (seq, connection, resource, id, kind, body, at) VALUES (1000, 'github', 'r', 'old', 'push', '{}', 0)").run();
  const events = createEvents({
    store, db: kdb, grants: () => ({}), run: async () => ({ status: 500 }), routine: async () => undefined, issue: async () => undefined,
    connections: () => ({ slack: { module: "slack", events: {} } as never }), subscriptions: () => ({ watcher: { slack: { connection: "slack", resource: "*" } } }),
  });
  try {
    assert.equal(await events.activate(), true);
    // The new log's counter starts above the legacy rows: the next event's seq is past the legacy cursor.
    assert.ok((await store.call<{ tail: number }>("tail")).tail >= 1000, "the log continues the legacy sequence space");
    await events.ingest("slack", { events: [ev("new")] });
    const page = await events.log("watcher", "slack", 1000);
    assert.deepEqual([page.events.map((e) => e.id), page.gap], [["new"], false], "the legacy cursor reads the new event, not an empty page");
    // A cursor still past the tail (a replaced events.db) is reset to the retained start with a gap, so retained events are
    // read, never skipped; the page carries them and `next` passes them.
    await events.ingest("slack", { events: [ev("mid")] });
    const past = await events.log("watcher", "slack", 9999);
    assert.deepEqual([past.events.map((e) => e.id), past.gap], [["new", "mid"], true], "the reset reads the retained rows");
    await events.ingest("slack", { events: [ev("later")] });
    assert.deepEqual((await events.log("watcher", "slack", past.next)).events.map((e) => e.id), ["later"], "the reset cursor reads on");
  } finally { events.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a legacy table that cannot be moved aside keeps the log off, and the 503 names it without a Retry-After", async () => {
  const dir = mkdtempSync(join(tmpdir(), "events-legacy-"));
  const store = openEventsDb({ file: join(dir, "events.db"), pruneEveryMs: 3_600_000 });
  const kdb = new DatabaseSync(":memory:");
  kdb.exec("CREATE TABLE event_queue (seq INTEGER PRIMARY KEY)");
  kdb.exec("INSERT INTO event_queue (seq) VALUES (7)");
  // A view already holds the name the table would take: the rename fails, and the transaction leaves the table in place.
  kdb.exec("CREATE VIEW event_queue_legacy_router AS SELECT 1 AS seq");
  const said: string[] = [];
  const events = createEvents({ store, db: kdb, grants: () => ({}), connections: () => ({}), run: async () => ({ status: 500 }), routine: async () => undefined, issue: async () => undefined, log: (m) => void said.push(m) });
  const refusal = async (f: () => unknown) => { try { await f(); } catch (e) { assert.ok(e instanceof EventsError, String(e)); return e; } assert.fail("expected a 503"); };
  try {
    assert.equal(await events.activate(), false);
    assert.equal(events.active(), false);
    assert.ok((kdb.prepare("SELECT count(*) AS n FROM event_queue").get() as { n: number }).n > 0, "the rows stay in place");
    assert.match(said.join("\n"), /could not be moved aside/);
    // Activation has finished and the log is off: the reason is the tables, and nothing invites the source to retry on a timer.
    const err = await refusal(() => events.ingest("slack", { events: [ev("e1")] }));
    assert.equal(err.status, 503);
    assert.equal(err.retry_after_s, undefined);
    assert.match(err.message, /legacy event router's tables \(event_queue\)/);
    assert.doesNotMatch(err.message, /is starting/);
    // A read answers the same reason, not "starting".
    assert.match((await refusal(() => events.log("watcher", "slack", 0))).message, /could not be moved aside/);
  } finally { events.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("before activation finishes the 503 still says the log is starting, with its Retry-After", async () => {
  const dir = mkdtempSync(join(tmpdir(), "events-idle-"));
  const store = openEventsDb({ file: join(dir, "events.db"), pruneEveryMs: 3_600_000 });
  const kdb = new DatabaseSync(":memory:");
  const events = createEvents({ store, db: kdb, grants: () => ({}), connections: () => ({}), run: async () => ({ status: 500 }), routine: async () => undefined, issue: async () => undefined });
  try {
    let err: EventsError | undefined;
    try { await events.ingest("slack", { events: [ev("e1")] }); } catch (e) { err = e as EventsError; }
    assert.deepEqual([err?.status, err?.message, err?.retry_after_s], [503, "the event log is starting", 5]);
  } finally { events.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a replay is its code readers' only, and a reader declared after an apply starts before the next batch", async () => {
  const r = await rig();
  try {
    await r.post("slack", ev("old", { replay: "run-1" }));
    await r.events.wake();
    assert.equal(r.runs.length, 0, "a live routine is never fired by a look-back's replay");
    const first = await r.events.log("watcher", "slack");
    assert.deepEqual((await r.events.log("watcher", "slack", 0)).events.map((e) => e.id), ["old"], "the code reader that asked reads it");
    assert.equal(first.events.length, 0);
    // A subscription the apply just added: its reader exists before the next batch, so that batch is its to read.
    r.subs.late = { slack: { connection: "slack", resource: "*" } };
    await r.post("slack", ev("seed"));
    const late = await r.events.log("late", "slack");
    assert.deepEqual((await r.events.log("late", "slack", late.next)).events.map((e) => e.id), ["seed"]);
  } finally { await r.done(); }
});

test("a source's watched set is retryable (503) while a routine is still in the previous setup's shape", async () => {
  const r = await rig();
  try {
    assert.deepEqual(r.events.resources("slack", "slack"), ["*", "c1"]);
    r.grants.routine_events!["33333333-3333-4333-8333-333333333333"] = { key: "old", agent: "a1", live: true } as never;
    assert.equal(await status(() => r.events.resources("slack", "slack")), 503);
  } finally { await r.done(); }
});

test("a reader no config declares is dropped on the next sync; a gap clears after its day", async () => {
  const r = await rig();
  try {
    const rows = () => r.store.call<{ reader: string; gap_at: number | null }[]>("reader.list");
    assert.ok((await rows()).some((x) => x.reader === "routine:digest"));
    await r.post("slack", ev("a"));
    await r.events.range({ task: "t1", agent: "a2", routine: "digest" });
    // The routine is removed from the config: its row (and range) goes on the next sync.
    delete r.grants.routine_events![R2];
    await r.events.sync();
    assert.ok((await rows()).some((x) => x.reader === "routine:digest"), "kept while an apply might still roll back");
    r.tick(3600_000);
    await r.events.sync();
    assert.ok(!(await rows()).some((x) => x.reader === "routine:digest"));
    assert.ok((await rows()).some((x) => x.reader === "routine:slack-triage"));
    // A gap shows for its day, then clears by itself.
    await r.store.call("reader.put", { reader: "routine:slack-triage", set: { gap_at: Date.parse("2026-11-30T10:00:00Z"), gap_why: "retention" } });
    r.tick(1000);
    await r.events.sync();
    assert.ok((await rows()).find((x) => x.reader === "routine:slack-triage")!.gap_at);
    r.tick(24 * 3600_000);
    await r.events.sync();
    assert.equal((await rows()).find((x) => x.reader === "routine:slack-triage")!.gap_at, null);
  } finally { await r.done(); }
});
