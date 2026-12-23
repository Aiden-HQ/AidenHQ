import { randomUUID } from "node:crypto";
import { describeTool, readSetting, Refused, z, type HostApi } from "@aidenhq/core-sdk";
import { address, guestChange, reread, type Change, type Meet } from "./calendar.ts";
import * as service from "./service.ts";
import { calls, control, finish, live } from "./store.ts";
import { answerFor, ask, assistant, isComing } from "./work.ts";

// What the owner does from the Calls page, and asks their assistant for in chat: one scheduling action for both.

const PAST = 8;
const NEXT = 20;
/** Asks for a pass now, which also files the calendar change. */
const wake = (ctx: HostApi, change?: Change) => ctx.events.append({ kind: "calls.asked", sourceId: `asked:${randomUUID()}`, body: change ? { change } : {} });
const none = z.strictObject({});
const Event = z.strictObject({
  event_id: z.string().min(1).max(1024).describe("the calendar event's id, as calendar_list_events gives it"),
  every: z.boolean().optional().describe("every occurrence of a repeating call, not only this one"),
});

const tool = <S extends z.ZodType>(description: string, input: S, run: (a: z.output<S>, ctx: HostApi) => Promise<unknown>) => ({
  description,
  input,
  handler: (raw: unknown, ctx: HostApi) => {
    const a = input.safeParse(raw);
    if (!a.success) throw new Refused(a.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; "));
    // Where Aiden goes is the owner's: their page, or a run that carries their own authority (they asked in chat).
    if (ctx.call.ref && ctx.call.ref.authority !== "owner") throw new Refused("only the owner decides which calls Aiden is in");
    return run(a.data, ctx);
  },
});

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));

async function state(ctx: HostApi): Promise<unknown> {
  const q = ctx.db.query;
  const status = await service.status(ctx);
  const at = await control(q);
  const current = await live(q);
  const [asked] = current ? [] : await calls(q, "state = 'due' and manual");
  const past = await calls(q, "state = 'done' order by coalesce(ended_at, starts_at) desc, starts_at desc limit $1", [PAST]);
  const next = [];
  for (const r of (await q("select * from upcoming where ends_at > now() order by starts_at limit $1", [NEXT])).rows) {
    const series = typeof r.series_id === "string" ? r.series_id : null;
    const e = { guest: r.guest === true, mine: r.mine === true };
    const answer = await answerFor(q, String(r.id), series);
    const coming = isComing(e, answer);
    next.push({
      event_id: String(r.id),
      repeats: series !== null,
      title: String(r.title),
      start: iso(r.starts_at),
      organizer: typeof r.organizer === "string" && !e.mine ? r.organizer : null,
      coming,
      asks: !coming && e.guest && !e.mine && answer !== false,
      by_link: coming && !e.guest && r.can_add !== true,
    });
  }
  const owner = await readSetting(ctx, "owner_name");
  return {
    name: await assistant(ctx),
    address: (await address(ctx)) ?? null,
    owner: typeof owner === "string" ? owner : null,
    calendar: at.calendar,
    service: status ? { state: status.state, signed_in: status.signed_in } : null,
    paused: at.paused,
    current: current
      ? { title: current.title, url: current.url, phase: current.phase ?? "joining", since: current.joined_at?.toISOString() ?? null, by_link: current.by_link }
      : asked
        ? { title: asked.title, url: asked.url, phase: "asked", since: null, by_link: false }
        : null,
    next,
    past: past.map((c) => ({ id: c.id, title: c.title, at: c.starts_at.toISOString(), outcome: c.outcome ?? "ended", recap: c.recap })),
  };
}

/** The event the owner named, read as it stands, and the key their word goes on. */
async function named(ctx: HostApi, a: z.output<typeof Event>): Promise<{ self: string | undefined; e: Meet; key: string }> {
  const self = await address(ctx);
  const e = await reread(ctx, self, a.event_id);
  if (e === "gone") throw new Refused("that event is gone, cancelled, or has no Google Meet link");
  if (e === "unknown") throw new Refused("the calendar could not be read just now: try again in a minute");
  return { self, e, key: a.every && e.series ? e.series : e.id };
}

/** `series`: set when the owner's word is for every occurrence. */
async function answer(ctx: HostApi, key: string, series: string | null, join: boolean): Promise<void> {
  // A word about the whole series replaces what was said about single occurrences of it.
  if (series) await ctx.db.query("delete from wanted where key in (select id from upcoming where series_id = $1)", [series]);
  await ctx.db.query("insert into wanted (key, answer) values ($1, $2) on conflict (key) do update set answer = excluded.answer, at = now()", [key, join]);
}

