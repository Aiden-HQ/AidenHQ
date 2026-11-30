// The plain-English schedule parser (kernel/sdk/src/schedule.ts): the acceptance cases of #1613, what it refuses and why, and a schedule
// found inside a chat message.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MIN_GAP_MINUTES, describeCron, findSchedule, isRefusal, maxGapMinutes, minGapOf, nextRuns, parseSchedule } from "../../kernel/sdk/src/schedule.ts";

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
  assert.equal(parseSchedule("every weekday at 8am", "24h").words, "Mon–Fri at 08:00");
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

test("a schedule inside a chat message", () => {
  assert.equal(findSchedule("please summarise my GitHub every weekday at 8")?.text, "every weekday at 8");
  assert.deepEqual(findSchedule("every weekday at 8, summarise my GitHub PRs")?.parsed.crons, ["0 8 * * 1-5"]);
  assert.equal(findSchedule("don't do this every day at 8 anymore"), null);
  assert.equal(findSchedule("stop the 8am digest every weekday at 8"), null);
  assert.equal(findSchedule('Aiden said "every day at 8" earlier'), null);
  assert.equal(findSchedule("> every day at 8\nthanks"), null);
  assert.equal(findSchedule("summarise every PR"), null);
  assert.equal(findSchedule("Every weekday at 8. On each run, summarise my PRs.")?.text, "Every weekday at 8");
  assert.equal(findSchedule("every weekday at 8\non Fridays too")?.text, "every weekday at 8");
  assert.equal(findSchedule("every weekday at 8am\nand 8:05am"), null);
  assert.equal(findSchedule("every other Monday at 9"), null, "never the shorter weekly schedule");
  assert.equal(findSchedule("every weekday at 8am and 8:05am"), null, "never the first time alone");
  assert.equal(findSchedule("every weekday at 8 and summarise my PRs")?.text, "every weekday at 8");
  // "each" in a counted noun phrase is a count, not a cadence: no schedule from "each of the 3 open PRs".
  assert.equal(findSchedule("Review each of the 3 open PRs."), null);
  assert.equal(findSchedule("summarise each of the 2 reports"), null);
  assert.equal(findSchedule("Review the PRs each day at 9am")?.text, "each day at 9am");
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

test("a quote, a typographic apostrophe and a dotted meridiem in a chat message", () => {
  assert.equal(findSchedule("Please send a summary every weekday at 5 p.m.")?.parsed.crons[0], "0 17 * * 1-5", "p.m. is 5 PM, not 5 AM");
  assert.equal(findSchedule("I don’t want a summary every weekday at 8"), null, "a curly apostrophe's negation counts");
  assert.equal(findSchedule("The vendor suggested 'a digest every weekday at 8' as an example."), null, "a quoted example is not a request");
  assert.equal(findSchedule("He wrote ‘every weekday at 8’ in the doc"), null, "curly quotes too");
  assert.equal(findSchedule("Every 2 hours starting at 9am, summarise my PRs"), null, "a truncated repeat plus a start time is refused, not read as midnight-aligned");
  // A start date doesn't cut the cadence short: "starting Monday" is where the complete schedule begins, not a missing part of it.
  assert.equal(findSchedule("Every weekday at 8 starting Monday, summarise my PRs")?.text, "Every weekday at 8");
  // A word-initial apostrophe is an elision, not a quote: the schedule is still the owner's own request.
  assert.equal(findSchedule("summarise 'em every weekday at 8")?.text, "every weekday at 8");
  assert.equal(findSchedule("every weekday at 8 'til Friday")?.text, "every weekday at 8");
  assert.equal(findSchedule("I'll send 'em a digest every weekday at 8")?.text, "every weekday at 8");
});

test("a qualifier the grammar can't say refuses the whole match, never a broader schedule", () => {
  for (const m of ["every weekday at 8am Pacific time, summarise my PRs", "summarise my PRs every Monday at 9, only in December", "every day at 8 unless it's a holiday", "every day at 9 in the evening"]) assert.equal(findSchedule(m), null, m);
  assert.equal(findSchedule("summarise my PRs every weekday at 8am and send me the list")?.text, "every weekday at 8am");
  // An instruction for the run is not a qualifier, even one opening with a conditional word: only a narrowed time scope refuses.
  for (const m of [
    "every weekday at 8am, while keeping the report brief",
    "every weekday at 8am, while I'm at work",
    "summarise my PRs every weekday at 8am, if anything changed",
    "every weekday at 8am, once the report is ready",
    "every weekday at 8am, when I get in",
  ]) assert.equal(findSchedule(m)?.text, "every weekday at 8am", m);
  // A conditional that narrows the schedule itself still refuses the whole match, with or without "only".
  for (const m of [
    "every weekday at 8am, when it's a holiday",
    "every day at 8 while it's winter",
    "every Monday at 9 if it's the last Monday",
    "every weekday at 8am, only when it's a holiday",
    "every weekday at 8am, only if it's a holiday",
  ]) assert.equal(findSchedule(m), null, m);
  assert.equal(findSchedule("every weekday at 8am, only when I get in")?.text, "every weekday at 8am", "an instruction that only starts with \"only when\" is not a qualifier");
});

test("'8am or 9am' is ambiguous and refused; a weekday list with a repeat is not every day", () => {
  assert.ok(isRefusal(parseSchedule("every day at 8am or 9am")));
  assert.equal(findSchedule("every day at 8am or 9am"), null);
  assert.equal(findSchedule("Send me a report on Monday or Friday at 9am"), null, "the second alternative alone is not the owner's choice");
  assert.equal(findSchedule("every weekday at 8am, only include open PRs")?.text, "every weekday at 8am", "an instruction for the run is not a qualifier");
  assert.deepEqual(crons("Monday, Tuesday, Wednesday, Thursday, Friday, Saturday and Monday at 9"), ["0 9 * * 1-6"]);
  assert.deepEqual(crons("every Monday, Tuesday, Wednesday, Thursday, Friday, Saturday and Sunday at 9"), ["0 9 * * *"]);
});

test("the longest gap: clock times without a zone, real elapsed instants with one", () => {
  // The reported bug: Fri 8am EDT -> Mon 8am EST is 73 elapsed hours, though the wall clock reads 72.
  assert.equal(maxGapMinutes(["0 8 * * 1,3,5"]), 4320, "without a zone, clock times only");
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
  assert.equal(maxGapMinutes(["0 9 * *", "0 8 * * 1"], "UTC"), null, "an invalid line is null in either mode");
});

test("partial matches refuse: repeats the grammar can't say, dotted meridiems, places, and triggers at the same moment", () => {
  assert.equal(findSchedule("every 2 weeks on Monday at 9"), null);
  assert.equal(findSchedule("Mondays at 8 a.m. and 8:05 a.m."), null, "the second time is part of the schedule, not a new sentence");
  assert.equal(findSchedule("every weekday at 5 p.m. Then summarise")?.text, "every weekday at 5 p.m");
  assert.equal(findSchedule("every weekday at 9 in London"), null);
  assert.equal(findSchedule("every weekday at 9 in New York, summarise"), null);
  assert.equal(findSchedule("every weekday at 9 in Slack")?.text, "every weekday at 9");
  assert.equal(findSchedule("every weekday at 9 in Outlook, summarise my inbox")?.text, "every weekday at 9");
  assert.equal(minGapOf(["0 8 * * 1-5", "0 8 * * 1"]), 0, "two triggers on the same instant");
  assert.equal(minGapOf(["0 8 * * 1", "0 8 * * 5"]), 1440, "the same time on different days is no collision");
  assert.equal(minGapOf(["0 9 30 * *", "0 9 * 2 *"]), 1440, "February has no 30th");
});
