// Schedules are cron lines (core/src/schedule): a line that can't run is refused with its reason, and two lines of one
// routine that fire at the same moment are found.
import assert from "node:assert/strict";
import { test } from "node:test";
import { coincide, cronProblem, dayIn, ownerClock, startOfDay, validZone, zoneOr } from "../src/schedule/index.ts";

test("a five-field cron line or an alias runs; words, seconds and a date no month has are refused", () => {
  for (const ok of ["0 9 * * 1-5", "*/30 8-20 * * *", "0 9 1-7 * 1", "0 9 * JAN-MAR MON", "@daily"]) assert.equal(cronProblem(ok), undefined, ok);
  assert.match(cronProblem("every weekday at 9:00") ?? "", /isn't a cron line/);
  assert.match(cronProblem("*/5 * * * * *") ?? "", /isn't a cron line/);
  assert.match(cronProblem("0 9 L * *") ?? "", /isn't a cron line/);
  assert.match(cronProblem("0 9 31 2 *") ?? "", /never fires/);
});

test("lines that fire at the same moment are found, lines that only come close are not", () => {
  assert.equal(coincide(["0 9 1 * *", "0 9 * * 1"]), true, "a 1st that falls on a Monday fires both lines at once");
  assert.equal(coincide(["0 9 * * *", "0 9 * * 1"]), true);
  assert.equal(coincide(["50 23 * * *", "0 0 * * *"]), false);
  assert.equal(coincide(["*/15 * * * *", "1 0 1 7 *"]), false);
  assert.equal(coincide(["0 9 * * 1"]), false);
});

test("the owner's day begins at the zone's own midnight and its clock reads the same date and hour, across both DST changes", () => {
  const iso = (d: Date) => d.toISOString();
  // [zone, instant, the day's start, the local date, the local hour]
  const table: [string, string, string, string, number][] = [
    ["America/New_York", "2026-03-07T12:00:00Z", "2026-03-07T05:00:00.000Z", "2026-03-07", 7],
    ["America/New_York", "2026-03-08T06:59:00Z", "2026-03-08T05:00:00.000Z", "2026-03-08", 1],
    ["America/New_York", "2026-03-08T07:00:00Z", "2026-03-08T05:00:00.000Z", "2026-03-08", 3],
    ["America/New_York", "2026-03-08T12:00:00Z", "2026-03-08T05:00:00.000Z", "2026-03-08", 8],
    ["America/New_York", "2026-11-01T05:30:00Z", "2026-11-01T04:00:00.000Z", "2026-11-01", 1],
    ["America/New_York", "2026-11-01T12:00:00Z", "2026-11-01T04:00:00.000Z", "2026-11-01", 7],
    ["Europe/London", "2026-03-29T00:30:00Z", "2026-03-29T00:00:00.000Z", "2026-03-29", 0],
    ["Europe/London", "2026-03-29T12:00:00Z", "2026-03-29T00:00:00.000Z", "2026-03-29", 13],
    ["Asia/Dubai", "2026-12-12T21:00:00Z", "2026-12-12T20:00:00.000Z", "2026-12-13", 1],
    ["UTC", "2026-12-12T23:59:59Z", "2026-12-12T00:00:00.000Z", "2026-12-12", 23],
  ];
  for (const [zone, at, start, date, hour] of table) {
    assert.equal(iso(startOfDay(new Date(at), zone)), start, `${zone} ${at}: start of day`);
    assert.deepEqual(ownerClock(zone, new Date(at)), { date, hour }, `${zone} ${at}: clock`);
    assert.equal(dayIn(zone, new Date(at)), date, `${zone} ${at}: day`);
  }
  assert.equal(zoneOr("Asia/Dubai"), "Asia/Dubai");
  for (const bad of ["Mars/Base", "", undefined, 5]) assert.equal(zoneOr(bad), "UTC");
  assert.equal(validZone("Mars/Base"), false);
});
