import { expect, test } from "bun:test";
import { parseManifest } from "@aidenhq/core-sdk";
import { checkPlan } from "../../src/modhost/index.ts";

// A plan's `expect` read-back: the second request of a plan of two, a GET after its one idempotent write, so what it proves covers the whole plan.
type PlanRequest = Extract<Parameters<typeof checkPlan>[1]["plan"], { requests: unknown }>["requests"][number];
const parsed = parseManifest(
  {
    protocol: 2,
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

test("a read-back is accepted as the GET after the plan's one write and refused anywhere else", async () => {
  expect(await check([write, readBack])).toBeUndefined();
  expect(await check([readBack, write])).toContain("a read-back is the second request of a plan of exactly two");
  expect(await check([{ ...write, ...(readBack.expect ? { expect: readBack.expect } : {}) }])).toContain("a read-back is the second request of a plan of exactly two");
  expect(await check([write, write, readBack])).toContain("a read-back is the second request of a plan of exactly two");
  expect(await check([write, readBack, { ...readBack, path: "/v1/labels/y" }])).toContain("a read-back is the second request of a plan of exactly two");
});
