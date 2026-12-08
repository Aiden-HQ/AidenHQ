import { expect, test } from "bun:test";
import { graceFor } from "../src/deploy.ts";

// A deploy's call has 170 s once its image is built, 90 of them reserved for a rollback. An app with no health URL proves itself
// by staying up through its whole grace (60 s by default): the wait must still leave the post-deploy checks their 20 s (and the
// checks' own 5 s margin), or the identity gate would never probe before the generation is routed.
test("the health wait leaves the post-deploy checks their time; a restart, which runs none, keeps the whole grace", () => {
  const leftS = 168;
  const grace = graceFor({ grace: 60, leftS, reserveS: 90, checks: "full" });
  expect(leftS - grace - 90 - 5 - 2).toBeGreaterThanOrEqual(20);
  expect(graceFor({ grace: 60, leftS, reserveS: 90, checks: "identity" })).toBe(grace);
  expect(graceFor({ grace: 60, leftS, reserveS: 90, checks: "none" })).toBe(60);
  // A shorter grace the caller asked for, or the app's own, is kept when it fits.
  expect(graceFor({ grace: 60, shorter: 10, leftS, reserveS: 90, checks: "full" })).toBe(10);
  expect(graceFor({ grace: 15, leftS, reserveS: 90, checks: "full" })).toBe(15);
  // A call with no time left waits a second, as before.
  expect(graceFor({ grace: 60, leftS: 50, reserveS: 90, checks: "full" })).toBe(1);
});
