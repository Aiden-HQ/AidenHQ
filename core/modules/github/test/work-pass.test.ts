import { expect, setSystemTime, test } from "bun:test";
import { EVENT_BUDGET_MS, RetryAt, type HostApi } from "@aidenhq/core-sdk";
import { handleWork } from "../src/work-pass.ts";

// The work pass's batch: replayed receipts never spend its budget, while a fresh event past the budget waits for the next call.

const BASE = Date.parse("2026-12-16T20:00:00Z");
const tick = (position: string) => ({ position, kind: "github.tick" });
const stored = (position: string) => [{ position, kind: "emit" as const, event: "github.due", body: {} }];

function fakeHost(receipts: Record<string, unknown>, onRead: () => void): { ctx: HostApi; stores: string[] } {
  const stores: string[] = [];
  const query = async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("select effects from deliveries where position = $1")) {
      onRead();
      const row = receipts[String(params?.[0])];
      return { rows: row === undefined ? [] : [{ effects: row }], rowCount: row === undefined ? 0 : 1 };
    }
    if (sql.startsWith("insert into deliveries")) stores.push(String(params?.[0]));
    return { rows: [], rowCount: 0 };
  };
  const ctx = {
    call: { deadline: () => BASE + 60_000, signal: new AbortController().signal },
    db: { query, tx: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) },
  } as unknown as HostApi;
  return { ctx, stores };
}

test("replayed receipts bypass the batch budget and the first fresh event still runs", async () => {
  setSystemTime(new Date(BASE));
  try {
    const receipts = { "work|r1": stored("r1"), "work|r2": stored("r2") };
    // The first receipt read takes the pass past EVENT_BUDGET_MS.
    const { ctx, stores } = fakeHost(receipts, () => setSystemTime(new Date(BASE + EVENT_BUDGET_MS + 1_000)));
    const out = await handleWork(ctx, [tick("r1"), tick("r2"), tick("f1")]);
    expect(out).toEqual([...stored("r1"), ...stored("r2")]);
    expect(stores).toEqual(["work|f1"]);
  } finally {
    setSystemTime();
  }
});

test("the batch budget hands back the next fresh event once one has run", async () => {
  setSystemTime(new Date(BASE));
  try {
    const { ctx, stores } = fakeHost({}, () => setSystemTime(new Date(BASE + EVENT_BUDGET_MS + 1_000)));
    const err = await handleWork(ctx, [tick("f1"), tick("f2")]).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RetryAt);
    expect(stores).toEqual(["work|f1"]);
  } finally {
    setSystemTime();
  }
});
