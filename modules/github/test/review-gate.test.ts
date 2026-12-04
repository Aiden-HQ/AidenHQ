import { test } from "node:test";
import assert from "node:assert/strict";
import { createReviewGate } from "../service/src/review-gate.ts";

test("the gate asks code review for a listed repo and for every repo of a listed org, except one marked out", async () => {
  const asked: string[] = [];
  const fetchFn = (async (url: string) => { asked.push(new URL(url).searchParams.get("repo")!); return new Response(JSON.stringify({ verdict: "pass" })); }) as unknown as typeof fetch;
  const gate = createReviewGate({ gated: ["acme/app", "fleet/*", "!fleet/quiet"], url: "http://code-review:8098", key: () => "k", fetchFn });
  for (const r of ["Acme/App", "fleet/velocity", "fleet/quiet", "other/lib"]) await gate(r, 1, "h");
  assert.deepEqual(asked, ["acme/app", "fleet/velocity"]);
});
