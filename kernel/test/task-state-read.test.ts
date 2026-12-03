// GET /v1/tasks/state (task-state-read.ts): a batch of task states in one snapshot, with the fleet's counts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openFacts } from "../src/facts.ts";
import { KERNEL_STAGES } from "../src/flow-stages.ts";
import { createTaskStateRead } from "../src/task-state-read.ts";

const T0 = Date.parse("2026-11-20T08:00:00.000Z");
const MIN = 60_000;
const iso = (m) => new Date(T0 + m * MIN).toISOString();

/** A kernel db file (WAL, as records.ts opens it) with its facts, and a reader at minute `now`. */
function setup(t, now = 30, agent?, polled?) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "kernel.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  const facts = openFacts(db);
  let n = 0;
  const add = (type, task, m, data = {}, o = {}) => facts.record({ type, subject: `task:${task}`, version: String(++n), at: iso(m), actor: "kernel", task, data, ...o });
  const task = (id, ident, status = "todo") => { add("task.created", id, 0, { parent: null, identifier: ident }); add("task.status_changed", id, 0, { from: null, to: status }); };
  return { db, facts, add, task, reader: createTaskStateRead({ file, stages: () => KERNEL_STAGES, agent, polled, now: () => T0 + now * MIN }) };
}

test("open lists every open task once, closed ones not", (t) => {
  const { add, task, reader } = setup(t);
  task("t1", "WOR-1");
  task("t2", "WOR-2");
  add("task.status_changed", "t2", 5, { from: "todo", to: "done" });
  task("t3", "WOR-3");
  add("task.status_changed", "t3", 5, { from: "todo", to: "done" });
  add("task.status_changed", "t3", 6, { from: "done", to: "todo" });
  const r = reader.read({ open: true });
  assert.deepEqual(r.tasks.map((x) => x.identifier).sort(), ["WOR-1", "WOR-3"]);
  assert.equal(r.as_of, iso(30));
});

test("open with closed_since adds the tasks closed since then, by their close fact", (t) => {
  const { add, task, reader } = setup(t);
  task("t1", "WOR-1");
  task("t2", "WOR-2");
  add("task.status_changed", "t2", 5, { from: "todo", to: "done" });
  task("t3", "WOR-3");
  add("task.status_changed", "t3", 20, { from: "todo", to: "cancelled" });
  const r = reader.read({ open: true, closed_since: iso(10) });
  assert.deepEqual(r.tasks.map((x) => [x.identifier, x.lane]).sort(), [["WOR-1", "blocked"], ["WOR-3", "done"]]);
});

const A1 = "11111111-1111-4111-8111-111111111111";
const A2 = "22222222-2222-4222-8222-222222222222";
test("a row carries the task's own origin from its created fact", (t) => {
  const w = setup(t);
  w.add("task.created", "t1", 0, { parent: null, identifier: "WOR-1", origin: "routine_execution" });
  w.add("task.created", "t2", 0, { parent: null, identifier: "WOR-2", origin: "module:primer" });
  w.add("task.created", "t3", 0, { parent: null, identifier: "WOR-3" });
  const rows = w.reader.read({ ids: ["t1", "t2", "t3"] }).tasks;
  const by = (id) => rows.find((r) => r.task === id);
  assert.deepEqual([by("t1").origin, by("t2").origin, by("t3").origin], ["routine_execution", "module:primer", null]);
});

