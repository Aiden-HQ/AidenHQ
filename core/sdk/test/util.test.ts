import { expect, test } from "bun:test";
import { callingAgent, deliverEach, deliverOnce, EVENT_BUDGET_MS, isMap, NeedsAuthorization, readTool, REPO_NAME, retryAtOf, sourceOps, type HostApi, type SourceImpl } from "../src/index.ts";

test("REPO_NAME is owner/name", () => {
  expect(["acme/api", "a-b.c/d_e.f"].every((r) => REPO_NAME.test(r))).toBe(true);
  expect(["acme", "acme/api/x", "acme/", "a b/c", `${"a".repeat(101)}/x`].some((r) => REPO_NAME.test(r))).toBe(false);
});

test("deliverOnce runs the work once per position and replays what it stored", async () => {
  const table = new Map<string, unknown>();
  const query: HostApi["db"]["query"] = async (sql, params = []) => {
    const position = String(params[0]);
    if (sql.startsWith("select")) {
      const effects = table.get(position);
      return effects === undefined ? { rows: [], rowCount: 0 } : { rows: [{ effects }], rowCount: 1 };
    }
    table.set(position, JSON.parse(String(params[1])));
    return { rows: [], rowCount: 1 };
  };
  let runs = 0;
  const work = async () => {
    runs++;
    return [{ n: runs }];
  };
  const stored = (v: unknown) => (Array.isArray(v) ? v.filter(isMap) : []);
  expect(await deliverOnce(query, "7", stored, work)).toEqual([{ n: 1 }]);
  expect(await deliverOnce(query, "7", stored, work)).toEqual([{ n: 1 }]);
  expect(await deliverOnce(query, "8", stored, work)).toEqual([{ n: 2 }]);
  expect(runs).toBe(2);
});

test("deliverEach hands a batch past its budget back, and the retry replays what it handled and goes on", async () => {
  const table = new Map<string, unknown>();
  const query: HostApi["db"]["query"] = async (sql, params = []) => {
    const position = String(params[0]);
    if (sql.startsWith("select")) {
      const effects = table.get(position);
      return effects === undefined ? { rows: [], rowCount: 0 } : { rows: [{ effects }], rowCount: 1 };
    }
    table.set(position, JSON.parse(String(params[1])));
    return { rows: [], rowCount: 1 };
  };
  const ctx = { db: { tx: async <T>(fn: (q: { query: HostApi["db"]["query"] }) => Promise<T>) => fn({ query }) } };
  const handled: string[] = [];
  const work = async (e: { position: string }) => (handled.push(e.position), [{ at: e.position }]);
  const stored = (v: unknown) => (Array.isArray(v) ? v.filter(isMap) : []);
  const batch = ["1", "2", "3"].map((position) => ({ position }));
  // A spent budget still handles one fresh event per call, so every call makes progress.
  for (const want of [["1"], ["1", "2"]]) {
    const thrown = await deliverEach(ctx, batch, stored, work, 0).then(() => undefined, (e: unknown) => e);
    expect(retryAtOf(thrown)).toBeNumber();
    expect(handled).toEqual(want);
  }
  expect(await deliverEach(ctx, batch, stored, work, 0)).toEqual([{ at: "1" }, { at: "2" }, { at: "3" }]);
  expect(handled).toEqual(["1", "2", "3"]);
  // Within its budget a batch is handled whole in one call.
  expect(await deliverEach(ctx, [{ position: "4" }, { position: "5" }], stored, work)).toEqual([{ at: "4" }, { at: "5" }]);
  // A fresh one-event batch is never handed back, even with its budget spent.
  expect(await deliverEach(ctx, [{ position: "6" }], stored, work, 0)).toEqual([{ at: "6" }]);
});

test("the default event budget stays under the kernel's 5 s event deadline", () => {
  expect(EVENT_BUDGET_MS).toBeLessThan(5_000);
});

