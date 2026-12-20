import { expect, test } from "bun:test";
import { parseManifest } from "@aidenhq/core-sdk";
import { checkPlan, Plan, Rendered } from "../../src/modhost/index.ts";

// A plan's `expect` read-back: a GET after the plan's one write (one, or one per thread of a batch), so what each proves covers everything written before it.
type PlanRequest = Extract<Parameters<typeof checkPlan>[1]["plan"], { requests: unknown }>["requests"][number];
const parsed = parseManifest(
  {
    protocol: 2, version: "1.0.0", core: "^3.0.0",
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

test("empty plans parse for both the plan and its stored form, while malformed plans remain invalid", () => {
  expect(Plan.parse({ requests: [] })).toEqual({ requests: [] });
  expect(Rendered.parse({ requests: [] })).toEqual({ requests: [] });
  expect(Plan.parse({ requests: [], report: { note: "nothing to do" } })).toEqual({ requests: [], report: { note: "nothing to do" } });
  expect(Rendered.parse({ requests: [], report: { note: "nothing to do" } })).toEqual({ requests: [], report: { note: "nothing to do" } });
  expect(() => Plan.parse({ requests: [{ method: "POST" }] })).toThrow();
  expect(() => Rendered.parse({ requests: [{ method: "POST" }] })).toThrow();
  expect(() => Plan.parse({ requests: [], unexpected: true })).toThrow();
  expect(() => Rendered.parse({})).toThrow();
});

test("an empty plan still fails when the tool requires a request count or a route-scoped pointer", async () => {
  const counted = { format: "json" as const, requests: 1 };
  expect(await checkPlan(connection, { tool: { verify: counted }, plan: { requests: [] }, args: {}, allowHttp: false })).toContain("sends exactly 1");
  const routed = { format: "json" as const, routes: ["POST /v1/labels"], content: { arg: "text", at: "/text", route: "POST /v1/labels" } };
  expect(await checkPlan(connection, { tool: { verify: routed }, plan: { requests: [] }, args: { text: "hello" }, allowHttp: false })).toContain("text is given, and no request is on POST /v1/labels");
  expect(await checkPlan(connection, { tool: { verify: routed }, plan: { requests: [] }, args: {}, allowHttp: false })).toBeUndefined();
});

test("an empty plan is refused for a signing tool, which must send its signed text", async () => {
  const signed = { format: "json" as const, routes: ["POST /v1/messages"], content: { arg: "body", at: "/body" } };
  expect(await checkPlan(connection, { tool: { signs: "body", verify: signed }, plan: { requests: [] }, args: { body: "hello" }, allowHttp: false })).toContain("signed text");
});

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

test("a read-back may require a label to be absent with excludes, and stays strict about it", async () => {
  const readExpect = { at: "/labels", includes: "TRASH", excludes: "INBOX", why: "Gmail did not move the thread to Trash" };
  const back: PlanRequest = { method: "GET", path: "/v1/labels/x", expect: readExpect };
  expect(Plan.parse({ requests: [write, back] })).toEqual({ requests: [write, back] });
  expect(Rendered.parse({ requests: [write, back] })).toEqual({ requests: [write, back] });
  expect(await check([write, back])).toBeUndefined();
  expect(() => Plan.parse({ requests: [write, { ...back, expect: { ...readExpect, excludes: "" } }] })).toThrow();
  expect(() => Rendered.parse({ requests: [write, { ...back, expect: { ...readExpect, extra: "x" } }] })).toThrow();
});

test("a plan holds one write and up to 200 read-backs", () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ ...readBack, path: `/v1/labels/x${i}` }));
  const parsed = Plan.parse({ requests: [write, ...many] });
  expect("requests" in parsed ? parsed.requests.length : 0).toBe(201);
  expect(() => Plan.parse({ requests: [write, ...many, { ...readBack, path: "/v1/labels/over" }] })).toThrow();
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