test("a holder Paperclip reports terminated is named and marked gone; a failed agent read leaves the rows as they are", async (t) => {
  const calls = [];
  const agent = async (id) => { calls.push(id); return { [A1]: { name: "Platform Engineer", terminated: true }, [A2]: { name: "Kai", terminated: false } }[id]; };
  const w = setup(t, 30, agent);
  w.task("t1", "WOR-1");
  w.add("task.assignee_changed", "t1", 1, { from: null, to: A1 });
  w.task("t2", "WOR-2");
  w.add("task.assignee_changed", "t2", 1, { from: null, to: A2 });
  w.task("t3", "WOR-3");
  w.add("task.assignee_changed", "t3", 1, { from: null, to: "app-maintainer" });
  const rows = (await w.reader.named(w.reader.read({ ids: ["t1", "t2", "t3"] }))).tasks;
  const by = (id) => rows.find((r) => r.task === id);
  assert.deepEqual([by("t1").holder_name, by("t1").holder_gone, by("t2").holder_name], ["Platform Engineer", true, undefined]);
  await w.reader.named(w.reader.read({ ids: ["t1", "t2", "t3"] }));
  assert.deepEqual(calls, [A1, A2]); // a key is never fetched; the rest are cached for the next read
  const bad = setup(t, 30, async () => { throw new Error("down"); });
  bad.task("t1", "WOR-1");
  bad.add("task.assignee_changed", "t1", 1, { from: null, to: A1 });
  assert.equal((await bad.reader.named(bad.reader.read({ ids: ["t1"] }))).tasks[0].holder_name, undefined);
});

