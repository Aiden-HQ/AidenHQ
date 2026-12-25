import { expect, test } from "bun:test";
import { calendarWrites } from "../src/calendar-writes.ts";
import { GOOGLE, GoogleApiError } from "../src/client.ts";

const zone = "America/New_York";
const ctx = (items: unknown[], held: unknown, byId: Record<string, unknown> = {}) => ({
  g: {
    api: GOOGLE,
    get: async (schema: { parse(x: unknown): unknown }, url: unknown) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/events/master")) return schema.parse(held);
      const id = path.includes("/events/") ? decodeURIComponent(path.split("/events/")[1] ?? "") : undefined;
      if (id !== undefined && byId[id] !== undefined) return schema.parse(byId[id]);
      if (id !== undefined) throw new GoogleApiError("not found", 404);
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

test("a replacement series leaves the old series out of the conflict check, never another event", async () => {
  const held = { id: "master", organizer: { self: true }, start: { dateTime: "2030-02-24T01:00:00-05:00", timeZone: zone }, end: { dateTime: "2030-02-24T02:00:00-05:00", timeZone: zone }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=SU"] };
  const old = { id: "feb24", recurringEventId: "master", status: "confirmed", start: { dateTime: "2030-02-24T01:00:00-05:00" }, end: { dateTime: "2030-02-24T02:00:00-05:00" } };
  const busy = { id: "busy", summary: "Busy", status: "confirmed", start: { dateTime: "2030-02-24T01:45:00-05:00" }, end: { dateTime: "2030-02-24T01:50:00-05:00" } };
  const create = (items: unknown[], extra: Record<string, unknown> = {}, byId: Record<string, unknown> = {}) => calendarWrites.calendar_create_event!.plan({ title: "Weekly 1:1", start: "2030-02-24T01:30:00-05:00", end: "2030-02-24T02:30:00-05:00", timezone: zone, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=SU"], request_key: "replace-1", send_updates: "none", ...extra }, ctx(items, held, byId) as never);
  // Moving the meeting 30 minutes later overlaps its old first occurrence: it blocks until the old series is named as replaced.
  await expect(create([old])).rejects.toThrow("already holds");
  expect(await create([old], { replaces: "master" })).toMatchObject({ requests: [{ method: "POST" }] });
  await expect(create([old, busy], { replaces: "master" })).rejects.toThrow('"Busy" already holds');
  // replaces takes the existing series master, not one occurrence or an unknown id.
  await expect(create([old], { replaces: "feb24" }, { feb24: old })).rejects.toThrow("not a repeating series");
  await expect(create([old], { replaces: "missing" })).rejects.toThrow("no event missing");
});
