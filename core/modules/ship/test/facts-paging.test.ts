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
