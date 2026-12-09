import { expect, test } from "bun:test";
import { deliverOnce, isMap, readTool, REPO_NAME, type HostApi } from "../src/index.ts";

test("isMap takes a plain object only", () => {
  expect([{}, { a: 1 }].every(isMap)).toBe(true);
  expect([null, undefined, [], "x", 1].some(isMap)).toBe(false);
});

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

test("readTool unwraps a tool's ok answer and throws on anything else", async () => {
  const ctx = (answer: unknown) => ({ tools: { call: async () => answer } });
  expect(await readTool(ctx({ kind: "ok", result: { a: 1 } }), "c", "t", {})).toEqual({ a: 1 });
  await expect(readTool(ctx({ kind: "refused", code: "denied", why: "no grant" }), "c", "t", {})).rejects.toThrow(/no grant/);
  await expect(readTool(ctx({ kind: "failed", error: "boom" }), "c", "t", {})).rejects.toThrow(/boom/);
});

test("readTool turns a rate-limit failure that names its reset into a RetryAt, and leaves other failures plain", async () => {
  const { readTool, retryAtOf } = await import("../src/source-module.ts");
  const at = new Date(Date.now() + 60_000).toISOString();
  const failing = (error: string) => ({ tools: { call: async () => ({ kind: "failed" as const, error }) } }) as never;
  const limited = await readTool(failing(`rate_limited: GitHub's budget for this read is used up; GitHub's rate limit resets at ${at}`), "github", "pr_state", {}).catch((e: unknown) => e);
  expect(retryAtOf(limited)).toBe(Date.parse(at));
  expect((limited as Error).message).toContain("pr_state failed: rate_limited");
  // A reset already past, or any other failure, is an ordinary error: it counts as a try.
  const past = await readTool(failing("rate_limited: used up; resets at 2020-01-01T00:00:00.000Z"), "github", "pr_state", {}).catch((e: unknown) => e);
  expect(retryAtOf(past)).toBeUndefined();
  expect(retryAtOf(await readTool(failing("not found"), "github", "pr_state", {}).catch((e: unknown) => e))).toBeUndefined();
});
