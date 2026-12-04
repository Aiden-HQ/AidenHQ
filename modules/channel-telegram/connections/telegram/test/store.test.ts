// The store on the SDK (node:sqlite): a file written by the release before it (the native driver) opens in place, and using a
// pairing code is one transaction with recording the owner chat.
import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tx } from "@aidenhq/sdk/sqlite";
import { openStore } from "../src/store.js";

// Written by the earlier release: owner chat 111 paired at T, a live code (CODE, expiring at T + 15 min), a reply thread, and one
// card shown here with its held tokens.
const FIXTURE = fileURLToPath(new URL("fixtures/telegram-before-sdk.db", import.meta.url));
const T = 1_800_000_000_000;
const CODE = createHash("sha256").update("FIXTURECODE").digest("hex");
const open = () => {
  const path = join(mkdtempSync(join(tmpdir(), "telegram-")), "telegram.sqlite");
  copyFileSync(FIXTURE, path);
  return openStore(path);
};

it("an earlier release's file opens in place", () => {
  const store = open();
  expect(store.ownerChat()).toBe("111");
  expect(store.pairedAt()).toBe(new Date(T).toISOString());
  expect(store.threadOf("telegram", "111", "42")).toBe("issue-1");
  expect(JSON.parse(store.getKv("tok:card-1")!)).toEqual({ approve: "ta", reject: "tr", identifier: "WOR-1", replaced: false });
  expect(store.getKv("held")).toBe('["card-1"]');
  expect(store.getKv("cardmsg:card-1")).toBe("77");
  expect(store.getKv("tg_offset")).toBe("500");
});

it("a code taken in a transaction that is undone stays live, and is then used once", () => {
  const store = open();
  expect(() =>
    tx(store.db, () => {
      expect(store.takePairCode(CODE, "222", T + 60_000)).toBe("paired");
      throw new Error("undo");
    }),
  ).toThrow("undo");
  expect(store.ownerChat()).toBe("111");
  expect(store.pairedAt()).toBe(new Date(T).toISOString());

  expect(store.takePairCode(CODE, "222", T + 60_000)).toBe("paired");
  expect(store.ownerChat()).toBe("222");
  expect(store.takePairCode(CODE, "333", T + 60_000)).toBe("wrong");
  expect(store.ownerChat()).toBe("222");
});
