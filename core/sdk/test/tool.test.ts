import { expect, test } from "bun:test";
import { z } from "zod";
import { describeTool, defineRead, defineWrite } from "../src/tool.ts";

const input = z.object({ n: z.string().transform((s) => Number(s)) });

test("a read's callback gets the arguments parsed once", async () => {
  const seen: unknown[] = [];
  const t = defineRead("d", input, async (a, c: string) => {
    seen.push(a, c);
    return a.n + 1;
  });
  expect(await t.run({ n: "4" }, "ctx")).toBe(5);
  expect(seen).toEqual([{ n: 4 }, "ctx"]);
  await expect(t.run({ n: 4 }, "ctx")).rejects.toThrow();
});

test("a write's plan gets parsed input and may be synchronous", async () => {
  const t = defineWrite("d", input, (a, _c: null) => ({ requests: [{ method: "POST", path: `/${a.n}` }] }));
  expect(await t.plan({ n: "7" }, null)).toEqual({ requests: [{ method: "POST", path: "/7" }] });
});

test("a write's args hook gets parsed input, and arguments that do not parse go back untouched", async () => {
  const t = defineWrite("d", input, () => ({ requests: [] }), async (a, _c: null, recheck) => ({ got: a.n, recheck }));
  expect(await t.args!({ n: "3" }, null, true)).toEqual({ got: 3, recheck: true });
  expect(await t.args!({ n: 3 }, null)).toEqual({ n: 3 });
});

test("describeTool shows the schema as it is written, before transforms", () => {
  expect(describeTool({ description: "d", input })).toEqual({ description: "d", input_schema: expect.objectContaining({ type: "object", properties: { n: { type: "string" } } }) });
});
