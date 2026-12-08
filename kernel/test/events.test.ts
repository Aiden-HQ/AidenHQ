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

async function rig(o: { pending?: () => { events: number; bytes: number } } = {}) {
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
  const stopped: string[] = [];
  const events = createEvents({
    store, db: kdb, grants: () => grants, subscriptions: () => subs,
    connections: () => ({ slack: { module: "slack", events: { reads: ["slack_read_channel"] } } as never, github: { module: "github", events: { reads: ["github_read"] } } as never }),
    run: async (routineId, key) => { runs.push({ routine: routineId, key }); return answer(key); },
    // Production `stopRunning` only ends an admitted or followed running job; an ended job is settled by `settle` instead, as the
    // dispatcher's ack would. The two are kept apart here as `jobs.ts` has them.
    stop: (id) => {
      stopped.push(id);
      const r = kdb.prepare("SELECT state FROM jobs WHERE id = ?").get(id) as { state: string } | undefined;
      if (r && ["admitted", "running"].includes(r.state)) kdb.prepare("UPDATE jobs SET state = 'cancelled' WHERE id = ?").run(id);
    },
    settle: (id) => void kdb.prepare("UPDATE jobs SET acked = ? WHERE id = ? AND acked IS NULL").run(1, id),
    routine: (id) => routineLookup(id),
    issue: async (id) => (issues.has(id) ? { status: issues.get(id)! } : undefined),
    summon: { attests: () => true, claim: () => false, claimed: () => {} },
    now: () => t,
  });
  await events.activate();
  const done = async () => { events.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); };
  const post = (module: string, ...list: unknown[]) => events.ingest(module, { events: list });
  return { events, store, kdb, grants, subs, issues, runs, stopped, job, wake, post, done, tick: (ms: number) => void (t += ms), answer: (f: typeof answer) => void (answer = f), routine: (f: typeof routineLookup) => void (routineLookup = f) };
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

test("the readers listing reports a routine's acknowledgement time, not the row's change time, and nothing for a never-read row", async () => {
  const r = await rig();
  try {
    const readAt = async (id: string) => (await r.events.readers()).find((x) => x.reader === id)!.read_at;
    // A row created at the tail but never acknowledged has no read time.
    assert.equal(await readAt("routine:slack-triage"), null);
    await r.post("slack", ev("a1"), ev("a2"));
    const job = { task: "t1", agent: "a1", routine: "slack-triage" };
    const p = await r.events.range(job) as { next: number };
    r.tick(5 * 60_000);
    await r.events.ack(job, p.next);
    const info = (await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!;
    const ackedAt = await r.store.call<{ at: number; read_at: number }>("reader.get", { reader: "routine:slack-triage" });
    assert.ok(ackedAt.read_at > 0);
    assert.equal(info.read_at, new Date(ackedAt.read_at).toISOString(), "the acknowledgement time, not the row's change time");
    // A later row change (a retention pass moving the cursor) moves the row's `at`, not `read_at`: it is the ack's own instant.
    await r.post("slack", ev("a3"));
    r.tick(4 * 24 * 3600_000);
    await r.store.call("prune");
    const after = (await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!;
    const moved = await r.store.call<{ at: number; read_at: number }>("reader.get", { reader: "routine:slack-triage" });
    assert.ok(moved.at > ackedAt.at, "the retention pass moved the row's change time");
    assert.equal(after.read_at, new Date(ackedAt.read_at).toISOString(), "unchanged: the acknowledgement time");
    // The compiled key and the Paperclip routine id are both there, so a caller can join the routine's schedule.
    assert.deepEqual([after.routine, after.routine_id, after.live], ["slack-triage", R1, true]);
  } finally { await r.done(); }
});

test("a skipped range is not reported as an acknowledgement: its cursor moves, the skip counts, the read time stays null", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ...Array.from({ length: 4 }, (_, i) => ev(`s${i}`)));
    for (let i = 0; i < 3; i++) {
      await r.events.wake();
      r.issues.set(`task-${r.runs.at(-1)!.key}`, "cancelled");
      await r.events.sweep();
    }
    const info = (await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!;
    const row = await r.store.call<{ acked: number; skipped: number; read_at: number | null }>("reader.get", { reader: "routine:slack-triage" });
    assert.deepEqual([info.skipped, info.after, info.read_at], [1, row.acked, null], "the cursor moved past the skipped range, but the skip acknowledged nothing");
    assert.equal(row.read_at, null, "range.skip stamps no acknowledgement time");
  } finally { await r.done(); }
});

