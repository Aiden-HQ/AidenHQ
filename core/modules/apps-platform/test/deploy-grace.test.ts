import { expect, test } from "bun:test";
import { graceFor } from "../src/deploy.ts";

// A deploy's call has 170 s once its image is built, 90 of them reserved for a rollback. An app with no health URL proves itself
// by staying up through its whole grace (60 s by default): its wait must still leave the post-deploy checks their 20 s (and the
// checks' own 5 s margin), or the identity gate would never probe before the generation is routed.
test("a liveness app's wait leaves the post-deploy checks their time; a health-URL app and a restart keep the whole grace", () => {
  const leftS = 168;
  const grace = graceFor({ grace: 60, leftS, reserveS: 90, checks: "full", liveness: true });
  expect(leftS - grace - 90 - 5 - 2).toBeGreaterThanOrEqual(20);
  expect(graceFor({ grace: 60, leftS, reserveS: 90, checks: "identity", liveness: true })).toBe(grace);
  expect(graceFor({ grace: 60, leftS, reserveS: 90, checks: "none", liveness: true })).toBe(60);
  // A health-URL app's wait ends once it answers healthy: it keeps its configured grace.
  expect(graceFor({ grace: 60, leftS, reserveS: 90, checks: "full", liveness: false })).toBe(60);
  // A shorter grace the caller asked for, or the app's own, is kept when it fits.
  expect(graceFor({ grace: 60, shorter: 10, leftS, reserveS: 90, checks: "full", liveness: true })).toBe(10);
  expect(graceFor({ grace: 15, leftS, reserveS: 90, checks: "full", liveness: true })).toBe(15);
  // A call with no time left waits a second, as before.
  expect(graceFor({ grace: 60, leftS: 50, reserveS: 90, checks: "full", liveness: true })).toBe(1);
});
