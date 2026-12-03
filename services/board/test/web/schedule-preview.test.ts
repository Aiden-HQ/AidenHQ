// The schedule field's preview and the board's structured Save agree on a day with no time: the preview applies the caller's
// default time, and a spec with only a day runs at 07:00 (DEFAULT_TIME is what the review box and Settings fields default to).
import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { scheduleOf } from "../../src/recurring.js";
import { DEFAULT_TIME } from "@aidenhq/sdk/schedule";
import { SchedulePreview, specFromWords } from "../../web/src/ScheduleField";

it("previews 'every Monday' at the default time, and the structured spec for that day runs at the same time", () => {
  const html = renderToStaticMarkup(createElement(SchedulePreview, { value: "every Monday", zone: "UTC", defaultTime: DEFAULT_TIME }));
  expect(html).not.toContain("sched-bad");
  expect(html).toContain("7:00 AM");
  expect(html).toContain("no time given");
  const spec = scheduleOf({ at: "07:00", days: ["monday"] }, "12h");
  expect(spec.crons).toEqual(["0 7 * * 1"]);
  expect(spec.words).toBe("Every Monday at 7:00 AM");
});

it("the drawer sends the owner's own phrase beside the crons, so a saved window still reads in words", () => {
  const typed = specFromWords("every 2 hours on weekdays between 09:00 and 17:00", "Asia/Dubai");
  expect(typed).toMatchObject({ crons: ["0 9-15/2 * * 1-5"], timezone: "Asia/Dubai", words: "every 2 hours on weekdays between 09:00 and 17:00" });
});