test("readTool unwraps a tool's ok answer and throws on anything else", async () => {
  const ctx = (answer: unknown) => ({ tools: { call: async () => answer } });
  expect(await readTool(ctx({ kind: "ok", result: { a: 1 } }), "c", "t", {})).toEqual({ a: 1 });
  await expect(readTool(ctx({ kind: "refused", code: "denied", why: "no grant" }), "c", "t", {})).rejects.toThrow(/no grant/);
  await expect(readTool(ctx({ kind: "failed", error: "boom" }), "c", "t", {})).rejects.toThrow(/boom/);
});

test("readTool waits only on a failed answer's structured retryAt, never on its words, and ignores one already past", async () => {
  const { readTool, retryAtOf } = await import("../src/source-module.ts");
  const at = Date.now() + 60_000;
  const failing = (extra: object, error = "pr_state: the vendor budget is used up") => ({ tools: { call: async () => ({ kind: "failed" as const, error, ...extra }) } }) as never;
  const limited = await readTool(failing({ retryAt: at }), "github", "pr_state", {}).catch((e: unknown) => e);
  expect(retryAtOf(limited)).toBe(at);
  expect((limited as Error).message).toContain("pr_state failed: pr_state: the vendor budget");
  expect(retryAtOf(await readTool(failing({ retryAt: Date.now() - 1_000 }), "github", "pr_state", {}).catch((e: unknown) => e))).toBeUndefined();
  const words = failing({}, `rate_limited: used up; GitHub's rate limit resets at ${new Date(at).toISOString()}`);
  expect(retryAtOf(await readTool(words, "github", "pr_state", {}).catch((e: unknown) => e))).toBeUndefined();
});

test("an unauthorized tool answer is NeedsAuthorization, and sourceOps answers it from start and fetch as needsAuthorization", async () => {
  const ctx = { tools: { call: async () => ({ kind: "failed", error: "github has no credential for acct", unauthorized: true }) } } as never;
  const err = await readTool(ctx, "github", "t", {}).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(NeedsAuthorization);
  expect((err as NeedsAuthorization).need).toMatchObject({ cause: "expired", message: expect.stringContaining("no credential") });
  const refuse = async () => readTool(ctx, "github", "t", {});
  const impl = { decl: {}, scopes: refuse, start: refuse, fetch: refuse } as unknown as SourceImpl;
  const ops = sourceOps({ s: impl }) as (rest: string, input: unknown, ctx: HostApi) => Promise<unknown>;
  expect(await ops("s.start", { account: "a", scope: "c", since: "now" }, ctx as never)).toMatchObject({ needsAuthorization: { cause: "expired" } });
  expect(await ops("s.fetch", { account: "a", scope: "c", from: { since: "2026-12-01T00:00:00Z" }, mode: "live" }, ctx as never)).toMatchObject({ needsAuthorization: { cause: "expired" } });
});

test("sourceOps reads a module's CursorInvalid as a dead cursor, and a vendor's words about the token as a plain failure", async () => {
  const { CursorInvalid } = await import("../src/source-module.ts");
  const ops = (fail: () => never) => {
    const dead = async () => fail();
    const impl = { decl: {}, scopes: dead, start: dead, fetch: dead } as unknown as SourceImpl;
    return sourceOps({ s: impl }) as (rest: string, input: unknown, ctx: HostApi) => Promise<unknown>;
  };
  const input = { account: "a", scope: "c", from: { token: "t", page: "p" }, mode: "live" };
  expect(await ops(() => { throw new CursorInvalid("gone"); })("s.fetch", input, {} as never)).toEqual({ cursorInvalid: true });
  await expect(ops(() => { throw new Error("invalid page token"); })("s.fetch", input, {} as never)).rejects.toThrow("invalid page token");
});

test("callingAgent names the agent a call runs as, and nobody when the host refuses or answers otherwise", async () => {
  const host = (answer: () => Promise<unknown>) => ({ host: answer }) as never;
  expect(await callingAgent(host(async () => ({ key: "aria", name: "Aria" })))).toEqual({ key: "aria", name: "Aria" });
  expect(await callingAgent(host(async () => Promise.reject(new Error("only an agent's own call asks who it runs as"))))).toBeUndefined();
  expect(await callingAgent(host(async () => ({ key: "aria" })))).toBeUndefined();
  expect(await callingAgent(host(async () => null))).toBeUndefined();
});
