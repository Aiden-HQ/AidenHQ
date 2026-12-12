import { expect, test } from "bun:test";
import { PASS_RESERVE_MS, type HostApi } from "@aidenhq/core-sdk";
import { readFacts } from "../src/codehost.ts";

// A PR whose check list pages many times is read within the pass's room: a page the pass cannot finish leaves the list reported
// cut, so a single PR's pagination can never run a work pass over its deadline.
test("a check page the pass cannot finish is reported cut, not deferred and not failed", async () => {
  let reads = 0;
  const page = { state: "OPEN", head: "h1", checks: [], merge: { do: "wait" } };
  const from = (a: unknown) => (typeof a === "object" && a !== null && "checks_from" in a ? String(a.checks_from) : undefined);
  const ctx = {
    call: { deadline: () => Date.now() + PASS_RESERVE_MS + 100 },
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
  const facts = await readFacts(ctx, "acme/api", 1);
  expect(reads).toBe(2);
  expect(facts.checks.complete).toBe(false);
});

test("code review's expected mirror is judged apart, never as a CI check that cannot run", async () => {
  const ctx = {
    call: { deadline: () => Date.now() + PASS_RESERVE_MS + 1_000 },
    tools: {
      call: async () => ({ kind: "ok", result: { state: "OPEN", head: "h1", checks: [{ name: "ci-required", status: "success" }, { name: "aidenhq/review", status: "EXPECTED" }], merge: { do: "wait" } } }),
    },
  } as unknown as HostApi;
  // as: readFacts reads only the tools and the call it is given, which this stand-in provides.
  const facts = await readFacts(ctx, "acme/api", 1);
  expect(facts.checks).toMatchObject({ state: "green", missing: [], running: false });
});

test("a non-gating job still running is workflow activity, not proof that a required aggregate cannot come", async () => {
  const ctx = {
    call: { deadline: () => Date.now() + PASS_RESERVE_MS + 1_000 },
    tools: {
      call: async () => ({ kind: "ok", result: { state: "OPEN", head: "h1", checks: [{ name: "ci-required", status: "EXPECTED" }, { name: "lint", status: "IN_PROGRESS", required: false }], merge: { do: "wait" } } }),
    },
  } as unknown as HostApi;
  // as: readFacts reads only the tools and the call it is given, which this stand-in provides.
  const facts = await readFacts(ctx, "acme/api", 1);
  expect(facts.checks).toMatchObject({ missing: ["ci-required"], running: true });
});
