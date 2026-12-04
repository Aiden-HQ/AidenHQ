import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "bun:test";
import { openStore } from "../src/store.js";

it("a file written before the SDK port opens in place: kv, a waiting message and a told row read, and the queue still trims to 200", () => {
  const file = join(mkdtempSync(join(tmpdir(), "notify-")), "notify.sqlite");
  copyFileSync(new URL("./fixtures/notify-before-sdk.db", import.meta.url), file);
  const store = openStore(file);
  expect(store.getKv("digest:slot")).toBe("2026-12-01T08");
  expect(store.getKv("missing")).toBeUndefined();
  expect(store.waiting()).toEqual([{ id: 1, msg: { m: { kind: "alert", text: "down" }, to: "channel-telegram", at: 1764576000000, keep: true } }]);
  expect(store.recentTold(30, 10, Date.parse("2026-12-04T00:00:00Z"))).toMatchObject([{ source: "aiden", task: "WOR-1", kind: "fyi", text: "hello world" }]);
  for (let i = 0; i < 205; i++) store.wait({ i });
  expect(store.waiting()).toHaveLength(200);
  store.done(store.waiting()[0]!.id);
  expect(store.waiting()).toHaveLength(199);
});
