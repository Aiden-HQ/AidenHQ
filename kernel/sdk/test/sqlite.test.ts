import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kv, openDb, tx } from "../src/sqlite.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "sdk-sqlite-")), "db", "x.sqlite");

test("a nested tx that throws undoes only its own part; the outer one commits", () => {
  const db = openDb(file());
  db.exec("CREATE TABLE t (v TEXT)");
  const add = db.prepare("INSERT INTO t (v) VALUES (?)");
  tx(db, () => {
    add.run("outer");
    assert.throws(() => tx(db, () => { add.run("inner"); throw new Error("inner fails"); }), /inner fails/);
    tx(db, () => add.run("second inner"));
  });
  assert.deepEqual((db.prepare("SELECT v FROM t ORDER BY rowid").all() as { v: string }[]).map((r) => r.v), ["outer", "second inner"]);
  assert.throws(() => tx(db, () => { add.run("gone"); throw new Error("outer fails"); }));
  assert.equal(db.isTransaction, false);
  assert.equal((db.prepare("SELECT count(*) AS n FROM t").get() as { n: number }).n, 2);
  const s = kv(db);
  s.set("a:1", "x"); s.set("a:2", "y"); s.set("b", "z"); s.del("a:2");
  assert.equal(s.get("a:1"), "x");
  assert.equal(s.get("missing"), undefined);
  assert.deepEqual(s.list("a:"), [["a:1", "x"]]);
});

test("WAL and a 5 s busy timeout: a write waits out another connection's write lock instead of failing SQLITE_BUSY", async () => {
  const path = file();
  const db = openDb(path);
  assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
  assert.equal((db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout, 5000);
  db.exec("CREATE TABLE t (v TEXT)");
  // node:sqlite is synchronous, so the lock is held by another process: it takes the write lock, says so, and commits 800 ms later.
  const holder = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(path)});
    db.exec("BEGIN IMMEDIATE; INSERT INTO t (v) VALUES ('holder')");
    console.log("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 800);
  `], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => { holder.stdout!.on("data", (d) => String(d).includes("locked") && resolve()); holder.on("exit", (c) => reject(new Error(`holder exited ${c}`))); });
  const t0 = Date.now();
  tx(db, () => db.prepare("INSERT INTO t (v) VALUES ('waiter')").run());
  const waited = Date.now() - t0;
  assert.ok(waited >= 300 && waited < 5000, `waited ${waited} ms`);
  assert.equal((db.prepare("SELECT count(*) AS n FROM t").get() as { n: number }).n, 2);
  if (holder.exitCode === null) await once(holder, "exit");
});
