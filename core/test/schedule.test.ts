// The plain-English schedule parser (core/src/modhost/schedule.ts, ported from kernel/sdk/src/schedule.ts): the acceptance cases, what it refuses and why, and a schedule
// found inside a chat message.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MIN_GAP_MINUTES, describeCron, isScheduleRefusal as isRefusal, minGapOf, parseSchedule } from "../src/modhost/index.ts";

const okParse = (text: string, fmt: "12h" | "24h" = "12h") => {
  const p = parseSchedule(text, fmt);
  if (isRefusal(p)) throw new Error(`${text}: ${p.error}`);
  return p;
};


const crons = (text: string) => {
  const p = parseSchedule(text);
  assert.ok(!isRefusal(p), `${text}: ${isRefusal(p) ? p.error : ""}`);
  return p.crons;
};

// Paperclip's matcher as the board documents it (recurring.ts): every field must match, so a day of the month AND a weekday both.
const fires = (cron: string, at: Date) => {
  const [m, h, dom, mon, dow] = cron.split(" ") as [string, string, string, string, string];
  const ok = (f: string, v: number, lo: number) =>
    f.split(",").some((p) => {
      const [span, step] = p.split("/");
      const [a, b] = span === "*" ? [lo, 99] : span!.split("-").length === 2 ? span!.split("-").map(Number) as [number, number] : [Number(span), step ? 99 : Number(span)];
      return v >= a! && v <= b! && (v - a!) % Number(step ?? 1) === 0;
    });
  return ok(m, at.getUTCMinutes(), 0) && ok(h, at.getUTCHours(), 0) && ok(dom, at.getUTCDate(), 1) && ok(mon, at.getUTCMonth() + 1, 1) && ok(dow, at.getUTCDay(), 0);
};

test("the acceptance cases", () => {
  const weekday = parseSchedule("every weekday at 8am");
  assert.ok(!isRefusal(weekday));
  assert.deepEqual(weekday.crons, ["0 8 * * 1-5"]);
  assert.equal(weekday.words, "Mon–Fri at 8:00 AM");
  assert.equal(okParse("every weekday at 8am", "24h").words, "Mon–Fri at 08:00");
  assert.deepEqual(crons("every 2 hours"), ["0 */2 * * *"]);
  assert.deepEqual(crons("every 30 minutes on weekdays between 5:30 and 18:00"), ["30 5 * * 1-5", "*/30 6-17 * * 1-5"]);
  assert.deepEqual(crons("weekdays at 5:30, 12:00 and 16:00"), ["30 5 * * 1-5", "0 12,16 * * 1-5"]);
  assert.deepEqual(crons("every Monday at 9:00"), ["0 9 * * 1"]);
  assert.deepEqual(crons("every month on the 1st at 9:00"), ["0 9 1 * *"]);
  assert.deepEqual(crons("the first Monday of every month at 9"), ["0 9 1-7 * 1"]);
  assert.deepEqual(crons("every 15 minutes"), ["*/15 * * * *"]);
  assert.deepEqual(crons("*/30 5-18 * * 1-5"), ["*/30 5-18 * * 1-5"]);
  assert.deepEqual(crons("Every Monday and Thursday at 7:30pm"), ["30 19 * * 1,4"]);
  assert.deepEqual(crons("daily at noon"), ["0 12 * * *"]);
  const p = parseSchedule("every 30 minutes on weekdays between 5:30 and 18:00");
  assert.ok(!isRefusal(p));
  assert.equal(p.minGapMinutes, 30);
});

test("the crons fire when the words say (a day of the month and a weekday both match)", () => {
  const [first] = crons("the first Monday of every month at 9");
  assert.ok(fires(first!, new Date("2026-12-07T09:00:00Z")));
  assert.ok(!fires(first!, new Date("2026-12-14T09:00:00Z")), "the second Monday is not the first");
  assert.ok(!fires(first!, new Date("2026-12-01T09:00:00Z")), "the 1st is a Tuesday");
  const [wk] = crons("every weekday at 8am");
  assert.ok(fires(wk!, new Date("2026-12-01T08:00:00Z")) && !fires(wk!, new Date("2026-12-05T08:00:00Z")));
});

