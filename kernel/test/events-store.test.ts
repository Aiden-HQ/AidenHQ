// The event log's worker (events-store.ts) under both runtimes, and an append's one transaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

test("an existing readers table gains read_at and skipped_acked without losing its cursors; only a row with evidence of a read is backfilled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "events-store-"));
  try {
    // An events.db an earlier release wrote: no read_at or skipped_acked column, rows created at the tail and never read, a skipped range, an acknowledged range.
    const old = new DatabaseSync(join(dir, "old.db"));
    old.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE readers (reader TEXT PRIMARY KEY, sel TEXT, acked INTEGER NOT NULL, at INTEGER NOT NULL, gap_at INTEGER, gap_why TEXT, skipped INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE ranges (id TEXT PRIMARY KEY, reader TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, acked INTEGER NOT NULL, served INTEGER NOT NULL, task TEXT, tries INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, at INTEGER NOT NULL, why TEXT);`);
    // `module:ship:issues`: a pre-upgrade module reader that carried a retention gap but cut no range (a code service reads through
    // GET /v1/events/log), and `module:ship:prs`: the same with no gap. The upgrade cannot tell either from a reader that never read.
    old.prepare("INSERT INTO readers (reader, sel, acked, at, skipped, gap_at, gap_why) VALUES ('module:design:apps', 'h1', 40, 1000, 0, NULL, NULL), ('module:ship:github', 'h2', 12, 2000, 1, NULL, NULL), ('module:intake:star', 'h3', 30, 3000, 0, NULL, NULL), ('module:design:github', 'h4', 50, 4000, 0, NULL, NULL), ('module:ship:issues', 'h5', 20, 5000, 0, 5500, 'retention'), ('module:ship:prs', 'h6', 21, 6000, 0, NULL, NULL)").run();
    old.prepare("INSERT INTO ranges (id, reader, from_seq, to_seq, acked, served, state, at) VALUES ('r1', 'module:ship:github', 1, 5, 5, 5, 'skipped', 2100), ('r2', 'module:intake:star', 20, 30, 28, 30, 'fired', 3100), ('r3', 'module:design:github', 40, 50, 39, 50, 'done', 4100)").run();
    // r2 acknowledged a page (acked 28 >= from_seq 20); r3 was reset or never read (acked 39 = from_seq - 1), so it stays null.
    old.close();
    const db = openEventsDb({ file: join(dir, "old.db") });
    try {
      const get = (reader: string) => db.call<{ acked: number; read_at: number | null; skipped: number; skipped_acked: number }>("reader.get", { reader });
      // Both cursors survive the ALTER. A row with evidence of a read is backfilled to that time; every other pre-upgrade row is
      // `0` (unknown: the upgrade cannot tell "never read" from "read, then fell behind"), never NULL (which means provably never read).
      assert.deepEqual(await get("module:design:apps"), { reader: "module:design:apps", sel: "h1", acked: 40, at: 1000, gap_at: null, gap_why: null, skipped: 0, skipped_acked: 0, read_at: 0 });
      // A skipped range is not an acknowledgement: it advances the cursor and counts a skip, but proves no read, so the row stays
      // unknown (it was read when `read_at` is absent from the upgrade, and a legacy row cannot tell a skip from a read).
      assert.deepEqual(await get("module:ship:github"), { reader: "module:ship:github", sel: "h2", acked: 12, at: 2000, gap_at: null, gap_why: null, skipped: 1, skipped_acked: 0, read_at: 0 });
      assert.equal((await get("module:intake:star")).read_at, 3100, "a range it acknowledged proves a read");
      assert.equal((await get("module:design:github")).read_at, 0, "a range that never advanced its cursor is unknown, not a read");
      // A pre-upgrade gap is preserved with the row still unknown: its note is not retracted (the Steward reports it that day), and no
      // new retention gap is recorded for it, so a false gap an earlier pass wrote clears with the tidy instead of re-filing forever.
      assert.deepEqual(await get("module:ship:issues"), { reader: "module:ship:issues", sel: "h5", acked: 20, at: 5000, gap_at: 5500, gap_why: "retention", skipped: 0, skipped_acked: 0, read_at: 0 });
      assert.equal((await get("module:ship:prs")).read_at, 0);
      // An ack after the upgrade marks the row read too, and baselines the skip it counted: only a later skip reports.
      await db.call("range.ack", { id: "r1", through: 5 });
      const acked = await get("module:ship:github");
      assert.notEqual(acked.read_at, null);
      assert.deepEqual([acked.skipped, acked.skipped_acked], [1, 1], "the acknowledged skip stays counted, but is no longer open");
    } finally { await db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
