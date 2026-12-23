import { describe, expect, test } from "bun:test";
import { GoogleApiError, GOOGLE, type Google } from "../src/client.ts";
import { calendarReads } from "../src/calendar.ts";
import { calendarWrites } from "../src/calendar-writes.ts";
import { findTimes } from "../src/find-times.ts";
import { outsideReads, outsideWrites } from "../src/calendar-outside.ts";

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

  test("the two changes a module makes unreviewed email nobody: one guest on or off an event the owner may edit", async () => {
    const plan = async (id: string, present: boolean) => (await calendarWrites.calendar_set_guest!.plan({ id, email: "helper@example.com", present }, ctx)) as { requests: { query?: Record<string, unknown>; body?: Record<string, unknown> }[] };
    const added = (await plan("mine", true)).requests[0];
    expect(added?.query).toMatchObject({ sendUpdates: "none" });
    expect(Object.keys(added?.body ?? {})).toEqual(["attendees"]);
    await expect(plan("theirs", true)).rejects.toThrow(/organized by/);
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

describe("calendar as a service to other people", () => {
  // Aria's scheduling offer: what someone other than the owner may see and change, bounded in the connector. A call that serves
  // no one is refused; slots say nothing about the owner's events; a booking invites only the asker's verified email and the
  // owner; one booking ahead per asker; only the asker's own booking moves or cancels.

  const DAY = 86_400_000;
  // A weekday at least two days ahead, at `hour` UTC (the calendar's zone is UTC here).
  const weekday = (hour: number, ahead = 3) => {
    const d = new Date(Date.now() + ahead * DAY);
    while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
    d.setUTCHours(hour, 0, 0, 0);
    return d;
  };
  const at = (d: Date, minutes = 0) => new Date(d.getTime() + minutes * 60_000).toISOString().replace(".000Z", "+00:00");
  const busy = weekday(11);
  const events: Record<string, Record<string, unknown>> = {
    standup: { id: "standup", summary: "Secret board meeting", status: "confirmed", start: { dateTime: at(busy) }, end: { dateTime: at(busy, 60) }, organizer: { self: true } },
  };
  const g: Google = {
    api: { ...GOOGLE },
    get: async (schema, url, params = {}) => {
      const id = decodeURIComponent(String(url).split("/events/")[1] ?? "");
      if (id) {
        if (events[id]) return schema.parse(events[id]);
        throw new GoogleApiError("not found", 404);
      }
      const mark = typeof params["privateExtendedProperty"] === "string" ? params["privateExtendedProperty"].split("=") : undefined;
      const items = Object.values(events).filter((e) => !mark || (e["extendedProperties"] as { private?: Record<string, string> } | undefined)?.private?.[mark[0] ?? ""] === mark[1]);
      return schema.parse({ items, timeZone: "UTC" });
    },
    getText: async () => ({ text: "", truncated: false }),
    readPost: async () => ({}) as never,
  };
  const outside = (id: string, email: string | null) => ({ principal: { subject: { issuer: "slack:T1", id }, represents: null, org: "T1", email, team: email !== null }, offer: { name: "scheduling", version: 1 }, capability: { name: "google_workspace.x", version: 1 }, policy: crypto.randomUUID(), ask: crypto.randomUUID(), release: "conversation" as const });
  const ctxFor = (o: ReturnType<typeof outside> | undefined) => ({ g, ctx: { call: o ? { outside: o } : {} } as never, zone: async () => "UTC", owner: async () => "owner@acme.test" });
  const dana = ctxFor(outside("U-dana", "dana@acme.test"));
  const slots = (c: ReturnType<typeof ctxFor>) => outsideReads.calendar_available_slots!.run({ duration_min: 30 }, c) as Promise<{ timezone: string; slots: { start: string; end: string }[] }>;
  const book = (c: ReturnType<typeof ctxFor>, start: Date) => outsideWrites.calendar_book_with_owner!.plan({ start: at(start), end: at(start, 30), title: "Intro", description: "Talk about the launch" }, c);

  test("open times: weekdays in working hours, a few, one a day, and nothing of the owner's events", async () => {
    const out = await slots(dana);
    expect(out.slots.length).toBeGreaterThan(0);
    expect(out.slots.length).toBeLessThanOrEqual(10);
    const days = out.slots.map((x) => x.start.slice(0, 10));
    expect(new Set(days).size).toBe(days.length);
    for (const x of out.slots) {
      const d = new Date(x.start);
      expect([0, 6]).not.toContain(d.getUTCDay());
      expect(d.getUTCHours()).toBeGreaterThanOrEqual(9);
      expect(new Date(x.end).getUTCHours() * 60 + new Date(x.end).getUTCMinutes()).toBeLessThanOrEqual(18 * 60);
    }
    expect(JSON.stringify(out)).not.toContain("Secret");
    expect(Object.keys(out).sort()).toEqual(["slots", "timezone"]);
  });

  test("a trip on the owner's calendar never moves the hours offered off the calendar's own clock", async () => {
    const day = (d: number) => new Date(Date.now() + d * DAY).toISOString().slice(0, 10);
    events["trip"] = { id: "trip", eventType: "workingLocation", status: "confirmed", transparency: "transparent", organizer: { self: true }, start: { date: day(0), timeZone: "Asia/Tokyo" }, end: { date: day(20), timeZone: "Asia/Tokyo" } };
    try {
      const out = await slots(dana);
      expect(out.slots.length).toBeGreaterThan(0);
      for (const x of out.slots) {
        expect(new Date(x.start).getUTCHours()).toBeGreaterThanOrEqual(9);
        expect(new Date(x.end).getUTCHours() * 60 + new Date(x.end).getUTCMinutes()).toBeLessThanOrEqual(18 * 60);
      }
    } finally {
      delete events["trip"];
    }
  });

  test("every capability refuses a call that serves no one", async () => {
    const owner = ctxFor(undefined);
    await expect(slots(owner)).rejects.toThrow(/serves no one/);
    await expect(book(owner, weekday(14))).rejects.toThrow(/serves no one/);
  });

  test("two bookings planned at once name the same event, so Google makes only one", async () => {
    const ids = await Promise.all([book(dana, weekday(14)), book(dana, weekday(16))].map(async (p) => ((await p) as { requests: { body: { id: string } }[] }).requests[0]?.body.id));
    expect(new Set(ids).size).toBe(1);
  });

  test("a booking invites only the asker's verified email and the owner, marked as theirs", async () => {
    const plan = (await book(dana, weekday(14))) as { requests: { method: string; query?: Record<string, string>; body: { attendees: { email: string }[]; extendedProperties: { private: Record<string, string> } } }[] };
    const [r] = plan.requests;
    expect(r?.method).toBe("POST");
    expect(r?.query).toEqual({ sendUpdates: "all" });
    expect(r?.body.attendees.map((a) => a.email)).toEqual(["owner@acme.test", "dana@acme.test"]);
    expect(r?.body.extendedProperties.private).toEqual({ aidenhq_booking: "1", aidenhq_principal: "slack:T1:U-dana", aidenhq_seq: "0" });
  });

  test("a booking is refused without a verified email, outside the hours, on a taken time, or beyond one per asker", async () => {
    await expect(book(ctxFor(outside("U-stranger", null)), weekday(14))).rejects.toThrow(/no_verified_email/);
    await expect(book(dana, weekday(20))).rejects.toThrow(/isn't open/);
    await expect(book(dana, busy)).rejects.toThrow(/isn't open/);
    const sat = weekday(10);
    while (sat.getUTCDay() !== 6) sat.setUTCDate(sat.getUTCDate() + 1);
    await expect(book(dana, sat)).rejects.toThrow(/isn't open|within/);
    await expect(book(dana, weekday(10, 30))).rejects.toThrow(/within 14 days/);
    const mine = weekday(15);
    events["booked"] = { id: "booked", summary: "Intro", status: "confirmed", etag: '"b1"', start: { dateTime: at(mine) }, end: { dateTime: at(mine, 30) }, organizer: { self: true }, attendees: [{ email: "owner@acme.test" }, { email: "dana@acme.test" }], extendedProperties: { private: { aidenhq_booking: "1", aidenhq_principal: "slack:T1:U-dana" } } };
    try {
      await expect(book(dana, weekday(14))).rejects.toThrow(/already has a meeting booked/);
    } finally {
      delete events["booked"];
    }
  });

  test("a new booking's number is one past the highest Google still holds, so a purged old one never brings a used id back", async () => {
    const old = weekday(15, -10);
    events["gone"] = { id: "gone", status: "cancelled", start: { dateTime: at(old) }, end: { dateTime: at(old, 30) }, extendedProperties: { private: { aidenhq_booking: "1", aidenhq_principal: "slack:T1:U-dana", aidenhq_seq: "4" } } };
    try {
      const plan = (await book(dana, weekday(14))) as { requests: { body: { id: string; extendedProperties: { private: Record<string, string> } } }[] };
      expect(plan.requests[0]?.body.extendedProperties.private["aidenhq_seq"]).toBe("5");
    } finally {
      delete events["gone"];
    }
  });

  test("right before the send, a booking or a move is checked again: a time taken since, or a booking made since, sends nothing", async () => {
    const args = { start: at(weekday(14)), end: at(weekday(14), 30), title: "Intro", description: "Talk about the launch\n\n— Aria, the owner's AI assistant" };
    const recheck = (a: Record<string, unknown>) => outsideWrites.calendar_book_with_owner!.args!(a, dana, true);
    // Unchanged: the stored arguments come back as they are, so the kernel sends them.
    expect(await recheck(args)).toEqual(args);
    events["taken"] = { id: "taken", summary: "Board", status: "confirmed", start: { dateTime: args.start }, end: { dateTime: args.end }, organizer: { self: true } };
    try {
      await expect(recheck(args)).rejects.toThrow(/isn't open/);
    } finally {
      delete events["taken"];
    }
    const mine = weekday(15);
    events["booked"] = { id: "booked", summary: "Intro", status: "confirmed", etag: '"b1"', start: { dateTime: at(mine) }, end: { dateTime: at(mine, 30) }, organizer: { self: true }, attendees: [{ email: "owner@acme.test" }, { email: "dana@acme.test" }], extendedProperties: { private: { aidenhq_booking: "1", aidenhq_principal: "slack:T1:U-dana" } } };
    try {
      await expect(recheck(args)).rejects.toThrow(/already has a meeting booked/);
      const move = { transition: "move", id: "booked", start: at(weekday(16)), end: at(weekday(16), 30) };
      const again = (a: Record<string, unknown>) => outsideWrites.calendar_change_own_booking!.args!(a, dana, true);
      expect(await again(move)).toEqual(move);
      events["later"] = { id: "later", summary: "Board", status: "confirmed", start: { dateTime: move.start }, end: { dateTime: move.end }, organizer: { self: true } };
      await expect(again(move)).rejects.toThrow(/isn't open/);
    } finally {
      delete events["booked"];
      delete events["later"];
    }
  });

  test("only the asker's own booking moves or cancels", async () => {
    const mine = weekday(15);
    events["booked"] = { id: "booked", summary: "Intro", status: "confirmed", etag: '"b1"', start: { dateTime: at(mine) }, end: { dateTime: at(mine, 30) }, organizer: { self: true }, attendees: [{ email: "owner@acme.test" }, { email: "dana@acme.test" }], extendedProperties: { private: { aidenhq_booking: "1", aidenhq_principal: "slack:T1:U-dana" } } };
    try {
      const change = (c: ReturnType<typeof ctxFor>, a: Record<string, unknown>) => outsideWrites.calendar_change_own_booking!.plan(a, c) as Promise<{ requests: { method: string; headers?: Record<string, string>; body?: unknown }[] }>;
      await expect(change(ctxFor(outside("U-other", "o@acme.test")), { transition: "cancel", id: "booked" })).rejects.toThrow(/not_own_booking/);
      await expect(change(dana, { transition: "cancel", id: "standup" })).rejects.toThrow(/not_own_booking/);
      expect((await change(dana, { transition: "cancel", id: "booked" })).requests[0]).toMatchObject({ method: "DELETE", headers: { "if-match": '"b1"' } });
      const moved = await change(dana, { transition: "move", id: "booked", start: at(weekday(16)), end: at(weekday(16), 30) });
      expect(moved.requests[0]).toMatchObject({ method: "PATCH", headers: { "if-match": '"b1"' }, body: { start: { dateTime: at(weekday(16)) } } });
      await expect(change(dana, { transition: "move", id: "booked", start: at(busy), end: at(busy, 30) })).rejects.toThrow(/isn't open/);
      // A booking the owner has since changed (another guest added) is the owner's to handle.
      (events["booked"]["attendees"] as unknown[]).push({ email: "eve@elsewhere.test" });
      await expect(change(dana, { transition: "cancel", id: "booked" })).rejects.toThrow(/has changed since/);
    } finally {
      delete events["booked"];
    }
  });
});
