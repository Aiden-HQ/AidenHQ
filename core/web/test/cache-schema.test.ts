// The device cache (web/src/cache.ts) never paints an entry an older board wrote: the Tasks page reads cards with a `lane`,
// which a schema-2 `board` entry lacks, and the agent page reads `runs` where a schema-3 one has `activity`.
import { afterEach, expect, it } from "bun:test";
import { adoptStoredAccount, clearCache, peek } from "../src/cache";

afterEach(() => {
  clearCache();
  localStorage.clear();
});

it("drops a board entry written in the old shape and keeps one in the current shape", () => {
  localStorage.setItem("aidenhq.cache.account", "u1");
  localStorage.setItem("aidenhq.cache.board", JSON.stringify({ account: "u1", at: 1, data: { work: [{ id: "t1" }] }, schema: 3 }));
  localStorage.setItem("aidenhq.cache.home", JSON.stringify({ account: "u1", at: 1, data: { ok: true }, schema: 4 }));
  adoptStoredAccount();
  expect(peek("board")).toBeUndefined();
  expect(peek("home")?.data).toEqual({ ok: true });
});
