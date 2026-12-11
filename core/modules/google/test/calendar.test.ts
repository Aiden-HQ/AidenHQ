import { describe, expect, test } from "bun:test";
import { GoogleApiError, GOOGLE, type Google } from "../src/client.ts";
import { calendarReads } from "../src/calendar.ts";
import { calendarWrites } from "../src/calendar-writes.ts";
import { findTimes } from "../src/find-times.ts";

describe("calendar list", () => {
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
});

describe("calendar organizer", () => {
  // What the owner can change is read from the event and enforced on every change: an event someone else organizes is shown as
  // not modifiable and a change to it is refused with who can change it, unless the organizer lets guests modify.

  const base = { status: "confirmed", start: { dateTime: "2026-12-10T10:00:00Z" }, end: { dateTime: "2026-12-10T10:30:00Z" }, etag: '"e"' };
  const events: Record<string, Record<string, unknown>> = {
    mine: { id: "mine", ...base, organizer: { email: "me@work.com", self: true } },
    theirs: { id: "theirs", ...base, organizer: { email: "dana@example.com" } },
    open: { id: "open", ...base, organizer: { email: "dana@example.com" }, guestsCanModify: true },
    bare: { id: "bare", ...base },
  };
  const g: Google = {
    api: { ...GOOGLE },
    get: async (schema, url) => {
      const id = decodeURIComponent(String(url).split("/events/")[1] ?? "");
      if (!id) return schema.parse({ items: Object.values(events) });
      if (events[id]) return schema.parse(events[id]);
      throw new GoogleApiError("not found", 404);
    },
    getText: async () => ({ text: "", truncated: false }),
    readPost: async () => ({}) as never,
  };
  const ctx = { g, ctx: {} as never, zone: async () => "UTC", owner: async () => "me@work.com" };
  const move = { start: "2026-12-11T10:00:00Z", end: "2026-12-11T10:30:00Z", send_updates: "none" };
  const update = (id: string, extra: Record<string, unknown> = move) => calendarWrites.calendar_update_event!.plan({ id, ...extra }, ctx);

  test("reads say whether the owner can modify an event: shown on a row only when they cannot, always on the whole event", async () => {
    const rows = (await calendarReads.calendar_list_events!.run({ day: "2026-12-10" }, ctx)) as { id: string; owner_can_modify?: boolean }[];
    expect(Object.fromEntries(rows.map((r) => [r.id, r.owner_can_modify]))).toEqual({ mine: undefined, theirs: false, open: undefined, bare: undefined });
    const whole = (id: string) => calendarReads.calendar_get_event!.run({ id }, ctx) as Promise<{ owner_can_modify: boolean }>;
    expect((await whole("theirs")).owner_can_modify).toBe(false);
    expect((await whole("mine")).owner_can_modify).toBe(true);
    expect((await whole("open")).owner_can_modify).toBe(true);
  });

  test("a change to an event someone else organizes is refused, naming the organizer, whatever the change; the organizer's own and open events change", async () => {
    await expect(update("theirs")).rejects.toThrow(/organized by dana@example\.com.*ask the organizer/);
    await expect(update("theirs", { add_attendees: ["lee@example.com"], send_updates: "none" })).rejects.toThrow(/organized by/);
    await expect(update("theirs", { title: "New", description: "x", send_updates: "none" })).rejects.toThrow(/organized by/);
    for (const id of ["mine", "open", "bare"]) expect(((await update(id)) as { requests: unknown[] }).requests).toHaveLength(1);
  });

  test("one_per_day keeps only each day's best slot", () => {
    const days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const args = { required: [], duration_min: 30, window_start: "2026-12-07T00:00:00+04:00", window_end: "2026-12-11T00:00:00+04:00", working_hours: Object.fromEntries(days.map((d) => [d, [["09:00", "17:00"]]])) as never, stretch_hours: 0, timezone: "Asia/Dubai" };
    const now = Date.parse("2026-12-01T00:00:00Z");
    const many = findTimes(args, [], [], now);
    expect(many.length).toBeGreaterThan(4);
    const one = findTimes({ ...args, one_per_day: true }, [], [], now);
    expect(one.map((x) => x.start.slice(0, 10)).sort()).toEqual(["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]);
    // The overall best slot is the best of its own day, and no day gets a second one.
    expect(one[0]?.start).toBe(many[0]!.start);
  });

  test("a one_per_day answer pages, so every day of a long window is reachable", async () => {
    const days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    const from = addDays(new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10), 2);
    const args = { required: ["a@example.com", "b@example.com", "c@example.com", "d@example.com"], duration_min: 30, window_start: `${from}T00:00:00+04:00`, window_end: `${addDays(from, 62)}T00:00:00+04:00`, working_hours: Object.fromEntries(days.map((d) => [d, [["09:00", "17:00"]]])) as never, one_per_day: true, timezone: "Asia/Dubai" };
    const dates = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const reply = (await calendarReads.calendar_find_times!.run({ ...args, ...(cursor ? { cursor } : {}) }, ctx)) as { slots: { start: string }[]; next_cursor?: string };
      expect(JSON.stringify(reply).length).toBeLessThanOrEqual(8_000);
      expect(reply.slots.length).toBeGreaterThan(0);
      for (const slot of reply.slots) dates.add(slot.start.slice(0, 10));
      cursor = reply.next_cursor;
      pages++;
    } while (cursor && pages < 20);
    expect(pages).toBeGreaterThan(1);
    expect(cursor).toBeUndefined();
    expect([...dates].sort()).toEqual(Array.from({ length: 62 }, (_, i) => addDays(from, i)));
  });
});

describe("calendar owner", () => {
  // The calendar's own account is always on the guest list of an event that has guests: a create adds it, an update adds it only when the event had none.

  const held: Record<string, unknown> = {};
  const g: Google = {
    api: { ...GOOGLE },
    get: async (schema, url) => {
      const u = String(url);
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
});