test("a skip is still counted after a later page is acknowledged, but it is no longer open; a second skip is", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    // Three cancelled runs skip the range: nothing of it was acknowledged.
    await r.post("slack", ...Array.from({ length: 4 }, (_, i) => ev(`s${i}`)));
    for (let i = 0; i < 3; i++) {
      await r.events.wake();
      r.issues.set(`task-${r.runs.at(-1)!.key}`, "cancelled");
      await r.events.sweep();
    }
    const before = await r.store.call<{ skipped: number; skipped_acked: number }>("reader.get", { reader: "routine:slack-triage" });
    assert.deepEqual([before.skipped, before.skipped_acked], [1, 0], "the skip is counted, with no acknowledgement behind it yet");
    // A later page is read and acknowledged: `skipped` keeps the audit count, `skipped_acked` baselines it.
    await r.post("slack", ev("s4"));
    const job = { task: "t-ack", agent: "a1", routine: "slack-triage" };
    const p = await r.events.range(job) as { next: number };
    await r.events.ack(job, p.next);
    const row = await r.store.call<{ acked: number; skipped: number; skipped_acked: number; read_at: number | null }>("reader.get", { reader: "routine:slack-triage" });
    assert.deepEqual([row.skipped, row.skipped_acked], [1, 1], "the acknowledged skip is behind the reader, but still counted");
    const info = (await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!;
    assert.deepEqual([info.skipped, info.skipped_acked], [1, 1], "the listing reports both");
    // A further skip after the acknowledgement opens again: the total grows past the baseline.
    r.issues.set("t-ack", "done");
    await r.events.sweep();
    await r.post("slack", ...Array.from({ length: 4 }, (_, i) => ev(`n${i}`)));
    for (let i = 0; i < 3; i++) {
      await r.events.wake();
      r.issues.set(`task-${r.runs.at(-1)!.key}`, "cancelled");
      await r.events.sweep();
    }
    const later = await r.store.call<{ skipped: number; skipped_acked: number }>("reader.get", { reader: "routine:slack-triage" });
    assert.deepEqual([later.skipped, later.skipped_acked], [2, 1], "the second skip is past the acknowledged baseline");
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
    // The new reader would have read nothing in the gap the jump covers, so the re-anchor is quiet: no gap is stamped.
    const info = (await r.events.readers()).find((x) => x.reader === "routine:slack-triage")!;
    assert.equal(info.gap, undefined);
  } finally { await r.done(); }
});

