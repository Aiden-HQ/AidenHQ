// The task drawer's schedule preview and Save agree: both apply the same default time to a day with no time (recurring.ts DEFAULT_TIME).
import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { scheduleOf } from "../../src/recurring.js";
import { DEFAULT_TIME } from "../../src/schedule.js";
import { SchedulePreview } from "../../web/src/ScheduleField";

it("previews 'every Monday' at the default time that Save applies, and says so", () => {
  const html = renderToStaticMarkup(createElement(SchedulePreview, { value: "every Monday", zone: "UTC", defaultTime: DEFAULT_TIME }));
  expect(html).not.toContain("sched-bad");
  expect(html).toContain("7:00 AM");
  expect(html).toContain("no time given");
  expect(scheduleOf("every Monday", "12h").crons).toEqual(["0 7 * * 1"]);
});
