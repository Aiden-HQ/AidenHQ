// One clock: the install's timezone, not the browser's, is what every time and day word reads in.
import { afterEach, expect, it } from "bun:test";
import { clockTime, dayWords, setDisplayZone, shortDate, stamp } from "../src/util";

afterEach(() => setDisplayZone(undefined));

it("reads a time in the install's zone wherever the browser is", () => {
  setDisplayZone("Asia/Dubai");
  expect(clockTime("2026-12-07T18:56:00Z")).toBe("10:56 PM");
  expect(stamp("2026-12-07T18:56:00Z")).toContain("10:56:00 PM");
  setDisplayZone("America/Los_Angeles");
  expect(clockTime("2026-12-07T18:56:00Z")).toBe("10:56 AM");
  // An explicit zone (Home's own timezone prop) still wins.
  expect(clockTime("2026-12-07T18:56:00Z", "UTC")).toBe("6:56 PM");
});

it("puts a message on the install's calendar day", () => {
  setDisplayZone("Asia/Dubai");
  // Dubai is UTC+4: 22:00 on the 7th there is 18:00 UTC, and the 8th begins at 20:00 UTC.
  const evening = new Date("2026-12-07T18:00:00Z");
  expect(dayWords("2026-12-07T10:00:00Z", evening)).toBe("Today");
  expect(dayWords("2026-12-06T19:00:00Z", evening)).toBe("Yesterday");
  // The same instant, once the Dubai calendar has turned over, is yesterday's.
  expect(dayWords("2026-12-07T19:00:00Z", new Date("2026-12-07T21:00:00Z"))).toBe("Yesterday");
  expect(shortDate("2026-12-07T21:30:00Z")).toBe("Dec 8");
});