test("a re-scope that skips no matching event re-anchors quietly, with no gap", async () => {
  const r = await rig();
  try {
    // The reader registers at the tail, then nothing arrives: the jump to the tail skips nothing.
    await r.events.log("watcher", "slack");
    r.subs.watcher!.slack = { connection: "slack", resource: "*", kind: ["message"] };
    assert.equal((await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!.gap, undefined);
    // An event past the cursor that the old selector took but the new one does not: it is skipped, but none the new reader would read.
    await r.post("slack", ev("e1", { kind: "reaction" }));
    r.subs.watcher!.slack = { connection: "slack", resource: "*", contains: ["zzz"] };
    const info = (await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!;
    assert.equal(info.gap, undefined);
    assert.equal(info.after, 1, "the cursor re-anchors at the tail");
  } finally { await r.done(); }
});

test("a re-scope that skips matching events records the gap with the count", async () => {
  const r = await rig();
  try {
    // The reader's last read is the tail at registration; three events that the new selector takes wait after it.
    await r.events.log("watcher", "slack");
    await r.post("slack", ev("n1", { kind: "reaction", text: "other" }), ev("h1"), ev("h2"), ev("h3"));
    r.subs.watcher!.slack = { connection: "slack", resource: "*", contains: ["hello"] };
    const info = (await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!;
    assert.equal(info.gap?.why, "selector or grants changed: 3 skipped");
    assert.equal(info.after, 4, "the cursor jumps to the tail");
  } finally { await r.done(); }
});

test("a count the scan window cut short records a gap, never a quiet re-anchor", async () => {
  const r = await rig();
  try {
    // More than 50 000 events sit between the cursor and the tail: the waiting scan (50 000 rows) cannot reach the end.
    await r.events.log("watcher", "slack");
    for (let i = 0; i < 101; i++) await r.post("slack", ...Array.from({ length: 499 }, (_, k) => ev(`r${i}-${k}`, { kind: "reaction" })));
    r.subs.watcher!.slack = { connection: "slack", resource: "*", kind: ["message"] };
    const info = (await r.events.readers()).find((x) => x.reader === "module:watcher:slack")!;
    assert.equal(info.gap?.why, "selector or grants changed: at least 0 skipped (the scan window stopped before the tail)");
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

test("an ended job the dispatcher never acknowledged is released after the grace, its run stopped first", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ...Array.from({ length: 3 }, (_, i) => ev(`u${i}`)));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    // The run's job has ended but the dispatcher never settles it: every outcome post failed, so no ack is ever written. Inside the
    // grace the range is held; past it the range is released and the job stopped (its watcher may still be retrying the post).
    r.job(task, "failed", task, null);
    r.tick(JOB_GRACE_MS - 60_000);
    await r.events.sweep();
    assert.equal(r.runs.length, 1, "inside the grace an unacknowledged job holds the range");
    assert.deepEqual(r.stopped, [], "nothing inside the grace is stopped");
    // Past the grace it is stopped, then released: a new run takes the range and its cursor moves on.
    r.tick(2 * 60_000);
    await r.events.sweep();
    assert.deepEqual(r.stopped, [`j-${task}`], "the stuck run is stopped before its range is released");
    // `stopRunning` never reaches an ended job, so the kernel settles it too: a dispatcher still retrying the outcome post finds it
    // acknowledged and posts nothing into the range a new run now holds.
    const settled = r.kdb.prepare("SELECT state, acked FROM jobs WHERE id = ?").get(`j-${task}`) as { state: string; acked: number | null };
    assert.deepEqual([settled.state, settled.acked != null], ["failed", true], "the ended job is settled, not cancelled");
    assert.equal(r.runs.length, 2, "the released range is dispatched to a new run");
    assert.match(r.runs[1]!.key, /:1$/, "the reopen counted a try");
    const live = await r.store.call<{ state: string; task: string | null }>("range.live", { reader: "routine:slack-triage" });
    assert.deepEqual([live.state, live.task], ["fired", `task-${r.runs[1]!.key}`]);
  } finally { await r.done(); }
});

test("a skip reopens only while the reader has no live range: a wake's new range keeps it skipped", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ...Array.from({ length: 4 }, (_, i) => ev(`y${i}`)));
    for (let i = 0; i < 3; i++) {
      await r.events.wake();
      r.issues.set(`task-${r.runs.at(-1)!.key}`, "cancelled");
      await r.events.sweep();
    }
    const skipped = (await r.store.call<{ id: string; reader: string }[]>("range.list", { state: "skipped" }))[0]!;
    // A wake cut the reader a fresh range in the same window a reopen would use: the reopen is one store transaction that checks the
    // live range, so it leaves the skip alone and no second live row can appear (the unique live index would refuse one).
    const g = await r.store.call<{ state: string }>("range.cut", { id: "cut-live", reader: skipped.reader, from: 5, to: 5 });
    assert.equal(g.state, "open");
    const busy = await r.store.call<{ state: string }>("range.reopen", { id: skipped.id, tries: 4 });
    assert.equal(busy.state, "skipped", "with a live range the skip is not reopened");
    assert.equal((await r.store.call<{ id: string } | undefined>("range.live", { reader: skipped.reader }))!.id, "cut-live", "the skip stays skipped under the live range");
    await r.store.call("range.set", { id: "cut-live", set: { state: "done" } });
    const free = await r.store.call<{ state: string }>("range.reopen", { id: skipped.id, tries: 4 });
    assert.equal(free.state, "open", "with the reader free the skip reopens");
  } finally { await r.done(); }
});

test("a skipped range is replayed once on a later sweep; a second failure re-skips it instead of looping", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ...Array.from({ length: 4 }, (_, i) => ev(`v${i}`)));
    for (let i = 0; i < 3; i++) {
      await r.events.wake();
      r.issues.set(`task-${r.runs.at(-1)!.key}`, "cancelled");
      await r.events.sweep();
    }
    const skipped = (await r.store.call<{ id: string; state: string; to_seq: number; tries: number }[]>("range.list", { state: "skipped" }))[0]!;
    assert.equal(skipped.state, "skipped", "three runs with no acknowledged progress skip the range");
    // The next sweep, with no fired range, reopens it and the wake dispatches it to a new run: the skip count stays as the audit
    // trail, and the kept try count comes with it (now RANGE_TRIES, so one more failed run re-skips it).
    await r.events.sweep();
    const replayed = await r.store.call<{ state: string; tries: number }>("range.get", { id: skipped.id });
    assert.equal(replayed.state, "fired", "the oldest skip is replayed once");
    assert.ok(replayed.tries > skipped.tries, "the replay keeps the skip's tries and marks itself on top of them");
    const row = await r.store.call<{ skipped: number }>("reader.get", { reader: "routine:slack-triage" });
    assert.equal(row.skipped, 1, "the skip it already counted stays in the audit trail");
    // Cancel that run: it is past RANGE_TRIES, so it re-skips at once, not in a loop.
    assert.equal(r.runs.length, 4, "the replayed range is dispatched");
    r.issues.set(`task-${r.runs[3]!.key}`, "cancelled");
    await r.events.sweep();
    const again = await r.store.call<{ state: string }[]>("range.list", { state: "skipped" });
    assert.deepEqual(again.map((x) => x.state), ["skipped"], "a second failure re-skips it, its try count not reset");
    assert.equal((await r.store.call<{ skipped: number }>("reader.get", { reader: "routine:slack-triage" })).skipped, 2, "the second skip is counted too");
    // That re-skip has had its one replay: a later sweep does not reopen it again.
    await r.events.sweep();
    assert.deepEqual((await r.store.call<{ state: string }[]>("range.list", { state: "skipped" })).map((x) => x.state), ["skipped"], "the replayed skip is not replayed twice");
  } finally { await r.done(); }
});

