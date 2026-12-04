import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/sqlite.ts";
import { outbox } from "../src/outbox.ts";
import type { EventPost } from "../src/event-send.ts";

test("outbox: a row its sink refuses for good is set aside and the rows behind it go; a transient failure keeps the row", async () => {
  const db = openDb(":memory:");
  const box = outbox(db, "warehouse");
  for (const v of ["a", "bad", "c"]) box.push({ v });
  const got: string[] = [];
  let down = true;
  const pass = box.each(async (p) => { if (p.v === "c" && down) throw new Error("ECONNRESET"); if (p.v === "bad") throw Object.assign(new Error("bad row"), { permanent: true }); got.push(p.v); }, (e) => (e as { permanent?: boolean }).permanent === true);
  await assert.rejects(pass(), /ECONNRESET/);
  assert.deepEqual(got, ["a"]);
  assert.equal(box.left(), 1);
  down = false;
  assert.deepEqual(await pass(), { sent: 1, left: 0 });
  assert.deepEqual(got, ["a", "c"]);
  assert.equal((db.prepare("SELECT count(*) AS n FROM outbox WHERE dead = 1").get() as { n: number }).n, 1);
});

test("outbox events: sent rows leave, a refused one is set aside, and the kernel's Retry-After reaches drainLoop", async () => {
  const db = openDb(":memory:");
  const box = outbox(db, "kernel");
  const ev = (id: string) => ({ connection: "c", resource: "r", id, kind: "message" });
  box.push(ev("1")); box.push(ev("2"));
  let status = 429;
  const post: EventPost = async ({ events }) => status !== 200 ? { status, retryAfterS: 7 } : { status: 200, json: { results: events.map((e, index) => (e.id === "2" ? { index, refused: "bad" } : { id: e.id, seq: index + 1 })) } };
  const refused: string[] = [];
  const pass = box.events(post, (r) => refused.push(r.id));
  assert.deepEqual(await pass(), { sent: 0, left: 2, retryAfterMs: 7000 });
  status = 200;
  assert.deepEqual(await pass(), { sent: 2, left: 0 });
  assert.deepEqual(refused, ["2"]);
  assert.equal((db.prepare("SELECT count(*) AS n FROM outbox WHERE dead = 1").get() as { n: number }).n, 1);
});

test("outbox events: a live event and its replay share an id, so they go in separate passes and neither is lost", async () => {
  const db = openDb(":memory:");
  const box = outbox(db, "kernel");
  box.push({ connection: "c", resource: "r", id: "1", kind: "message" });
  box.push({ connection: "c", resource: "r", id: "1", kind: "message", replay: "run" });
  const posted: number[] = [];
  const post: EventPost = async ({ events }) => (posted.push(events.length), { status: 200, json: { results: events.map((e, i) => ({ id: e.id, seq: i + 1 })) } });
  assert.deepEqual(await box.events(post)(), { sent: 1, left: 1 });
  assert.deepEqual(await box.events(post)(), { sent: 1, left: 0 });
  assert.deepEqual(posted, [1, 1]);
});
