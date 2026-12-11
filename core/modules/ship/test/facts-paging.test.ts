import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { readFacts } from "../src/codehost.ts";

// A PR whose check list pages many times is read within the call's deadline: once the reserve is reached the walk stops and
// reports the list cut, so a single PR's pagination can never run a work pass over its deadline.
test("a facts walk stops paging before the call's deadline and reports the list cut", async () => {
  let reads = 0;
  const state = { state: "OPEN", head: "h1", checks: [{ name: "ci", status: "success" }], next_checks_from: "run:ci", merge: { do: "wait" } };
  const ctx = {
    call: { deadline: () => Date.now() + 1 },
    tools: {
      call: async () => {
        reads += 1;
        return { kind: "ok", result: state };
      },
    },
  } as unknown as HostApi;
  const facts = await readFacts(ctx, "acme/api", 1);
  expect(reads).toBe(1);
  expect(facts.checks.complete).toBe(false);
});

test("a check page the pass cannot finish is reported cut, not deferred and not failed", async () => {
  let reads = 0;
  const page = { state: "OPEN", head: "h1", checks: [], merge: { do: "wait" } };
  const from = (a: unknown) => (typeof a === "object" && a !== null && "checks_from" in a ? String(a.checks_from) : undefined);
  const ctx = {
    call: { deadline: () => Date.now() + 60_000 },
    tools: {
      call: async (_connection: string, _tool: string, args: unknown) => {
        reads += 1;
        // as: the test's stand-in for the code host's tools answers the read envelope the SDK parses.
        if (from(args) !== undefined) await new Promise((resolve) => setTimeout(resolve, 500));
        return { kind: "ok", result: from(args) === undefined ? { ...page, checks: [{ name: "ci", status: "success" }], next_checks_from: "run:ci" } : page };
      },
    },
  } as unknown as HostApi;
  // as: readFacts reads only the tools and the call it is given, which this stand-in provides.
  const facts = await readFacts(ctx, "acme/api", 1, undefined, performance.now() + 100);
  expect(reads).toBe(2);
  expect(facts.checks.complete).toBe(false);
});
