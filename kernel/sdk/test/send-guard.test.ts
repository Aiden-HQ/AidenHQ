import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/sqlite.ts";
import { sendGuard } from "../src/send-guard.ts";

test("send-guard: once per record, a cut-off send is unknown after a restart, and the hourly and per-chat caps", () => {
  const db = openDb(":memory:");
  db.exec(`CREATE TABLE writes (id TEXT PRIMARY KEY, state TEXT NOT NULL, chat TEXT, message_id TEXT, text TEXT, at INTEGER NOT NULL, body TEXT);
    CREATE TABLE send_log (at INTEGER NOT NULL, chat TEXT NOT NULL);`);
  let t = Date.parse("2026-12-01T10:00:00Z");
  const opts = { chat: "chat", capPerHour: 2, gapMs: 10_000, unknown: "Outcome unknown.", now: () => t };
  const g = sendGuard(db, opts);
  assert.equal(g.replay("r1"), undefined);
  assert.equal(g.begin("r1", "a", "hi"), undefined);
  assert.match(g.replay("r1")!.text, /Still sending/);
  assert.deepEqual(g.finish("r1", "done", "Sent.", "m1"), { ok: true, text: "Sent." });
  assert.deepEqual(g.replay("r1"), { ok: true, text: "Sent." });
  assert.match(g.begin("r2", "a")!.text, /one action per chat every 10 s/);
  t += 10_000;
  assert.equal(g.begin("r2", "b"), undefined);
  assert.match(g.begin("r3", "c")!.text, /Send cap reached \(2 an hour\)/);
  // A restart: r2 was still sending, so its outcome is unknown and it never runs again.
  const after = sendGuard(db, opts);
  assert.deepEqual(after.replay("r2"), { ok: false, text: "Outcome unknown." });
  assert.equal((db.prepare("SELECT state FROM writes WHERE id = 'r2'").get() as { state: string }).state, "unknown");
});