test("a skip is not replayed after the reader's selector or grants changed", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ...Array.from({ length: 4 }, (_, i) => ev(`w${i}`)));
    for (let i = 0; i < 3; i++) {
      await r.events.wake();
      r.issues.set(`task-${r.runs.at(-1)!.key}`, "cancelled");
      await r.events.sweep();
    }
    assert.equal((await r.store.call<unknown[]>("range.list", { state: "skipped" })).length, 1, "the range is skipped under the old scope");
    // The routine is re-scoped: its reader re-anchors at the tail, and the skip under the old scope is not served to it.
    r.grants.routine_events![R1]!.selector = { connection: "slack", resource: "C2", kind: ["message"] };
    await r.events.sweep();
    assert.deepEqual(await r.store.call<unknown[]>("range.list", { state: "skipped" }), [], "the old scope's skip is closed, not replayed");
    assert.equal(r.runs.length, 3, "no run is started for it");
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

test("a manual run's open task with no job row holds its range past the grace, and its later ack succeeds", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("q1"), ev("q2"));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    const job = { task, agent: "a1", routine: "slack-triage" };
    const p = await r.events.range(job) as { next: number };
    // A manual "run now" (Paperclip starts the task directly): the task is open and kernel.db has no job row for it. Reading pages
    // past the grace must not release the range from under the still-working run.
    r.tick(JOB_GRACE_MS * 2);
    await r.events.sweep();
    const live = await r.store.call<{ state: string; task: string | null }>("range.live", { reader: "routine:slack-triage" });
    assert.deepEqual([live.state, live.task], ["fired", task], "the open task holds the range");
    assert.equal(r.runs.length, 1, "no second run competes for the range");
    assert.deepEqual(await r.events.ack(job, p.next), { acked: p.next });
  } finally { await r.done(); }
});

test("a task that is gone or closed with no job row still releases its range", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("g1"));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    // Gone from Paperclip: the range comes back and the next wake dispatches the open one.
    r.issues.delete(task);
    await r.events.sweep();
    assert.equal(r.runs.length, 2, "a gone task releases its range");
    // A closed task releases it too.
    const task2 = `task-${r.runs[1]!.key}`;
    r.issues.set(task2, "cancelled");
    await r.events.sweep();
    assert.equal(r.runs.length, 3, "a closed task releases its range");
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
    assert.equal(r.runs.length, 1, "with no wake and no job, an open task still holds the range");
    r.issues.set(task, "done");
    await r.events.sweep();
    assert.equal(r.runs.length, 2, "once the task closes, the range is released");
  } finally { await r.done(); }
});

test("an ack from a task with no fired range names the served range and the cursor it offered", async () => {
  const r = await rig();
  try {
    await r.events.sync();
    await r.post("slack", ev("r1"), ev("r2"));
    await r.events.wake();
    const task = `task-${r.runs[0]!.key}`;
    const p = await r.events.range({ task, agent: "a1", routine: "slack-triage" }) as { next: number };
    // A stale ack from another task: the routine's live range is held by `task`, and the message says so with its bounds.
    let said = "";
    try { await r.events.ack({ task: "task-stale", agent: "a1", routine: "slack-triage" }, p.next); } catch (e) { said = (e as Error).message; }
    assert.match(said, /^this run holds no events to acknowledge/);
    assert.match(said, /1-2 through 2/);
    assert.match(said, /held by another task/);
    assert.match(said, new RegExp(`through ${p.next}`));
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

test("history from an older source build (replay, data.backfill) is answered duplicate and never stored; a reader declared after an apply starts before the next batch", async () => {
  const r = await rig();
  try {
    const a = await r.post("slack", ev("old", { replay: "run-1" }), ev("older", { data: { backfill: true } }), ev("news"));
    assert.deepEqual(a.results.map((x) => ("duplicate" in x ? "duplicate" : "seq" in x ? "stored" : "refused")), ["duplicate", "duplicate", "stored"]);
    assert.deepEqual((await r.events.log("watcher", "slack", 0)).events.map((e) => e.id), ["news"]);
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
