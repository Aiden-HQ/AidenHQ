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
