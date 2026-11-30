import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileStore, flushEvents, sendEvents, SEND_BYTES, type EventPost, type SourceEventLike } from "../src/event-send.ts";

const ev = (id: string): SourceEventLike => ({ connection: "c", resource: "r", id, kind: "message" });
const dir = () => join(mkdtempSync(join(tmpdir(), "event-send-")), "out.json");

/** A kernel that answers `status` and, on a 200, logs each id once (a repeat is a duplicate). */
function fakeKernel() {
  const k = { status: 200, retryAfterS: undefined as number | undefined, seen: [] as string[], refuse: new Set<string>() };
  const post: EventPost = async ({ events }) => {
    if (k.status !== 200) return { status: k.status, retryAfterS: k.retryAfterS };
    return { status: 200, json: { results: events.map((e, index) => (k.refuse.has(e.id) ? { index, refused: "bad" } : k.seen.includes(e.id) ? { id: e.id, duplicate: true } : (k.seen.push(e.id), { id: e.id, seq: k.seen.length }))) } };
  };
  return Object.assign(k, { post });
}

test("429, 503 and a dead kernel keep the store; a restart sends each event once", async () => {
  const path = dir();
  const k = fakeKernel();
  const first = fileStore(path);
  first.save([ev("a"), ev("b"), ev("c")]);
  k.status = 429; k.retryAfterS = 2;
  assert.deepEqual(await flushEvents(first, k.post), { sent: 0, left: 3, retryAfterMs: 2000 });
  k.status = 503; k.retryAfterS = 5;
  assert.equal((await flushEvents(first, k.post)).left, 3);
  const dead: EventPost = async () => { throw new Error("ECONNREFUSED"); };
  assert.equal((await flushEvents(first, dead)).left, 3);
  assert.deepEqual(k.seen, []);
  // A new process on the same file: it holds the three, and a flush sends each once, even when the kernel saw some earlier.
  const restarted = fileStore(path);
  assert.equal(restarted.load().length, 3);
  k.status = 200;
  assert.deepEqual(await flushEvents(restarted, k.post), { sent: 3, left: 0 });
  assert.deepEqual(k.seen, ["a", "b", "c"]);
  assert.deepEqual(fileStore(path).load(), []);
});

test("a whole-batch 403 or 422 keeps every event; only per-event refusals leave", async () => {
  const path = dir();
  const k = fakeKernel();
  const store = fileStore(path);
  store.save([ev("a"), ev("b")]);
  for (const status of [403, 422]) {
    k.status = status;
    const r = await sendEvents(k.post, store.load());
    assert.deepEqual(r, { sent: [], refused: [] });
    assert.equal((await flushEvents(store, k.post)).left, 2);
  }
  k.status = 200;
  k.refuse.add("a");
  const reported: string[] = [];
  const r = await flushEvents(store, k.post, (x) => reported.push(x.id));
  assert.deepEqual({ sent: r.sent, left: r.left, reported }, { sent: 1, left: 0, reported: ["a"] });
  assert.deepEqual(k.seen, ["b"]);
});

test("an event over the batch byte limit is refused on its own; the events behind it still send", async () => {
  const path = dir();
  const k = fakeKernel();
  const store = fileStore(path);
  const big: SourceEventLike = { ...ev("big"), text: "x".repeat(1_100_000) };
  store.save([big, ev("small")]);
  // The kernel refuses any request over 1,000,000 bytes (413), or any event list over it (422).
  const post: EventPost = async (body) => (Buffer.byteLength(JSON.stringify(body)) > SEND_BYTES ? { status: 413 } : k.post(body));

  assert.deepEqual(await sendEvents(post, [big, ev("small")]), { sent: ["small"], refused: [{ id: "big", why: "too large" }] });
  assert.deepEqual(k.seen, ["small"]);

  const reported: { id: string; why: string }[] = [];
  const r = await flushEvents(store, post, (x) => reported.push(x));
  assert.deepEqual({ sent: r.sent, left: r.left, reported }, { sent: 1, left: 0, reported: [{ id: "big", why: "too large" }] });
  assert.deepEqual(fileStore(path).load(), []);
  assert.deepEqual(k.seen, ["small"]);
});

const req = (e: SourceEventLike) => Buffer.byteLength(JSON.stringify({ events: [e] }));
const arr = (e: SourceEventLike) => Buffer.byteLength(JSON.stringify([e]));

test("an event too big to group but inside the kernel's request limit is still sent, alone", async () => {
  const k = fakeKernel();
  // Over the batching cushion, under the kernel's 1,000,000-byte request limit: sent alone, as before.
  const alone: SourceEventLike = { ...ev("alone"), text: "x".repeat(999_850) };
  assert.ok(arr(alone) > SEND_BYTES - 100 && req(alone) <= SEND_BYTES);
  const post: EventPost = async (body) => (Buffer.byteLength(JSON.stringify(body)) > SEND_BYTES ? { status: 413 } : k.post(body));
  assert.deepEqual(await sendEvents(post, [alone, ev("small")]), { sent: ["alone", "small"], refused: [] });
  assert.deepEqual(k.seen, ["alone", "small"]);
});

test("an event whose request body would exceed the kernel's limit is refused, though its bare array fits", async () => {
  const k = fakeKernel();
  // The bare array is inside 1,000,000 but the `{"events":[...]}` the kernel limits is not: posting it would 413 forever.
  const edge: SourceEventLike = { ...ev("edge"), text: "x".repeat(999_920) };
  assert.ok(arr(edge) <= SEND_BYTES && req(edge) > SEND_BYTES);
  const post: EventPost = async (body) => (Buffer.byteLength(JSON.stringify(body)) > SEND_BYTES ? { status: 413 } : k.post(body));
  assert.deepEqual(await sendEvents(post, [edge, ev("small")]), { sent: ["small"], refused: [{ id: "edge", why: "too large" }] });
  assert.deepEqual(k.seen, ["small"]);
});
