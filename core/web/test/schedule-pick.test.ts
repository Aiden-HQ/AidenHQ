// The picker's two conversions (web/src/schedule-pick.ts): every line it shows comes back as the same schedule, and a line
// it cannot show exactly goes to Custom.
import { describe, expect, it } from "bun:test";
import { cronToPick, pickToCron } from "../src/schedule-pick";

const SHOWN: [cron: string, shows: object, saves?: string][] = [
  ["0 9 * * *", { every: "day", hour: 9, minute: 0 }],
  ["0 0 * * *", { every: "day", hour: 0, minute: 0 }],
  ["7 23 * * *", { every: "day", hour: 23, minute: 7 }],
  ["30 8 * * 1-5", { every: "weekdays", hour: 8, minute: 30 }],
  ["30 8 * * 1,2,3,4,5", { every: "weekdays" }, "30 8 * * 1-5"],
  ["0 16 * * 5", { every: "week", days: [5] }],
  ["0 10 * * 1,3,5", { every: "week", days: [1, 3, 5] }],
  ["0 10 * * 6-7", { every: "week", days: [0, 6] }, "0 10 * * 0,6"],
  ["15 12 1 * *", { every: "month", date: 1, hour: 12, minute: 15 }],
  ["0 9 31 * *", { every: "month", date: 31 }],
  ["0 * * * *", { every: "hours", hours: 1 }],
  ["0 */4 * * *", { every: "hours", hours: 4 }],
];
// Several times a day, minute steps, hour steps off the hour or uneven, months, a date and a weekday together, names, aliases, words.
const CUSTOM = ["0 9,17 * * *", "0 9-17 * * 1-5", "*/15 * * * *", "30 */4 * * *", "0 */5 * * *", "0 */4 * * 1", "0 9 1 1 *", "0 9 1,15 * *", "0 9 13 * 5", "0 9 * * MON", "0 9 * * 8", "@daily", "every weekday at 8am", ""];

describe("schedule picker", () => {
  it.each(SHOWN.map(([cron, shows, saves = cron]) => [cron, shows, saves] as const))("%s shows as it is and saves as the same schedule", (cron, shows, saves) => {
    const pick = cronToPick(cron)!;
    expect(pick).toMatchObject(shows);
    expect(pickToCron(pick)).toBe(saves);
  });
  it.each(CUSTOM)("%p goes to Custom", (cron) => expect(cronToPick(cron)).toBeNull());
});
