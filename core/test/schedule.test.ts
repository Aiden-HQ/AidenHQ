// Schedules are cron lines (core/src/schedule): a line that can't run is refused with its reason, and two lines of one
// routine that fire at the same moment are found.
import assert from "node:assert/strict";
import { test } from "node:test";
import { coincide, cronProblem } from "../src/schedule/index.ts";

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
