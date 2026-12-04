// The reviewer's code list (service/src/evalgate.ts REVIEWER_CODE), which decides when CI runs the reviewer eval.
import assert from "node:assert/strict";
import { it } from "node:test";
import { touchesReviewer } from "../service/src/evalgate.ts";


// Only the reviewer's own code runs the eval.
it("the reviewer's own code is reviewer code; the gates around it are not", () => {
  assert.deepEqual(["modules/ai-reviewer/policy.md", "kernel/sdk/src/reviewer.ts", "kernel/sdk/src/instance-details.ts", "kernel/src/review-loop.ts", "kernel/src/reviews.ts"].filter((p) => !touchesReviewer([p])), []);
  assert.deepEqual(["kernel/src/tier.ts", "kernel/src/writes.ts", "modules/github/service/src/plan.ts", "scripts/modules.ts", "modules/code-review/service/src/main.ts"].filter((p) => touchesReviewer([p])), []);
});