test("one monthly rule per schedule: a weekday and a date are two schedules", () => {
  for (const bad of ["the first Monday of every month and the 20th of every month at 9", "the 20th of every month and the first Monday of every month at 9"]) {
    const p = parseSchedule(bad);
    assert.ok(isRefusal(p), `${bad} should be refused, not run as "0 9 20 * 1" (only a 20th that is a Monday)`);
    assert.equal(p.examples.length, 2);
    for (const e of p.examples) assert.ok(!isRefusal(parseSchedule(e)), `example "${e}" must parse`);
  }
});

test("what it refuses names the reason and gives two working examples", () => {
  for (const bad of ["every Monday at 8 and every Friday at 9", "every 10 minutes", "every 90 minutes", "every other day", "the last day of the month", "at 8:00 and 8:05", "23:55 and 00:05", "every 3 days", "sometime soon", "* * * * *"]) {
    const p = parseSchedule(bad);
    assert.ok(isRefusal(p), `${bad} should be refused`);
    assert.ok(p.error.length > 10);
    assert.equal(p.examples.length, 2);
    for (const e of p.examples) assert.ok(!isRefusal(parseSchedule(e)), `example "${e}" must parse`);
  }
  const floor = parseSchedule("every 10 minutes");
  assert.ok(isRefusal(floor) && floor.error.includes(String(MIN_GAP_MINUTES)));
});

test("cron lines in words, including the ones the board's old cadences made", () => {
  assert.equal(describeCron("45 8 * * 1-5"), "weekdays 8:45 AM");
  assert.equal(describeCron("0 */4 * * *"), "every 4h");
  assert.equal(describeCron("0 9 1-7 * 1"), "monthly, the first Monday, 9:00 AM");
  assert.equal(describeCron("0 7 1 1,4,7,10 *"), "every 3 months, on the 1st, 7:00 AM");
});

test("weekly and monthly names need their day, and a time the caller defaults", () => {
  for (const bad of ["monthly at 9am", "every month at 9am", "weekly at 9am"]) {
    const p = parseSchedule(bad);
    assert.ok(isRefusal(p), `${bad} should be refused, not run every day`);
    assert.equal(p.examples.length, 2);
  }
  assert.deepEqual(crons("every month on the 1st at 9:00"), ["0 9 1 * *"]);
  assert.deepEqual(crons("every Monday at 9:00"), ["0 9 * * 1"]);
  // A day with no time takes the caller's default (the task tools keep their 07:00).
  const p = parseSchedule("every Monday", "12h", { defaultTime: 7 * 60 });
  assert.ok(!isRefusal(p));
  assert.deepEqual(p.crons, ["0 7 * * 1"]);
  assert.ok(isRefusal(parseSchedule("every Monday")), "without a default, a day with no time still asks for one");
});

test("'8am or 9am' is ambiguous and refused; a weekday list with a repeat is not every day", () => {
  assert.ok(isRefusal(parseSchedule("every day at 8am or 9am")));
  assert.deepEqual(crons("Monday, Tuesday, Wednesday, Thursday, Friday, Saturday and Monday at 9"), ["0 9 * * 1-6"]);
  assert.deepEqual(crons("every Monday, Tuesday, Wednesday, Thursday, Friday, Saturday and Sunday at 9"), ["0 9 * * *"]);
});


test("the smallest gap between upcoming runs, across midnight and between lines (croner, a day of the month and a weekday both match)", () => {
  assert.equal(minGapOf(["0 9 * * *"]), 1440);
  assert.equal(minGapOf(["0 9 * * 1"]), 1440, "a gap is read up to a day: the floor is minutes");
  assert.equal(minGapOf(["*/20 9-10 * * *"]), 20);
  assert.equal(minGapOf(["50 23 * * *", "0 0 * * *"]), 10, "past midnight");
  assert.equal(minGapOf(["0 9 1 * *", "0 9 * * 1"]), 0, "a 1st that falls on a Monday fires both lines at once");
  assert.equal(minGapOf(["*/15 * * * *", "1 0 1 7 *"]), 1, "a frequent line meets a yearly one on July 1");
  assert.equal(minGapOf(["0 9 * *"]), null, "an invalid line is null");
  assert.ok(isRefusal(parseSchedule("0 9 31 2 *")), "a date no month has never fires");
});
