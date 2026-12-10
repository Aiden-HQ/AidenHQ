import { expect, test } from "bun:test";
import { graceFor } from "../src/deploy.ts";

// A deploy's call has 170 s once its image is built. Its health wait leaves 45 of them for a failed verdict to stop the new generation
// and start the one it replaced again; the page checks run after the route and take no part of the wait.
test("the health wait keeps the app's grace and leaves the restore its time", () => {
  expect(graceFor({ grace: 60, leftS: 168 })).toBe(60);
  // A shorter grace the caller asked for, or the app's own, is kept when it fits.
  expect(graceFor({ grace: 60, shorter: 10, leftS: 168 })).toBe(10);
  expect(graceFor({ grace: 15, leftS: 168 })).toBe(15);
  // A long grace is cut where the restore must start.
  expect(graceFor({ grace: 300, leftS: 168 })).toBe(168 - 45);
  // A call with no time left waits a second, as before.
  expect(graceFor({ grace: 60, leftS: 30 })).toBe(1);
});
