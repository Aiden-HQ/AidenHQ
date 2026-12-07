// The device cache (web/src/cache.ts) never paints an entry an older board wrote: the Tasks page reads cards with a `lane`,
// which an older `board` entry lacks, and the agent page reads `runs` where an older one has `activity`: the stored blob carries the schema and the account.
import { afterEach, expect, it } from "bun:test";
import { adoptStoredAccount, clearCache, peek } from "../src/cache";

afterEach(() => {
  clearCache();
  localStorage.clear();
});

const stored = (buster: string) =>
  JSON.stringify({
    timestamp: 1,
    buster,
    clientState: {
      mutations: [],
      queries: [{ queryKey: ["home"], queryHash: '["home"]', state: { data: { ok: true }, dataUpdateCount: 1, dataUpdatedAt: 1, error: null, errorUpdateCount: 0, errorUpdatedAt: 0, fetchFailureCount: 0, fetchFailureReason: null, fetchMeta: null, isInvalidated: false, status: "success", fetchStatus: "idle" } }],
    },
  });

it("drops entries written in an old shape or for another account, and keeps the current one", () => {
  localStorage.setItem("aidenhq.cache.account", "u1");
  localStorage.setItem("aidenhq.cache.data", stored("5:u1"));
  adoptStoredAccount();
  expect(peek("home")).toBeUndefined();
  localStorage.setItem("aidenhq.cache.data", stored("6:u2"));
  adoptStoredAccount();
  expect(peek("home")).toBeUndefined();
  localStorage.setItem("aidenhq.cache.data", stored("6:u1"));
  adoptStoredAccount();
  expect(peek("home")?.data).toEqual({ ok: true });
});
