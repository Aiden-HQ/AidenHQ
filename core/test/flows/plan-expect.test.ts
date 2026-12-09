import { expect, test } from "bun:test";
import { parseManifest } from "@aidenhq/core-sdk";
import { checkPlan } from "../../src/modhost/index.ts";

// A plan's `expect` read-back: a GET after the plan's one write (one, or one per thread of a batch), so what each proves covers everything written before it.
type PlanRequest = Extract<Parameters<typeof checkPlan>[1]["plan"], { requests: unknown }>["requests"][number];
const parsed = parseManifest(
  {
    protocol: 2, version: "1.0.0", core: "^1.0.0",
    name: "demo",
    title: "Demo",
    description: "A demo module",
    connections: { demo: { transport: { kind: "http", base: "https://api.example.test", auth: "none" }, tools: { read: [], write: ["put"], destructive: [] }, sends: { put: { none: "changes a label only" } } } },
  },
  "official",
);
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const connection = parsed.manifest.connections?.demo;
if (!connection) throw new Error("no demo connection");
const verify = { format: "json" as const, routes: ["POST /v1/labels", "GET /v1/labels/[^/]+"] };
const write: PlanRequest = { method: "POST", path: "/v1/labels", body: { add: "INBOX" } };
const readBack: PlanRequest = { method: "GET", path: "/v1/labels/x", expect: { at: "/labels", includes: "INBOX", why: "it did not land" } };
const check = (requests: PlanRequest[]) => checkPlan(connection, { tool: { verify }, plan: { requests }, args: {}, allowHttp: false });

test("read-backs are GETs after the plan's one write, one or many, and no write may follow one", async () => {
  // One write then one read-back (the single restore), and one write then a read-back per thread (a batch restore).
  expect(await check([write, readBack])).toBeUndefined();
  expect(await check([write, readBack, { ...readBack, path: "/v1/labels/y" }, { ...readBack, path: "/v1/labels/z" }])).toBeUndefined();
  // The write itself carries no read-back, and a read-back before the write is refused.
  expect(await check([readBack, write])).toContain("a read-back is a GET after the plan's one write");
  expect(await check([{ ...write, ...(readBack.expect ? { expect: readBack.expect } : {}) }])).toContain("a read-back is a GET after the plan's one write");
  // A plan with read-backs holds one write, then GETs: a second write, before or after a read-back, is refused.
  expect(await check([write, write, readBack])).toContain("a plan with read-backs holds its one write, then GETs");
  expect(await check([write, readBack, write])).toContain("a plan with read-backs holds its one write, then GETs");
});