test("a read whose facts per chunk exceed V8's spread limit returns every state instead of throwing", (t) => {
  // `chunked()` reads its ids in pages of 400 and used to spread every row of a page: 200 tasks × 900 comment facts (180k rows)
  // already pass node 24's ~130k argument ceiling (Aiden-HQ/AidenHQ#2284), but bun's is higher, so the fixture is 400 tasks ×
  // 2,000 comment facts (800k rows in one page) to fail the spread under either runtime. The rows go in directly: they are
  // plain facts, and the read is what is under test.
  const w = setup(t, 30);
  const insert = w.db.prepare("INSERT INTO facts (id, type, subject, version, task, at, seen_at, actor, source, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const comment = JSON.stringify({ body: "a comment" });
  w.db.exec("BEGIN");
  try {
    for (let i = 0; i < 400; i++) {
      const id = `t${i}`, subject = `task:${id}`;
      w.task(id, `WOR-${i}`);
      for (let j = 0; j < 2000; j++) insert.run(`task.commented:${subject}:${j}`, "task.commented", subject, String(j), id, iso(1), iso(1), "agent:x", "live", comment);
    }
  } finally { w.db.exec("COMMIT"); }
  const r = w.reader.read({ open: true });
  assert.equal(r.tasks.length, 400, "every open task is read");
  assert.equal(new Set(r.tasks.map((x) => x.task)).size, 400, "once each");
});

test("a task.updated fact (a title edit) changes nothing about a task's state", (t) => {
  const { add, task, reader } = setup(t, 60);
  task("t1", "WOR-1");
  const before = JSON.stringify(reader.read({ ids: ["t1"] }).tasks);
  add("task.updated", "t1", 50);
  assert.equal(JSON.stringify(reader.read({ ids: ["t1"] }).tasks), before);
});

// The idle count resets on the task's last recorded progress: a push on its PR, a status change, or a wake for any other reason.
const idleWake = (w, task, m, n) => w.add("wake.opened", task, m, { cause: "idle" }, { subject: `wake:idle:${task}:t${n}` });
const readIdle = (w, task = "t1") => w.reader.read({ ids: [task] }).tasks[0];

test("a pr.pushed after three idle wakes resets the count; the next idle wake starts it at 1", (t) => {
  const w = setup(t, 30);
  w.task("t1", "WOR-1");
  idleWake(w, "t1", 2, 1);
  idleWake(w, "t1", 3, 2);
  idleWake(w, "t1", 4, 3);
  assert.equal(readIdle(w).idle_wakes, 3);
  w.add("pr.pushed", "t1", 10, { head: "abc", before: null, forced: false, author: "agent:kenji" }, { subject: "pr:Aiden-HQ/AidenHQ#2572" });
  assert.equal(readIdle(w).idle_wakes, 0, "the push is progress: no idle wake counts after it");
  assert.equal(readIdle(w).progress_at, iso(10));
  idleWake(w, "t1", 11, 4);
  assert.equal(readIdle(w).idle_wakes, 1);
});

test("a task.status_changed after the cap resets it the same way", (t) => {
  const w = setup(t, 30);
  w.task("t1", "WOR-1");
  idleWake(w, "t1", 2, 1);
  idleWake(w, "t1", 3, 2);
  idleWake(w, "t1", 4, 3);
  w.add("task.status_changed", "t1", 8, { from: "todo", to: "in_progress" });
  assert.equal(readIdle(w).idle_wakes, 0);
  idleWake(w, "t1", 9, 4);
  assert.equal(readIdle(w).idle_wakes, 1);
});

test("a wake of another cause (a comment) after the cap resets it", (t) => {
  const w = setup(t, 30);
  w.task("t1", "WOR-1");
  idleWake(w, "t1", 2, 1);
  idleWake(w, "t1", 3, 2);
  idleWake(w, "t1", 4, 3);
  w.add("wake.opened", "t1", 7, { cause: "comment" }, { subject: "wake:comment:c1" });
  assert.equal(readIdle(w).idle_wakes, 0);
  idleWake(w, "t1", 8, 4);
  assert.equal(readIdle(w).idle_wakes, 1);
});

test("without progress the count is still the rolling 24 hours: three inside it read 3, one older reads 0", (t) => {
  const w = setup(t, 30);
  w.task("t1", "WOR-1");
  idleWake(w, "t1", 2, 1);
  idleWake(w, "t1", 3, 2);
  idleWake(w, "t1", 4, 3);
  assert.equal(readIdle(w).idle_wakes, 3, "inside 24 hours");
  const w2 = setup(t, 24 * 60 + 30);
  w2.task("t1", "WOR-1");
  idleWake(w2, "t1", 2, 1);
  idleWake(w2, "t1", 3, 2);
  assert.equal(readIdle(w2).idle_wakes, 0, "older than 24 hours");
});

test("a wake cancelled before its due time is no progress: the idle count does not reset", (t) => {
  const w = setup(t, 30);
  w.task("t1", "WOR-1");
  idleWake(w, "t1", 2, 1);
  idleWake(w, "t1", 3, 2);
  idleWake(w, "t1", 4, 3);
  // A wait opened at minute 20 (due later) and dropped at minute 5: it never happened, so the count stays at the cap.
  w.add("wake.opened", "t1", 20, { cause: "wait: PR #12 merges" }, { subject: "wake:wait:t1:20" });
  w.add("wake.dropped", "t1", 5, { why: "replaced by a newer wait" }, { subject: "wake:wait:t1:20" });
  assert.equal(readIdle(w).idle_wakes, 3);
  assert.equal(readIdle(w).progress_at, iso(0), "progress is still only the task's own creation status change");
});

test("progress is the latest instant, whatever offset its fact carries", (t) => {
  const w = setup(t, 140);
  w.task("t1", "WOR-1");
  idleWake(w, "t1", 2, 1);
  idleWake(w, "t1", 3, 2);
  idleWake(w, "t1", 4, 3);
  // 11:30+02:00 is 09:30Z, so the 10:00Z status change after it is the latest progress even though the push's string sorts later.
  w.add("pr.pushed", "t1", 90, { head: "abc" }, { subject: "pr:Aiden-HQ/AidenHQ#2572", at: "2026-11-20T11:30:00.000+02:00" });
  w.add("task.status_changed", "t1", 120, { from: "todo", to: "in_progress" });
  idleWake(w, "t1", 105, 4); // 09:45Z: after the push, before the status change
  const row = readIdle(w);
  assert.equal(row.progress_at, iso(120));
  assert.equal(row.idle_wakes, 0, "the wake between the push and the status change is before the latest progress");
});
