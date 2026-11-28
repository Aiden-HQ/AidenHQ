import { test } from "node:test";
import assert from "node:assert/strict";
import { pageRows, unchangedSince } from "../src/repeat.ts";

test("a repeat read in one run is answered 'unchanged' until the result changes or the caller asks for it in full", () => {
  assert.equal(unchangedSince("run-1", "task_get:a", { n: 1 }), undefined, "the first read is whole");
  assert.match(unchangedSince("run-1", "task_get:a", { n: 1 })!.note, /Unchanged since .* `full: true`/);
  assert.equal(unchangedSince("run-1", "task_get:a", { n: 1 }, true), undefined, "asked in full");
  assert.equal(unchangedSince("run-1", "task_get:a", { n: 2 }), undefined, "a changed result is whole");
  assert.equal(unchangedSince("run-2", "task_get:a", { n: 2 }), undefined, "another run has not read it");
  assert.equal(unchangedSince(undefined, "task_get:a", { n: 2 }), undefined, "no run, no shortcut");
});

test("a page is whole rows within the size, and says where the next one starts", () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ i, pad: "x".repeat(100) }));
  const page = pageRows(rows, { max: 400 });
  assert.equal(page.rows.length, 3);
  assert.equal(page.more, "7 more: call again with cursor 3");
  assert.deepEqual(pageRows(rows, { offset: 9, max: 400 }), { rows: [rows[9]] });
  assert.equal(pageRows(rows, { limit: 2 }).rows.length, 2);
});