async function joinEvent(ctx: HostApi, a: z.output<typeof Event>): Promise<unknown> {
  const { self, e, key } = await named(ctx, a);
  const running = e.start.getTime() <= Date.now() && e.end.getTime() > Date.now();
  const current = running ? await live(ctx.db.query) : undefined;
  if (current && current.event_id !== e.id) throw new Refused(`${await assistant(ctx)} is in another call: ask it to leave first`);
  await answer(ctx, key, a.every ? e.series : null, true);
  const change = !e.guest && e.canAdd && self !== undefined ? guestChange(key, self, true) : undefined;
  const added = e.guest || change !== undefined;
  // A call already running is joined now; a later one when it starts.
  if (running && !current) await ask(ctx, e.url);
  await wake(ctx, change);
  return { coming: true, title: e.title, ...(added ? {} : { by_link: true, note: "You can't add guests to this event, so it joins by the link: ask the host to let it in." }) };
}

const Join = z.strictObject({ url: z.string().min(1).max(500).optional().describe("a Google Meet link"), event_id: Event.shape.event_id.optional(), every: Event.shape.every });

async function join(a: z.output<typeof Join>, ctx: HostApi): Promise<unknown> {
  if (a.event_id !== undefined && a.url === undefined) return joinEvent(ctx, { event_id: a.event_id, every: a.every });
  if (a.url === undefined || a.event_id !== undefined) throw new Refused("give either the event's id or a Google Meet link");
  const got = await ask(ctx, a.url);
  if (got === "not_meet") throw new Refused("that is not a Google Meet link, like https://meet.google.com/abc-defg-hij");
  if (got === "busy") throw new Refused(`${await assistant(ctx)} is in another call: ask it to leave first`);
  await wake(ctx);
  return { coming: true };
}

async function leaveCall(ctx: HostApi, id: string): Promise<void> {
  // Recorded first: a call asked to leave is over even if the service can't be told right now.
  await finish(ctx.db.query, id, "left");
  // The next pass asks again while the service still holds the call.
  await service.leave(ctx, id).catch(() => undefined);
}

async function skip(a: z.output<typeof Event>, ctx: HostApi): Promise<unknown> {
  const { self, e, key } = await named(ctx, a);
  await answer(ctx, key, a.every ? e.series : null, false);
  const q = ctx.db.query;
  const of = a.every && e.series ? "series_id = $1" : "event_id = $1";
  await q(`delete from calls where state = 'due' and ${of}`, [key]);
  const [current] = await calls(q, `state = 'live' and ${of}`, [key]);
  if (current) await leaveCall(ctx, current.id);
  await wake(ctx, e.guest && e.mine && self ? guestChange(key, self, false) : undefined);
  return { coming: false, title: e.title };
}

async function leave(ctx: HostApi): Promise<unknown> {
  const current = await live(ctx.db.query);
  if (current) await leaveCall(ctx, current.id);
  else await ctx.db.query("update calls set state = 'done', outcome = 'left' where state = 'due' and manual");
  await wake(ctx);
  return { left: true };
}

async function tryCall(ctx: HostApi): Promise<unknown> {
  const self = await address(ctx);
  if (!self) throw new Refused("sign the assistant in first, so it can be invited");
  // The next pass makes the event and the one after joins it: the page shows the call, and its link, once Aiden is asked in.
  await wake(ctx, { tool: "calendar_create_call", args: { minutes: 10, guest: self, request_key: `calls-try-${randomUUID()}` } });
  return { making: true };
}

const TOOLS = {
  calls_state: tool("Aiden's calls: whether it is in one, the next week's calls with a Meet link (and whether it is coming), and the last ones with their recaps.", none, (_a, ctx) => state(ctx)),
  calls_join: tool("Send Aiden to a video call, when the owner asks: an event from their calendar (event_id, with every for a whole repeating series), or a pasted Google Meet link (url), which it joins now.", Join, join),
  calls_skip: tool("Keep Aiden out of a call, when the owner says so (or answers not to join one it was added to).", Event, skip),
  calls_leave: tool("Aiden leaves the call it is in.", none, (_a, ctx) => leave(ctx)),
  calls_resume: tool("Aiden joins calls by itself again after being stopped.", none, async (_a, ctx) => {
    await ctx.db.query("update control set paused = false, refusals = 0");
    await wake(ctx);
    return { resumed: true };
  }),
  calls_signin: tool("Opens Aiden's browser for the owner to sign its Google account in.", none, async (_a, ctx) => {
    await service.signin(ctx);
    return { open: true };
  }),
  calls_signin_done: tool("Closes the sign-in browser, keeping the sign-in.", none, async (_a, ctx) => {
    await service.signinDone(ctx);
    await wake(ctx);
    return { closed: true };
  }),
  calls_try: tool("Puts a short call with only the owner and Aiden on the calendar, and answers its link.", none, (_a, ctx) => tryCall(ctx)),
};

export const handlers = Object.fromEntries(Object.entries(TOOLS).map(([name, t]) => [name, t.handler]));
export const declared = () => ({ calls: Object.fromEntries(Object.entries(TOOLS).map(([name, t]) => [name, describeTool(t)])) });
