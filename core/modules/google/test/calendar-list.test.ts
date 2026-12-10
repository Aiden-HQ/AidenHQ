import { expect, test } from "bun:test";
import { GoogleApiError, GOOGLE, type Google } from "../src/client.ts";
import { calendarReads } from "../src/calendar.ts";

// A day's events come back as compact rows, so a busy day fits whole; the agenda and guest list come from calendar_get_event.

const long = "Agenda ".repeat(400);
const items = Array.from({ length: 12 }, (_, i) => ({
  id: `ev${i}`,
  etag: `"e${i}"`,
  summary: `Meeting ${i}`,
  status: "confirmed",
  start: { dateTime: `2026-12-09T0${i % 9}:00:00Z` },
  end: { dateTime: `2026-12-09T0${i % 9}:30:00Z` },
  description: long,
  location: "Room 1",
  attendees: [{ email: "me@work.com", self: true, responseStatus: i === 3 ? "declined" : "accepted" }, { email: "dana@example.com", displayName: "Dana", responseStatus: "needsAction" }],
  organizer: { email: "dana@example.com" },
}));
const g: Google = {
  api: { ...GOOGLE },
  get: async (schema, url) => {
    if (String(url).includes("/events/")) throw new GoogleApiError("not found", 404);
    return schema.parse({ items });
  },
  getText: async () => ({ text: "", truncated: false }),
  readPost: async () => ({}) as never,
};
const ctx = { g, ctx: {} as never, zone: async () => "Asia/Dubai", owner: async () => "me@work.com" };

test("calendar_list_events and calendar_search_events answer one small row per event, in the owner's clock", async () => {
  const listed = (await calendarReads.calendar_list_events!.run({ day: "2026-12-09" }, ctx)) as Record<string, unknown>[];
  expect(listed).toHaveLength(12);
  expect(listed[0]).toEqual({ id: "ev0", title: "Meeting 0", start: "2026-12-09T00:00:00+00:00", end: "2026-12-09T00:30:00+00:00", owner_start: "2026-12-09T04:00:00+04:00", owner_end: "2026-12-09T04:30:00+04:00", all_day: false, status: "confirmed", my_response: "accepted", attendee_count: 2, owner_can_modify: false, has_description: true, etag: '"e0"' });
  expect(listed[3]?.["my_response"]).toBe("declined");
  const row = JSON.stringify(listed);
  expect(row).not.toContain("Agenda");
  expect(row).not.toContain("dana@example.com");
  expect(row.length).toBeLessThan(6_000);
  const whole = (await calendarReads.calendar_list_events!.run({ day: "2026-12-09", full: true }, ctx)) as { attendees: unknown[]; description: string }[];
  expect(whole[0]?.attendees).toHaveLength(2);
  expect(whole[0]?.description).toContain("Agenda");
  const found = (await calendarReads.calendar_search_events!.run({ query: "Meeting", start: "2026-12-09T00:00:00Z", end: "2026-12-10T00:00:00Z" }, ctx)) as unknown[];
  expect(found).toHaveLength(12);
});
