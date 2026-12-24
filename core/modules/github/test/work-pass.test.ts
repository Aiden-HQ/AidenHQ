import { expect, setSystemTime, test } from "bun:test";
import { EVENT_BUDGET_MS, PASS_RESERVE_MS, RetryAt, type HostApi } from "@aidenhq/core-sdk";
import { handleWork } from "../src/work-pass.ts";

// The work pass's batch: replayed receipts never spend its budget, while a fresh event past the budget waits for the next call.

const BASE = Date.parse("2026-12-16T20:00:00Z");
const tick = (position: string) => ({ position, kind: "github.tick" });
const stored = (position: string) => [{ position, kind: "emit" as const, event: "github.due", body: {} }];

function fakeHost(
  receipts: Record<string, unknown>,
  onRead: () => void,
  o: { deadline?: number; pending?: boolean; stashRead?: (sql: string, params?: unknown[]) => Promise<unknown> } = {},
): { ctx: HostApi; stores: string[]; queries: string[] } {
  const stores: string[] = [];
  const queries: string[] = [];
  const query = async (sql: string, params?: unknown[]) => {
    queries.push(sql);
    if (sql.startsWith("select effects from deliveries where position = $1")) {
      onRead();
      const row = receipts[String(params?.[0])];
      return { rows: row === undefined ? [] : [{ effects: row }], rowCount: row === undefined ? 0 : 1 };
    }
    if (sql.startsWith("select effects from deliveries where position collate \"C\" >= $1")) {
      if (o.stashRead) return await o.stashRead(sql, params);
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("select 1 from upgrade_problems")) return { rows: [], rowCount: o.pending ? 1 : 0 };
    if (sql.startsWith("insert into deliveries")) stores.push(String(params?.[0]));
    return { rows: [], rowCount: 0 };
  };
  const ctx = {
    call: { deadline: () => o.deadline ?? BASE + 60_000, signal: new AbortController().signal },
    db: { query, tx: async (fn: (tx: { query: typeof query }) => Promise<unknown>) => fn({ query }) },
  } as unknown as HostApi;
  return { ctx, stores, queries };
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

test("a work pass at its reserve stops with RetryAt before reading or storing", async () => {
  setSystemTime(new Date(BASE));
  try {
    const deadline = BASE + PASS_RESERVE_MS;
    const { ctx, stores, queries } = fakeHost({}, () => {}, { deadline });
    const err = await handleWork(ctx, [tick("f1")]).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RetryAt);
    expect(queries).toEqual([]);
    expect(stores).toEqual([]);
    expect(Date.now()).toBeLessThan(deadline);
  } finally {
    setSystemTime();
  }
});

test("a hanging stash read is cut with RetryAt before the call deadline and never uses starts_with", async () => {
  setSystemTime(new Date(BASE));
  try {
    const deadline = BASE + PASS_RESERVE_MS + 400;
    const { ctx, stores, queries } = fakeHost({}, () => {}, { deadline, stashRead: () => new Promise(() => {}) });
    const started = performance.now();
    const err = await handleWork(ctx, [tick("f1")]).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RetryAt);
    expect(stores).toEqual([]);
    expect(performance.now() - started).toBeLessThan(deadline - BASE);
    expect(queries.some((q) => q.includes("where position collate \"C\" >= $1 and position collate \"C\" < $2"))).toBe(true);
    expect(queries.every((q) => !q.includes("starts_with"))).toBe(true);
  } finally {
    setSystemTime();
  }
});

test("a pass does not store its answer once less than the reserve remains", async () => {
  setSystemTime(new Date(BASE));
  try {
    const deadline = BASE + 60_000;
    const { ctx, stores, queries } = fakeHost({}, () => {}, {
      deadline,
      stashRead: async () => {
        setSystemTime(new Date(deadline - PASS_RESERVE_MS + 1));
        return { rows: [], rowCount: 0 };
      },
    });
    const err = await handleWork(ctx, [tick("f1")]).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RetryAt);
    expect(stores).toEqual([]);
    expect(queries.some((q) => q.startsWith("insert into deliveries"))).toBe(false);
  } finally {
    setSystemTime();
  }
});

test("work remaining returns one github.due continuation and keeps stashed effects", async () => {
  setSystemTime(new Date(BASE));
  try {
    const stashed = { position: "f1", kind: "call" as const, connection: "github", tool: "github_rerun_run", args: {} };
    const { ctx, stores, queries } = fakeHost({}, () => {}, {
      pending: true,
      stashRead: async () => ({ rows: [{ effects: [stashed] }], rowCount: 1 }),
    });
    const out = await handleWork(ctx, [tick("f1")]);
    expect(out.filter((e) => e.kind === "emit" && e.event === "github.due")).toHaveLength(1);
    expect(out.filter((e) => e.kind === "call")).toEqual([stashed]);
    expect(stores).toEqual(["work|f1"]);
    expect(queries.some((q) => q.startsWith("delete from deliveries where position collate \"C\" >= $1 and position collate \"C\" < $2"))).toBe(true);
    expect(queries.every((q) => !q.includes("starts_with"))).toBe(true);
  } finally {
    setSystemTime();
  }
});

test("a replayed work pass keeps a call's explicit effect key and source events", async () => {
  setSystemTime(new Date(BASE));
  try {
    const call = {
      position: "r1",
      kind: "call" as const,
      connection: "github",
      tool: "github_product_issue",
      args: { fingerprint: "product-bug:boot-loop" },
      ref: "product-bug:boot-loop",
      key: "upgrade:9001",
      of: ["7001"],
    };
    const { ctx } = fakeHost({ "work|r1": [call] }, () => {});
    expect(await handleWork(ctx, [tick("r1")])).toEqual([call]);
  } finally {
    setSystemTime();
  }
});
