import { expect, test } from "bun:test";
import { parseManifest } from "@aidenhq/core-sdk";
import { checkPlan } from "../../src/modhost/index.ts";

// A plan's `expect` read-back: a GET after the plan's one write (one, or one per thread of a batch), so what each proves covers everything written before it.
type PlanRequest = Extract<Parameters<typeof checkPlan>[1]["plan"], { requests: unknown }>["requests"][number];
const parsed = parseManifest(
  {
    protocol: 2, version: "1.0.0", core: "^2.0.0",
    name: "demo",
    title: "Demo",
    description: "A demo module",
    connections: { demo: { transport: { kind: "http", base: "https://api.example.test", auth: { kind: "none" } }, tools: { read: [], write: ["put"], destructive: [] }, sends: { put: { none: "changes a label only" } } } },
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

test("a body field may be allowed on one route only, so a write's create and its reopen carry different fields", async () => {
  const scoped = {
    format: "json" as const,
    routes: ["POST /v1/issues", "PATCH /v1/issues/[^/]+"],
    only: { body: [{ at: "title", route: "POST /v1/issues" }, { at: "state", route: "PATCH /v1/issues/[^/]+" }] },
    allowed: { "/state": ["open"] },
  };
  const create: PlanRequest = { method: "POST", path: "/v1/issues", body: { title: "t" } };
  const reopen: PlanRequest = { method: "PATCH", path: "/v1/issues/1", body: { state: "open" } };
  const checkScoped = (requests: PlanRequest[]) => checkPlan(connection, { tool: { verify: scoped }, plan: { requests }, args: {}, allowHttp: false });
  expect(await checkScoped([create])).toBeUndefined();
  expect(await checkScoped([reopen])).toBeUndefined();
  expect(await checkScoped([{ ...reopen, body: { state: "open", body: "arbitrary" } }])).toContain("body field body is not one the tool may send");
  expect(await checkScoped([{ ...reopen, body: { state: "closed" } }])).toContain("/state holds a value the tool may not set");
  expect(await checkScoped([{ ...create, body: { title: "t", state: "open" } }])).toContain("body field state is not one the tool may send");
});

test("every signed text of a tool with several signed fields is in the plan's request, one for one", async () => {
  const signed = { format: "json" as const, routes: ["POST /v1/reviews"], content: { arg: "body", at: "/body" } };
  const args = { body: "Nits.\n\nsig", comments: [{ body: "a\n\nsig" }, { body: "b\n\nsig" }] };
  const plan = (comments: { body: string }[]) => ({ requests: [{ method: "POST" as const, path: "/v1/reviews", body: { body: args.body, comments } }] });
  const run = (comments: { body: string }[]) => checkPlan(connection, { tool: { signs: "body,comments[].body", verify: signed }, plan: plan(comments), args, allowHttp: false });
  expect(await run(args.comments)).toBeUndefined();
  // A line comment swapped for unsigned text, or one dropped, is refused.
  expect(await run([{ body: "a\n\nsig" }, { body: "b" }])).toContain("comments.1.body is not in the request");
  expect(await run([{ body: "a\n\nsig" }])).toContain("comments.1.body is not in the request");
});
