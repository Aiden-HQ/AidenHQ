// Flow's window read (flow.ts): the summary reads the facts of every task the window touches in 400-id pages, and a busy
// instance's facts for one page run past V8's spread-argument ceiling (Aiden-HQ/AidenHQ#2284): appending row by row keeps the
// read whole instead of throwing `Maximum call stack size exceeded`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openFacts } from "../src/facts.ts";
import { createFlow } from "../src/flow.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const DAY = 864e5;
const iso = (ms: number) => new Date(ms).toISOString();

test("a window read whose facts per chunk exceed V8's spread limit returns instead of throwing", () => {
  const db = new DatabaseSync(":memory:");
  openFacts(db, () => new Date(NOW));
  const insert = db.prepare("INSERT OR IGNORE INTO facts (id, type, subject, version, task, at, seen_at, actor, source, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const created = iso(NOW - 60_000), old = iso(NOW - 40 * DAY);
  // 400 tasks is one full 400-id page, and 2,000 comment facts each (800k rows in that page) is past the ceiling under both
  // node 24 and bun. The comments are inside the 90-day window but older than its 50,000 newest rows; every task is named by
  // one of those kept rows (its created fact), so the page holds all 400 and their whole fact set.
  db.exec("BEGIN");
  try {
    for (let i = 0; i < 400; i++) {
      const id = `t${i}`, subject = `task:${id}`;
      insert.run(`task.created:${subject}:0`, "task.created", subject, "0", id, created, created, "kernel", "live", JSON.stringify({ identifier: `T-${i}` }));
      for (let j = 0; j < 2000; j++) insert.run(`task.commented:${subject}:${j}`, "task.commented", subject, String(j), id, old, old, "agent:x", "live", JSON.stringify({ body: "x" }));
    }
  } finally { db.exec("COMMIT"); }
  const flow = createFlow({ db, stages: () => [], now: () => new Date(NOW), cacheMs: 0 });
  const r = flow.summary({ since: iso(NOW - DAY) });
  assert.equal(r.since, iso(NOW - DAY), "the read answers instead of throwing");
  assert.equal(r.truncated, true, "the window keeps its 50,000 newest rows and says so");
});
