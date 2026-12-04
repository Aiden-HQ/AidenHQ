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

test("a repo code review confirms it doesn't watch is not gated: no status is coming, so the merge must not wait on one", async () => {
  const repoOf = (u: string) => new URL(u).searchParams.get("repo");
  const fetchFn = (async (url: string) => new Response(JSON.stringify(repoOf(url) === "fleet/unlisted-fork" ? { verdict: "wait", unwatched: true, reasons: [{ code: "config" }] } : { verdict: "pass" }))) as unknown as typeof fetch;
  const gate = createReviewGate({ gated: ["fleet/*"], url: "http://code-review:8098", key: () => "k", fetchFn });
  assert.equal(await gate("fleet/unlisted-fork", 1, "h"), undefined, "unwatched: the gate doesn't require its status");
  assert.deepEqual(await gate("fleet/velocity", 1, "h"), { pass: true }, "a watched repo still passes on its verdict");
  // A failed read (5xx) is never "unwatched": the merge waits rather than skipping the review.
  const down = (async () => new Response("{}", { status: 502 })) as unknown as typeof fetch;
  const waits = createReviewGate({ gated: ["fleet/*"], url: "http://code-review:8098", key: () => "k", fetchFn: down });
  assert.deepEqual(await waits("fleet/unlisted-fork", 1, "h"), { wait: "code review can't be reached: the merge waits until it answers" });
});
