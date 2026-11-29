// Flow's idle read (flow.ts): the "Idle now" list, and the `truncated` flag that says a busy instance's read was cut at the
// newest 50,000 facts, so a task idle since before them and unmentioned since is not silently left out (flow.md "Bounds").
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openFacts } from "../src/facts.ts";
import { createFlow } from "../src/flow.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** A flow over a fresh db with `facts` recorded, no stages and no journeys. */
function flowWith(facts: { type: string; subject: string; at: number; task?: string; data?: Record<string, unknown> }[]) {
  const db = new DatabaseSync(":memory:");
  const f = openFacts(db, () => new Date(NOW));
  for (const x of facts) f.record({ type: x.type, subject: x.subject, version: `v:${x.type}:${x.subject}:${x.at}`, at: iso(x.at), actor: "kernel", task: x.task, data: x.data });
  return createFlow({ db, stages: () => [], now: () => new Date(NOW), cacheMs: 0 });
}

/** One open task waiting on the owner since `since`, with nothing else touching it. */
const waitingTask = (id: string, since: number) => [
  { type: "task.created", subject: `task:${id}`, at: since, task: id, data: { identifier: id } },
  { type: "work.waiting", subject: `wait:${id}`, at: since + 1000, task: id, data: { reason: "owner_wait" } },
];

test("the idle read lists an open task waiting on the owner, oldest first", () => {
  const flow = flowWith([...waitingTask("T-1", NOW - 3 * 3600_000), ...waitingTask("T-2", NOW - 5 * 3600_000)]);
  const r = flow.idle();
  assert.deepEqual(r.items.map((i) => i.task), ["T-2", "T-1"], "oldest first");
  assert.equal(r.items[0]!.reason, "owner_wait");
  assert.equal(r.truncated, false, "a small log is read whole");
});

test("the idle read carries `truncated` when the read was cut at the fact bound, so a partial list is never called complete", () => {
  // One task waiting on the owner since well before the newest 50,000 facts, then 50,000 newer facts that never mention it: the
  // window drops its facts, so it is not in `items`, and `truncated` says the read was cut rather than that nothing is waiting.
  const old = NOW - 400 * 864e5;
  const facts = waitingTask("T-old", old);
  for (let i = 0; i < 50_001; i++) facts.push({ type: "noise.tick", subject: `noise:${i}`, at: NOW - 50_000_000 + i, data: {} });
  const flow = flowWith(facts);
  const r = flow.idle();
  assert.equal(r.truncated, true, "the read was cut");
  assert.ok(!r.items.some((i) => i.task === "T-old"), "the dropped task's facts are outside the window");
});
