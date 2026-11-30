// The event log's worker (events-store.ts) under both runtimes, and an append's one transaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEventsDb } from "../src/events-db.ts";

const fixture = join(import.meta.dirname, "fixtures/events-worker-node.ts");
const row = (id: string, o: { release?: string } = {}) => ({ connection: "slack", resource: "C1", id, object: id, kind: "message", author: null, bot: false, held: false, release: o.release ?? "", body: "{}", at: Date.now() });

test("the worker runs under node and under bun", async () => {
  const dir = mkdtempSync(join(tmpdir(), "events-store-"));
  try {
    assert.equal(execFileSync("node", ["--disable-warning=ExperimentalWarning", fixture, dir], { encoding: "utf8", timeout: 30_000 }).trim(), "3");
    const db = openEventsDb({ file: join(dir, "b.db") });
    try { assert.deepEqual(await db.append([row("a")]), [{ seq: 1 }]); } finally { await db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a batch commits together; a repeated (id, release) is a duplicate; another release is a new row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "events-store-"));
  const db = openEventsDb({ file: join(dir, "e.db") });
  try {
    assert.deepEqual(await db.append([row("a"), row("b")]), [{ seq: 1 }, { seq: 2 }]);
    assert.deepEqual(await db.append([row("a")]), [{ duplicate: true }]);
    assert.deepEqual(await db.append([row("a", { release: "summon:7" })]), [{ seq: 3 }]);
    assert.deepEqual(await db.append([row("a", { release: "summon:7" })]), [{ duplicate: true }]);
    assert.deepEqual(db.pending(), { events: 0, bytes: 0 });
  } finally { await db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("an existing log's connections get a delivery marker on first open after the deliveries table existed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "events-store-"));
  try {
    // A log written before `deliveries` existed: events, but no marker table.
    const old = new DatabaseSync(join(dir, "old.db"));
    old.exec(`CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, connection TEXT NOT NULL, resource TEXT NOT NULL, id TEXT NOT NULL, object TEXT NOT NULL, kind TEXT NOT NULL, author TEXT, bot INTEGER NOT NULL, held INTEGER NOT NULL, release TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE (connection, id, release));
      INSERT INTO events (connection, resource, id, object, kind, bot, held, release, body, at) VALUES ('slack', 'C1', 'a', 'a', 'message', 0, 0, '', '{}', 1);`);
    old.close();
    const db = openEventsDb({ file: join(dir, "old.db") });
    try { assert.deepEqual(await db.call("deliveries"), ["slack"]); } finally { await db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
