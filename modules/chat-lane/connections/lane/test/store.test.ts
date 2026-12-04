import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { openLaneStore } from "../src/lane/store.js";

it("a file written before the SDK port opens in place: kv, turns, wakes and owed rows read, and the restart rules hold", () => {
  const file = join(mkdtempSync(join(tmpdir(), "lane-")), "lane.sqlite");
  copyFileSync(new URL("./fixtures/lane-before-sdk.db", import.meta.url), file);
  const store = openLaneStore(file);
  expect(store.getKv("tg:offset")).toBe("42");
  expect(store.turns("aria").map((t) => [t.id, t.status])).toEqual([[2, "running"], [1, "ok"]]);
  // The turn left running is marked once, and only a chat one is returned.
  expect(store.interrupted()).toMatchObject([{ agent: "aria", received_at: 2000 }]);
  expect(store.turns("aria")[0]!.error).toBe("interrupted by a restart");
  // Wakes taken but never delivered are due again; the delivered one is not.
  expect(store.takeDue(10_000).map((w) => [w.id, w.note, w.chat, w.task, w.caller])).toEqual([[1, "pending note", 1, null, "agent-1"], [3, "taken not done", 0, "WOR-6", null]]);
  expect(store.pendingWakes("aria")).toEqual([]);
  // Owed rows: continue and task, with their answers and task columns.
  expect(store.due("continue", 10_000)).toMatchObject([{ ask: "ask one", answers: "c-1", task: null }]);
  expect(store.due("task", 10_000)).toMatchObject([{ ask: "bg", answers: null, task: "WOR-9" }]);
  store.settleTasks("aria", 11_000, "WOR-9");
  expect(store.due("task", 12_000)).toEqual([]);
  expect(store.addWake("aria", 1, "n", false, null)).toBe(4);
});
