import { expect, test } from "bun:test";
import { GoogleApiError, type Google, GOOGLE } from "../src/client.ts";
import { calendarWrites } from "../src/calendar-writes.ts";

// The calendar's own account is always on the guest list of an event that has guests: a create adds it, an update adds it only when the event had none.

const held: Record<string, unknown> = {};
const g: Google = {
  api: { ...GOOGLE },
  get: async (schema, url) => {
    const u = String(url);
    if (u.endsWith("/calendars/primary")) return schema.parse({ id: "cal@work.com" });
    if (u.includes("/events/ev")) return schema.parse(held);
    if (u.includes("/events/")) throw new GoogleApiError("not found", 404);
    return schema.parse({ items: [] });
  },
  getText: async () => ({ text: "", truncated: false }),
  readPost: async () => ({}) as never,
};
const ctx = { g, ctx: {} as never, zone: async () => "UTC", owner: async () => "Me@Work.com" };
const bodyOf = (plan: unknown) => (plan as { requests: { body: { attendees?: unknown[] } }[] }).requests[0]!.body;
const when = { start: "2026-12-10T10:00:00Z", end: "2026-12-10T10:30:00Z", send_updates: "none" };

test("create adds the account's email, accepted, ahead of the guests", async () => {
  const plan = await calendarWrites.calendar_create_event!.plan({ title: "Plan", ...when, attendees: ["dana@example.com"], request_key: "k1" }, ctx);
  expect(bodyOf(plan).attendees).toEqual([{ email: "Me@Work.com", responseStatus: "accepted" }, { email: "dana@example.com" }]);
});

test("create leaves the list alone when the account is on it in any case, and adds none for an event without guests", async () => {
  const listed = await calendarWrites.calendar_create_event!.plan({ title: "Plan", ...when, attendees: ["dana@example.com", "me@work.com"], request_key: "k2" }, ctx);
  expect(bodyOf(listed).attendees).toEqual([{ email: "dana@example.com" }, { email: "me@work.com" }]);
  const solo = await calendarWrites.calendar_create_event!.plan({ title: "Block", ...when, request_key: "k3" }, ctx);
  expect(bodyOf(solo).attendees).toBeUndefined();
});

test("update adds the account when an event with no guests gets some, never when it already had guests", async () => {
  for (const k of Object.keys(held)) delete held[k];
  Object.assign(held, { id: "ev1", etag: '"e"', start: { dateTime: when.start }, end: { dateTime: when.end } });
  const first = await calendarWrites.calendar_update_event!.plan({ id: "ev1", add_attendees: ["dana@example.com"], description: "x", send_updates: "none" }, ctx);
  expect(bodyOf(first).attendees).toEqual([{ email: "Me@Work.com", responseStatus: "accepted" }, { email: "dana@example.com" }]);
  held.attendees = [{ email: "lee@example.com" }];
  const more = await calendarWrites.calendar_update_event!.plan({ id: "ev1", add_attendees: ["dana@example.com"], description: "x", send_updates: "none" }, ctx);
  expect(bodyOf(more).attendees).toEqual([{ email: "lee@example.com" }, { email: "dana@example.com" }]);
});

test("an account Gmail won't name still books: the primary calendar's id is the owner", async () => {
  const noGmail = { ...ctx, owner: async () => Promise.reject(new Error("403 gmail")) };
  const plan = await calendarWrites.calendar_create_event!.plan({ title: "Plan", ...when, attendees: ["dana@example.com"], request_key: "k4" }, noGmail);
  expect(bodyOf(plan).attendees).toEqual([{ email: "cal@work.com", responseStatus: "accepted" }, { email: "dana@example.com" }]);
});
