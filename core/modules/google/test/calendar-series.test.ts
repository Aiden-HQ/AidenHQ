import { expect, test } from "bun:test";
import { calendarWrites } from "../src/calendar-writes.ts";
import { GOOGLE, GoogleApiError } from "../src/client.ts";

const zone = "America/New_York";
const ctx = (items: unknown[], held: unknown) => ({
  g: {
    api: GOOGLE,
    get: async (schema: { parse(x: unknown): unknown }, url: unknown) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/events/master")) return schema.parse(held);
      if (path.includes("/events/")) throw new GoogleApiError("not found", 404);
      return schema.parse({ items, timeZone: zone });
    },
  },
  zone: async () => zone,
  owner: async () => "me@example.com",
});

test("moving a weekly series checks each occurrence at its own instant across daylight saving", async () => {
  const held = { id: "master", organizer: { self: true }, start: { dateTime: "2030-02-24T01:30:00-05:00", timeZone: zone }, end: { dateTime: "2030-02-24T01:45:00-05:00", timeZone: zone }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=SU"] };
  const occurrence = { id: "march", recurringEventId: "master", start: { dateTime: "2030-03-10T01:30:00-05:00" }, end: { dateTime: "2030-03-10T01:45:00-05:00" } };
  const block = (hour: string) => ({ id: "busy", start: { dateTime: `2030-03-10T${hour}:30:00-04:00` }, end: { dateTime: `2030-03-10T${hour}:45:00-04:00` } });
  const move = (busy: unknown) => calendarWrites.calendar_update_event!.plan({ id: "master", start: "2030-02-24T03:30:00-05:00", end: "2030-02-24T03:45:00-05:00", timezone: zone, send_updates: "none" }, ctx([occurrence, busy], held) as never);
  // The March occurrence runs at 03:30 local after the clocks change: an event there blocks the move, one at 04:30 does not.
  await expect(move(block("03"))).rejects.toThrow("Moving the whole series");
  expect(await move(block("04"))).toMatchObject({ requests: [{ method: "PATCH" }] });
});
