import { expect, test } from "bun:test";
import { dateIn, dayBounds, instantIn, nextDate, offsetMs, renderInZone, validZone, wallInstant, wallOn, zoneOrUtc } from "../src/index.ts";

const H = 3_600_000;
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

test("offsets and renders: whole, half and no-DST zones, across a DST change, fractions kept", () => {
  expect(offsetMs(Date.parse("2026-12-01T00:00:00Z"), "Asia/Dubai")).toBe(4 * H);
  expect(offsetMs(Date.parse("2026-12-01T00:00:00Z"), "Asia/Kolkata")).toBe(5.5 * H);
  expect(offsetMs(Date.parse("2026-12-01T00:00:00Z"), "America/New_York")).toBe(-5 * H);
  expect(offsetMs(Date.parse("2026-07-01T00:00:00Z"), "America/New_York")).toBe(-4 * H);
  expect(renderInZone("2026-11-16T14:30:00Z", "Asia/Dubai")).toBe("2026-11-16T18:30:00+04:00");
  expect(renderInZone("2026-11-16T14:30:00.250Z", "Asia/Kolkata")).toBe("2026-11-16T20:00:00.250+05:30");
  expect(renderInZone("2026-11-16T14:30:00+02:00", "UTC")).toBe("2026-11-16T12:30:00+00:00");
  expect(renderInZone("2026-11-16T14:30:00Z", undefined)).toBe("2026-11-16T14:30:00+00:00");
  expect(renderInZone("2026-11-16T14:30:00Z", "Not/AZone")).toBe("2026-11-16T14:30:00+00:00");
  expect(renderInZone("not a time", "UTC")).toBe("not a time");
  // The instant before and after New York's spring-forward (2026-03-08 07:00Z).
  expect(renderInZone("2026-03-08T06:59:59Z", "America/New_York")).toBe("2026-03-08T01:59:59-05:00");
  expect(renderInZone("2026-03-08T07:00:00Z", "America/New_York")).toBe("2026-03-08T03:00:00-04:00");
});

test("edges: an unknown zone reads as UTC everywhere, a year before 1000 and a historical offset with seconds still work", () => {
  expect(dateIn(Date.parse("2026-11-16T21:00:00Z"), "Mars/Base")).toBe("2026-11-16");
  expect(offsetMs(Date.parse("2026-11-16T21:00:00Z"), "Mars/Base")).toBe(0);
  expect(dayBounds("0999-01-02", "UTC")).toEqual(["0999-01-02T00:00:00.000Z", "0999-01-03T00:00:00.000Z"]);
  expect(renderInZone("1900-01-01T00:00:00Z", "Europe/Paris")).toBe("1900-01-01T00:09:21+00:09:21");
});

test("the zone names: valid, or UTC", () => {
  expect(validZone("Europe/London")).toBe(true);
  expect(validZone("Mars/Base")).toBe(false);
  expect(validZone(undefined)).toBe(false);
  expect(zoneOrUtc("Mars/Base")).toBe("UTC");
  expect(zoneOrUtc("Asia/Dubai")).toBe("Asia/Dubai");
  expect(zoneOrUtc(undefined)).toBe("UTC");
});

test("a wall clock to an instant across DST: a skipped hour has none, a repeated hour takes its first", () => {
  expect(iso(wallOn("2026-03-08", 2 * 60 + 30, "America/New_York"))).toBeUndefined();
  expect(iso(wallOn("2026-03-08", 3 * 60, "America/New_York"))).toBe("2026-03-08T07:00:00.000Z");
  expect(iso(wallOn("2026-11-01", 60 + 30, "America/New_York"))).toBe("2026-11-01T05:30:00.000Z");
  expect(iso(wallOn("2026-11-01", 2 * 60, "America/New_York"))).toBe("2026-11-01T07:00:00.000Z");
  expect(iso(wallOn("2026-10-04", 2 * 60 + 30, "Australia/Sydney"))).toBeUndefined();
  expect(iso(wallOn("2026-04-05", 2 * 60 + 30, "Australia/Sydney"))).toBe("2026-04-04T15:30:00.000Z");
  expect(iso(wallInstant("2026-11-16T09:15:30.5", "Asia/Kolkata"))).toBe("2026-11-16T03:45:30.500Z");
  expect(() => wallInstant("2026-03-08T02:30", "America/New_York")).toThrow("not a time that exists");
  expect(() => wallInstant("tomorrow", "UTC")).toThrow("not a time that exists");
});

test("an ISO string without an offset is read on the zone's clock, and one with an offset is left alone", () => {
  expect(instantIn("2026-11-16T09:00:00", "Asia/Dubai")).toBe("2026-11-16T05:00:00.000Z");
  expect(instantIn("2026-11-16T09:00:00", undefined)).toBe("2026-11-16T09:00:00.000Z");
  expect(instantIn("2026-11-16T09:00:00+01:00", "Asia/Dubai")).toBe("2026-11-16T09:00:00+01:00");
  expect(instantIn("2026-11-16T09:00:00Z", "Asia/Dubai")).toBe("2026-11-16T09:00:00Z");
  expect(instantIn("2026-03-08T02:30:00", "America/New_York")).toBe("2026-03-08T02:30:00");
});

test("days: a date in a zone, the next date, and the owner's own day across DST and a skipped midnight", () => {
  expect(dateIn(Date.parse("2026-11-16T21:00:00Z"), "Asia/Dubai")).toBe("2026-11-17");
  expect(dateIn(Date.parse("2026-11-16T21:00:00Z"), "America/New_York")).toBe("2026-11-16");
  expect(nextDate("2026-12-31")).toBe("2027-01-01");
  expect(dayBounds("2026-11-16", "Asia/Dubai")).toEqual(["2026-11-15T20:00:00.000Z", "2026-11-16T20:00:00.000Z"]);
  // A 23-hour and a 25-hour day.
  expect(dayBounds("2026-03-08", "America/New_York")).toEqual(["2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"]);
  expect(dayBounds("2026-11-01", "America/New_York")).toEqual(["2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"]);
  // Santiago's clocks go forward at 00:00: the day starts at 01:00.
  expect(dayBounds("2026-09-06", "America/Santiago")[0]).toBe("2026-09-06T04:00:00.000Z");
  expect(() => dayBounds("2026-02-30", "UTC")).toThrow("not a calendar date");
});
