// One durable, idempotent write (once.ts): the kernel's one path for a channel's repeat, an outcome post, a cp call and a lane turn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createOnce } from "../src/once.ts";

const db = () => new DatabaseSync(":memory:");

test("a key runs its write once and returns the first result; a concurrent repeat joins it", async () => {
  const once = createOnce(db());
  let runs = 0;
  const write = async () => (runs++, { id: "c-1" });
  const [a, b] = await Promise.all([once("k", write), once("k", write)]);
  const c = await once("k", write);
  assert.deepEqual([a.value, b.value, c.value], [{ id: "c-1" }, { id: "c-1" }, { id: "c-1" }]);
  assert.equal(runs, 1, "three calls, one write");
  assert.equal(a.again, false, "the first call is the write");
  assert.equal(c.again, true, "a later one replays the first result");
});

test("a refusal clears the key, so its retry writes again; an unknown outcome keeps it, so its retry is told", async () => {
  const once = createOnce(db());
  const refused = Object.assign(new Error("no"), { code: "refused" });
  await assert.rejects(once("r", async () => { throw refused; }), refused);
  let runs = 0;
  assert.deepEqual((await once("r", async () => (runs++, "ok"))).value, "ok");
  assert.equal(runs, 1, "a certain failure clears its key: the retry is a fresh write");
  const unknown = Object.assign(new Error("timeout"), { code: "unknown" });
  let told = null;
  await assert.rejects(once("u", async (retry, since) => { told = [retry, since]; throw unknown; }), unknown);
  assert.deepEqual(told, [false, undefined], "the first try is not a retry");
  await assert.rejects(once("u", async (retry, since) => { assert.equal(retry, true, "a pending key's retry is told"); assert.equal(typeof since, "number", "with the pending key's time"); throw unknown; }), unknown);
});

test("past its maxAge a key writes again as a fresh one, and its namespace's expired rows are swept", async () => {
  const d = db();
  const once = createOnce(d);
  const old = Date.now() - 8 * 86_400_000;
  // Two 8-day-old keys in telegram's namespace, one under slack's: only telegram's window sweeps its own.
  d.prepare("INSERT INTO pc_writes (key, result, at) VALUES (?, ?, ?)").run("channel:telegram\nmsg:u-1", JSON.stringify({ n: 1 }), old);
  d.prepare("INSERT INTO pc_writes (key, result, at) VALUES (?, ?, ?)").run("channel:telegram\nmsg:old", JSON.stringify({}), old);
  d.prepare("INSERT INTO pc_writes (key, result, at) VALUES (?, ?, ?)").run("channel:slack\nmsg:old", JSON.stringify({}), old);
  let runs = 0;
  const fresh = await once("channel:telegram\nmsg:u-1", async (retry) => { runs++; assert.equal(retry, false, "an expired key is fresh"); return { n: 2 }; }, { maxAge: 7 * 86_400_000, prune: "channel:telegram\n" });
  assert.deepEqual(fresh.value, { n: 2 });
  assert.equal(runs, 1, "past the window the write runs again");
  const count = (key) => d.prepare("SELECT COUNT(*) AS n FROM pc_writes WHERE key = ?").get(key).n;
  assert.equal(count("channel:telegram\nmsg:old"), 0, "the namespace's expired rows are swept");
  assert.equal(count("channel:slack\nmsg:old"), 1, "another namespace's rows are not touched");
  assert.equal(count("channel:telegram\nmsg:u-1"), 1, "the key that wrote is kept, under its fresh window");
});
