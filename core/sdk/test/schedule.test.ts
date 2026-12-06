// The plain-English schedule parser (core/sdk/src/schedule.ts, copied from kernel/sdk/src/schedule.ts): the acceptance cases, what it refuses and why, and a schedule
// found inside a chat message.
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { MIN_GAP_MINUTES, describeCron, isRefusal, maxGapMinutes, minGapOf, nextRuns, parseSchedule, scheduleSpec, type ScheduleSpec } from "../src/schedule.ts";

// The structured spec as a caller hands it over, unchecked (some cases are deliberately malformed).
const specOf = (raw: unknown) => scheduleSpec(z.custom<ScheduleSpec>().parse(raw));
const okSpec = (raw: unknown) => {
  const p = specOf(raw);
  if (isRefusal(p)) throw new Error(`${JSON.stringify(raw)}: ${p.error}`);
  return p;
};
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
  assert.equal(p.perDay, 25);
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

test("the next runs in a time zone", () => {
  const from = new Date("2026-11-27T20:00:00Z"); // a Friday, 00:00 Saturday in Dubai
  assert.deepEqual(nextRuns(["0 8 * * 1-5"], "Asia/Dubai", from, 2).map((d) => d.toISOString()), ["2026-11-30T04:00:00.000Z", "2026-12-01T04:00:00.000Z"]);
  assert.deepEqual(nextRuns(["0 9 1-7 * 1"], "UTC", from, 1).map((d) => d.toISOString()), ["2026-12-07T09:00:00.000Z"], "the first Monday");
  assert.deepEqual(nextRuns(["30 5 * * 1-5", "*/30 6-17 * * 1-5"], "UTC", new Date("2026-11-30T05:00:00Z"), 3).map((d) => d.toISOString().slice(11, 16)), ["05:30", "06:00", "06:30"]);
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

test("the longest gap: real elapsed instants in the routine's zone", () => {
  // The reported bug: Fri 8am EDT -> Mon 8am EST is 73 elapsed hours, though the wall clock reads 72.
  assert.equal(maxGapMinutes(["0 8 * * 1,3,5"], "America/New_York"), 4380, "Fri 2026-10-30T12:00Z -> Mon 2026-11-02T13:00Z");
  // UTC has no change, so the clock gap is the elapsed gap (no regression).
  assert.equal(maxGapMinutes(["0 8 * * 1,3,5"], "UTC"), 4320);
  assert.equal(maxGapMinutes(["0 9 * * *"], "UTC"), 1440);
  assert.equal(maxGapMinutes(["0 9 1 * *"], "UTC"), 44640);
  assert.equal(maxGapMinutes(["0 9 * * 0"], "Etc/UTC"), 10080);
  // A spring-forward time is skipped, not stretched: 2am doesn't exist on 2026-03-08 in New York, so the gap is 47h, no rejection.
  assert.equal(maxGapMinutes(["0 2 * * *"], "America/New_York"), 2820);
  // A monthly line's gap is unchanged by the zone (no fire crosses a change by less than the month).
  assert.equal(maxGapMinutes(["0 9 1 * *"], "America/New_York"), 44640);
  // Only the zone's changes ahead count: Kazakhstan's one-time 2024 UTC+6 to UTC+5 is behind us, so Sun/Tue/Thu 8am stays 72h.
  assert.equal(maxGapMinutes(["0 8 * * 0,2,4"], "Asia/Almaty"), 4320, "a past offset change isn't a future gap");
  assert.equal(maxGapMinutes(["0 8 * * 1,3,5"], "Asia/Almaty"), 4320, "no daylight-saving change ahead: the clock gap");
  assert.equal(maxGapMinutes(["0 9 * *", "0 8 * * 1"], "UTC"), null, "an invalid line is null");
});

test("a structured schedule: the reported every-2-hours weekday window", () => {
  const p = scheduleSpec({ every: "2 hours", between: ["09:00", "17:00"], days: ["weekdays"], timezone: "Asia/Dubai" });
  assert.ok(!isRefusal(p), isRefusal(p) ? p.error : "");
  assert.deepEqual(p.crons, ["0 9-15/2 * * 1-5"]);
  assert.equal(p.words, "Every 2 hours, Mon–Fri, 9:00 AM to 5:00 PM");
  assert.equal(p.timezone, "Asia/Dubai");
  assert.equal(p.perDay, 4);
  // 09, 11, 13 and 15 local (the end, 17:00, is excluded), Mon–Fri.
  const fires = nextRuns(p.crons, "Asia/Dubai", new Date("2026-11-30T00:00:00Z"), 8).map((d) => d.toISOString().slice(0, 16));
  assert.deepEqual(fires, ["2026-11-30T05:00", "2026-11-30T07:00", "2026-11-30T09:00", "2026-11-30T11:00", "2026-12-01T05:00", "2026-12-01T07:00", "2026-12-01T09:00", "2026-12-01T11:00"]);
});

test("a structured schedule: daily forms, day lists and zones", () => {
  assert.deepEqual(okSpec({ every: "30 minutes", between: ["09:00", "10:00"], days: ["weekdays"], timezone: "Asia/Dubai" }).crons, ["*/30 9 * * 1-5"]);
  assert.deepEqual(okSpec({ at: "08:00", days: ["weekdays"], timezone: "Asia/Dubai" }).crons, ["0 8 * * 1-5"]);
  assert.deepEqual(okSpec({ every: "1 hour", between: ["08:00", "12:00"], days: ["mon", "wed", "fri"] }).crons, ["0 8-11 * * 1,3,5"]);
  assert.deepEqual(okSpec({ every: "2 hours", between: ["09:00", "17:00"] }).crons, ["0 9-15/2 * * *"], "no days means every day");
  assert.deepEqual(okSpec({ at: "7am" }).crons, ["0 7 * * *"]);
});

/** A schedule by the moments it fires, not its lines' spelling: the next runs in UTC from a fixed date ("01-07" is "1-7"). */
const triggers = (crons: string[]) => nextRuns(crons, "UTC", new Date("2026-01-01T00:00:00Z"), 200).map((d) => d.toISOString());
test("a structured schedule's english reads back to the same cron lines, so a stored row can be edited again", () => {
  const specs = [
    { every: "2 hours", between: ["09:00", "17:00"], days: ["weekdays"], timezone: "Asia/Dubai" },
    { every: "30 minutes", between: ["09:00", "17:00"], days: ["weekdays"] },
    { every: "1 hour", between: ["08:00", "12:00"], days: ["mon", "wed", "fri"] },
    { every: "2 hours", between: ["09:00", "17:00"] },
    { at: "08:00", days: ["weekdays"] },
    { at: "08:00" },
    { at: "08:00", days: ["weekends"] },
    { at: "08:00", days: ["sun"] },
    { crons: ["0 9 * * MON-FRI"] },
    { crons: ["30 5 * * 1-5", "0 12,16 * * 1-5"] },
    { crons: ["0 9 * * MON-FRI", "30 15 * * 1-5"] },
    { crons: ["0 9 * * 1/2"] },
    { crons: ["0 9 1 * *", "30 16 1 * *"] },
    // The first Monday at two times: its day range (1-7) on a Monday is a weekday rule, not "the 1st", and it reads back.
    { crons: ["0 9 1-7 * 1", "30 16 1-7 * 1"] },
    // A leading zero is the same first week: "01-07" reads back to the same cron lines.
    { crons: ["0 09 01-07 * 1", "30 16 01-07 * 1"] },
    // The same week spelled as a list: the phrase reads the dates, not the field's text, so this is one schedule too.
    { crons: ["0 9 1,2,3,4,5,6,7 * 1", "30 16 1-7 * 1"] },
    // The second Friday: a week of dates on one weekday, read back from the dates it expands to.
    { crons: ["0 9 8-14 * 5", "30 16 8-14 * 5"] },
  ];
  for (const spec of specs) {
    const p = specOf(spec);
    assert.ok(!isRefusal(p), isRefusal(p) ? p.error : "");
    const back = parseSchedule(p.english);
    assert.ok(!isRefusal(back), `${p.english} does not read back: ${isRefusal(back) ? back.error : ""}`);
    // Read back and re-validated, it is the same triggers: the stored phrase the board keeps stays the owner's schedule.
    const again = scheduleSpec({ crons: back.crons });
    assert.ok(!isRefusal(again), isRefusal(again) ? again.error : "");
    // The same moments and days, whichever equivalent spelling the caller used ("01-07" is "1-7"): compare against the
    // schedule the owner gave, not the phrase again, so a phrase that changes the schedule fails here.
    assert.deepEqual(triggers(again.crons), triggers(p.crons), p.english);
  }
});

test("a structured schedule it can't use is refused with the accepted shape and two examples", () => {
  for (const bad of [
    { every: "2 hours" },
    { every: "2 hours", between: ["17:00", "09:00"] },
    { every: "2 hours", between: ["09:00", "17:00"], days: ["funday"] },
    { every: "2 hours", between: ["09:00", "17:00"], timezone: "Mars/Base" },
    { every: "10 minutes", between: ["09:00", "17:00"] },
    { every: "5 hours", between: ["09:00", "17:00"] },
    { every: "2 hours", between: ["09:00", "17:00"], at: "08:00" },
    { every: "2 hours", between: ["09:00", "24:00"] },
    { between: ["09:00", "17:00"] },
    {},
    { every: "2 hours", between: ["09:00", "17:00"], schedule: "every day" },
    { crons: ["0 9 * * 1-5", "0 9 * * 1"] },
    { crons: ["0 9 * * *"], days: ["weekdays"] },
    { crons: ["0 8 * * 1-5", "0 9 * * 6"] },
    { every: "2 hours", between: ["09:00", "17:00"], days: ["Mon-Fri"] },
    { at: "08:00", days: ["mondayish"] },
    { at: "08:00", timezone: "+04:00" },
  ]) {
    const p = specOf(bad);
    assert.ok(isRefusal(p), `${JSON.stringify(bad)} should be refused`);
    assert.match(p.error, /every|between|day|time zone|offset|schedule field|say when|cron lines/, p.error);
    assert.equal(p.examples.length, 2);
    for (const e of p.examples) assert.ok(p.examples[0]!.includes("every:"), "an example shows the shape");
  }
});
