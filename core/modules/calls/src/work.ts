import { readSetting, z, type Effect, type HostApi } from "@aidenhq/core-sdk";
import { shown } from "./answer/words.ts";
import { address, Change, meets, meetUrl, reread, type Meet } from "./calendar.ts";
import { Act, SHARE, TAP_S, tapped, waiting } from "./live.ts";
import { lookUp } from "./look-up.ts";
import { introduction } from "./say.ts";
import * as service from "./service.ts";
import { calls, cardKey, cardOf, closeCards, control, decide, finish, live, REFUSED, type Call, type Query } from "./store.ts";

// The work pass, each minute and when something changed: brings the owed calls in line with the calendar, joins the one that
// is due, makes room for the next, then reports what ended. Its clock is now: a late event never brings a late join.

/** Joined this long before the start. */
const LEAD_MS = 60_000;
/** A call not joined this long after its start is missed, so downtime never ends in a surprise late join. */
const GRACE_MS = 5 * 60_000;
/** How long the service may not know the call it was asked into before the call counts as broken. */
const MISSING_MS = 2 * 60_000;
/** A pasted link with no event on the calendar. */
const PASTED_MS = 60 * 60_000;
const JOIN = "Join";

/** The call Aiden was asked into, against what the service says it is in. */
async function reconcile(ctx: HostApi, now: Date, status: service.Status): Promise<void> {
  const q = ctx.db.query;
  const on = status.call?.id;
  // Asked to leave while the service could not be told: asked again until it has left.
  if (on && (await calls(q, "id::text = $1 and state = 'done'", [on])).length) await service.leave(ctx, on).catch(() => undefined);
  // A join whose answer was lost: the service took it, so it is the call Aiden is in.
  if (on && !(await live(q))) await q("update calls set state = 'live', phase = 'joining' where id::text = $1 and state = 'due'", [on]);
  const call = await live(q);
  if (!call) return;
  if (on === call.id) await q("update calls set missing_since = null where id = $1", [call.id]);
  else if (!call.missing_since) await q("update calls set missing_since = $2 where id = $1", [call.id, now]);
  // Its own events normally end it first; this is for a call whose end never arrived.
  else if (now.getTime() - call.missing_since.getTime() >= MISSING_MS) await finish(q, call.id, "broke");
}

/** The owner's word for this occurrence, else for its series; null while asked and not answered, undefined while neither. */
export async function answerFor(q: Query, id: string, series: string | null): Promise<boolean | null | undefined> {
  const { rows } = await q("select key, answer from wanted where key = any($1::text[])", [[id, ...(series ? [series] : [])]]);
  const row = rows.find((r) => r.key === id) ?? rows[0];
  return row ? (typeof row.answer === "boolean" ? row.answer : null) : undefined;
}

/** Aiden goes where the owner said, and otherwise where it is a guest of a call the owner organised. */
export const isComing = (e: { guest: boolean; mine: boolean }, answer: boolean | null | undefined) => answer ?? (e.guest && e.mine);

async function owe(ctx: HostApi, now: Date, e: Meet): Promise<void> {
  const late = now.getTime() - e.start.getTime() > GRACE_MS;
  await ctx.db.query(
    `insert into calls (event_id, series_id, url, title, starts_at, ends_at, event, by_link, state, outcome) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (event_id, starts_at) do update set url = excluded.url, title = excluded.title, ends_at = excluded.ends_at, event = excluded.event, by_link = excluded.by_link`,
    [e.id, e.series, e.url, e.title, e.start, e.end, JSON.stringify(e.event), !e.guest && !e.canAdd, late ? "done" : "due", late ? "missed" : null],
  );
}

/** A pasted link becomes the event on the calendar that has the same link, so its notes are filed under that meeting. */
async function adopt(ctx: HostApi, pasted: Call, now: Date, found: Meet[]): Promise<void> {
  const e = found.find((i) => i.url === pasted.url && i.start.getTime() - LEAD_MS <= now.getTime() && i.end > now);
  if (!e) return;
  await ctx.db.tx(async ({ query: q }) => {
    const [row] = await calls(q, "event_id = $1 and starts_at = $2", [e.id, e.start]);
    if (row) await q("delete from calls where id = $1", [pasted.id]);
    // The occurrence may have been joined before: the same row is asked again, so its transcript goes on.
    await q(
      `update calls set event_id = $2, title = $3, starts_at = $4, ends_at = $5, event = $6, queued_at = $7, series_id = $8, by_link = $9, manual = true,
         state = case when state = 'live' then state else 'due' end, outcome = null, told = null, handed = null, ended_at = null,
         rejoins = 0, joined_at = case when state = 'live' then joined_at end where id = $1`,
      [row?.id ?? pasted.id, e.id, e.title, e.start, e.end, JSON.stringify(e.event), pasted.queued_at, e.series, !e.guest && !e.canAdd],
    );
  });
}

/** How long before its start a call somebody else added Aiden to is asked about, so the question is still open when it starts. */
const ASK_MS = 86_400_000;
/** The kernel keeps five of a module's questions open: these leave room for the ones a call itself needs. */
const ASKS = 2;

/** "Should I join?", in the owner's own chat: once for a series, however many of its occurrences are listed. */
async function askToJoin(ctx: HostApi, now: Date, found: Meet[]): Promise<void> {
  const q = ctx.db.query;
  const set = await readSetting(ctx, "timezone");
  const timeZone = typeof set === "string" && set ? set : "UTC";
  let open = Number((await q("select count(*) as n from wanted where answer is null and until > $1", [now])).rows[0]?.n);
  for (const e of found) {
    const key = e.series ?? e.id;
    if (!e.guest || e.mine || e.start.getTime() - now.getTime() > ASK_MS || (await answerFor(q, e.id, e.series)) !== undefined) continue;
    if (open >= ASKS) return;
    const until = new Date(e.start.getTime() + GRACE_MS);
    const seconds = Math.min(Math.floor((until.getTime() - now.getTime()) / 1_000), ASK_MS / 1_000);
    if (seconds < 10) continue;
    const when = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit" }).format(e.start);
    await ctx.host("owner.question", {
      key: await cardKey(q, { kind: "join", about: key }),
      text: e.series ? "I've been added to this repeating call. Should I join it every time?" : "I've been added to this call. Should I join?",
      quote: shown(`${e.title}, ${when}${e.organizer ? `, from ${e.organizer}` : ""}`, 500),
      options: [JOIN, "Don't join"],
      seconds,
    });
    await q("insert into wanted (key, until) values ($1, $2) on conflict (key) do nothing", [key, until]);
    open++;
  }
}

/** How far ahead the calendar is read: what the Calls page lists, and where Aiden can be added. */
const AHEAD_MS = 7 * 86_400_000;

/**
 * Brings the page's list and the owed calls in line with the calendar: a moved, cancelled or uninvited call is dropped, a new one
 * owed, and a call Aiden was added to by someone else is asked about.
 */
async function sync(ctx: HostApi, now: Date, self: string | undefined): Promise<void> {
  const q = ctx.db.query;
  let found: Meet[];
  try {
    found = await meets(ctx, self, new Date(now.getTime() - GRACE_MS), new Date(now.getTime() + AHEAD_MS));
  } catch (err) {
    console.error(`calls: the calendar could not be read: ${err instanceof Error ? err.message : String(err)}`);
    await q("update control set calendar = false");
    return;
  }
  for (const pasted of await calls(q, "state = 'due' and event_id is null")) await adopt(ctx, pasted, now, found);
  const owed: string[] = [];
  for (const e of found) {
    if (!isComing(e, await answerFor(q, e.id, e.series))) continue;
    owed.push(`${e.id}|${e.start.getTime()}`);
    if (e.start.getTime() - now.getTime() <= LEAD_MS) await owe(ctx, now, e);
  }
  await q("delete from calls where state = 'due' and not manual and not (event_id || '|' || (extract(epoch from starts_at) * 1000)::bigint = any($1::text[]))", [owed]);
  await ctx.db.tx(async ({ query }) => {
    await query("delete from upcoming");
    for (const e of found) {
      await query("insert into upcoming (id, series_id, title, starts_at, ends_at, url, guest, can_add, mine, organizer) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (id) do nothing", [e.id, e.series, e.title, e.start, e.end, e.url, e.guest, e.canAdd, e.mine, e.organizer]);
    }
    await query("update control set calendar = true");
    // A word about a call still on the calendar is kept; retention drops the others.
    await query("update wanted set at = now() where key = any($1::text[])", [found.flatMap((e) => [e.id, ...(e.series ? [e.series] : [])])]);
  });
  await askToJoin(ctx, now, found).catch((err: unknown) => console.error(`calls: the owner could not be asked about a call: ${err instanceof Error ? err.message : String(err)}`));
}

/** What the owner calls their assistant, as short as the meeting service takes it. */
export async function assistant(ctx: HostApi): Promise<string> {
  const agents = z.array(z.object({ key: z.string(), name: z.string() })).parse(await ctx.host("agents.directory", {}));
  return agents.find((a) => a.key === "chief-of-staff")?.name.slice(0, 60) ?? "Aiden";
}

/** Goes back into the call that broke off, under the same name and saying nothing new. */
async function rejoin(ctx: HostApi, status: service.Status): Promise<void> {
  const q = ctx.db.query;
  const [row] = (await q("select id, url, name from calls where state = 'live' and phase = 'rejoining'")).rows;
  if (!row || status.state !== "idle") return;
  const [id, url, name] = [String(row.id), String(row.url), String(row.name)];
  await q("update calls set phase = 'joining' where id = $1", [id]);
  if (!(await service.join(ctx, { id, url, name, notice: await introduction(ctx, name), again: true }))) await q("update calls set phase = 'rejoining' where id = $1 and state = 'live' and phase = 'joining'", [id]);
}

const PAGE = "#/agents/m/calls";
const SIGN_IN = `[Sign me in](${PAGE})`;
/** What a person can do about a door that stays shut: the assistant itself never answers a check. */
const DOOR = `Ask the host to let me in, or [open my screen](${PAGE}) and do what Google asks yourself.`;

/** Joins the first call that is due, or makes room for it once the current one is past its end. */
async function join(ctx: HostApi, now: Date, self: string | undefined, status: service.Status | undefined, position: string): Promise<Effect[]> {
  const q = ctx.db.query;
  const out: Effect[] = [];
  await q("update calls set state = 'done', outcome = 'missed' where state = 'due' and ends_at <= $1", [now]);
  const due = await calls(q, "state = 'due' and (manual or starts_at <= $1) order by manual desc, starts_at", [new Date(now.getTime() + LEAD_MS)]);
  const { paused, signedOutTold } = await control(q);
  if (status?.signed_in === true && signedOutTold) await q("update control set signed_out_told = false");
  for (const call of due) {
    const fresh = !call.manual && now.getTime() - call.starts_at.getTime() <= GRACE_MS;
    const held = call.queued_at !== null && now.getTime() - call.queued_at.getTime() <= GRACE_MS;
    if (!fresh && !held) {
      await q("update calls set state = 'done', outcome = 'missed' where id = $1", [call.id]);
      continue;
    }
    const current = await live(q);
    if (current) {
      // One call at a time: the one Aiden is in runs over until another is due.
      await q("update calls set queued_at = $2 where id = $1", [call.id, now]);
      if (paused && !call.manual) return out;
      if (current.ends_at > now) {
        if (call.queued_at === null) out.push({ position, kind: "notify", notice: { kind: "alert", text: `I'm still in "${current.title}", so I'll get to "${call.title}" when it ends.`, dedupe_key: `calls:overlap:${call.id}` } });
      } else if (current.phase !== "leaving") {
        await service.leave(ctx, current.id);
        await q("update calls set phase = 'leaving' where id = $1", [current.id]);
      }
      return out;
    }
    if (status?.signed_in === false) {
      if (!signedOutTold) {
        await q("update control set signed_out_told = true");
        out.push({ position, kind: "notify", notice: { kind: "alert", text: `My Google account is signed out, so I can't join "${call.title}". ${SIGN_IN}`, dedupe_key: "calls:signed-out" } });
      }
      return out;
    }
    if ((paused && !call.manual) || !status) continue;
    let url = call.url;
    if (call.event_id) {
      const e = await reread(ctx, self, call.event_id);
      if (e === "unknown") return out;
      // Moved, cancelled or uninvited since it was listed: a moved one is owed again at its new time.
      if (!call.manual && (e === "gone" || e.start.getTime() !== call.starts_at.getTime() || !isComing(e, await answerFor(q, e.id, e.series)))) {
        await q("delete from calls where id = $1", [call.id]);
        continue;
      }
      if (e !== "gone") {
        url = e.url;
        await q("update calls set url = $2, event = $3 where id = $1", [call.id, url, JSON.stringify(e.event)]);
      }
    }
    const name = await assistant(ctx);
    const notice = await introduction(ctx, name);
    // Recorded before asking, so a lost answer can never lead to asking twice.
    const mine = await q("update calls set state = 'live', phase = 'joining', missing_since = null, name = $2, muted = false, people = null where id = $1 and state = 'due'", [call.id, name]);
    // Kept out of it meanwhile, from the page.
    if (!mine.rowCount) return out;
    if (!(await service.join(ctx, { id: call.id, url, notice, name }))) await q("update calls set state = 'due', phase = null where id = $1 and state = 'live'", [call.id]);
    return out;
  }
  return out;
}

const brokeOff = ({ title, joined_at }: Call) => (joined_at ? `My call "${title}" broke off and I couldn't get back in. The notes stop there.` : `I couldn't join "${title}": my browser failed.`);
const SAID: Record<string, (c: Call) => string> = {
  refused: (c) => `I couldn't join "${c.title}": Google Meet turned me away. ${DOOR}`,
  not_admitted: (c) => `I couldn't join "${c.title}": nobody let me in. Ask the host to, then send me in again.`,
  bot_check: (c) => `I couldn't join "${c.title}": Google wants a person to do a check first. ${DOOR}`,
  signed_out: (c) => `Google signed me out, so I'm not in "${c.title}"${c.joined_at ? " any more" : ""}. ${SIGN_IN}`,
  removed: (c) => `I was removed from "${c.title}". The notes stop there.`,
  unheard: (c) => `I left "${c.title}": I couldn't write in its chat or speak, so I couldn't say who I am or answer.`,
  page_changed: (c) => `I couldn't join "${c.title}": Google Meet showed me something I don't understand. ${DOOR}`,
  lost: brokeOff,
  broke: brokeOff,
  crashed: brokeOff,
};

/** A whole meeting's words, well inside what one event carries. */
const TRANSCRIPT_MAX = 1_000_000;

async function transcript(ctx: HostApi, id: string): Promise<string> {
  const { rows } = await ctx.db.query("select person, chat, text from lines where call_id = $1 order by seq", [id]);
  return rows.map((r) => `${String(r.person)}${r.chat ? " (in chat)" : ""}: ${String(r.text).replace(/\s+/g, " ")}`).join("\n").slice(0, TRANSCRIPT_MAX);
}

/** What this pass owes the owner and Meeting notes about calls that are over. A replayed position answers the same. */
async function report(ctx: HostApi, position: string, now: Date): Promise<Effect[]> {
  const q = ctx.db.query;
  const out: Effect[] = [];
  await q("update calls set ended_at = $1 where state = 'done' and ended_at is null", [now]);
  const { paused } = await control(q);
  const told = await calls(q, "state = 'done' and (told is null or told = $1) and outcome = any($2::text[])", [position, Object.keys(SAID)]);
  for (const c of told) {
    const said = SAID[c.outcome ?? ""];
    if (!said) continue;
    await q("update calls set told = $2 where id = $1", [c.id, position]);
    const next = !REFUSED.has(c.outcome ?? "") ? "" : paused ? " That's twice in a row, so I've stopped joining until you resume me on the Calls page." : " I'll try again next time.";
    // Signed out stays one message however many calls it costs, until the owner signs in again.
    if (c.outcome === "signed_out") await q("update control set signed_out_told = true");
    const key = c.outcome === "signed_out" ? "calls:signed-out" : `calls:${c.id}:${c.outcome}`;
    out.push({ position, kind: "notify", notice: { kind: "alert", text: `${said(c)}${next}`, dedupe_key: key } });
  }
  // The questions a call left open in the owner's chat close with it.
  await closeCards(ctx, "call_id in (select id from calls where state = 'done')");
  const over = await calls(q, "state = 'done' and (handed is null or handed = $1) and exists (select 1 from lines l where l.call_id = calls.id)", [position]);
  for (const c of over) {
    await q("update calls set handed = $2 where id = $1", [c.id, position]);
    // The one message after a call, when something is left for the owner: the notes are on the Calls page.
    if (c.questions.length) {
      const text = `Not answered in "${c.title}":\n${c.questions.map((x) => `- ${x}`).join("\n")}`.slice(0, 4_000);
      out.push({ position, kind: "notify", notice: { kind: "report", text, dedupe_key: `calls:questions:${c.id}:${position}` } });
    }
    out.push({
      position,
      kind: "emit",
      event: "calls.ended",
      body: { call: c.id, title: c.title, url: c.url, start: c.starts_at.toISOString(), ended: (c.ended_at ?? now).toISOString(), ...(c.event ? { event: c.event } : {}), text: await transcript(ctx, c.id) },
    });
  }
  return out;
}

/** A nudge may carry one thing to do; `ref`, `key` and the rest come with how something ended. */
const Body = z.object({ change: Change.optional(), act: Act.optional(), ref: z.string().optional(), key: z.string().optional(), outcome: z.string().optional(), option: z.string().optional(), why: z.string().optional() }).loose().catch({});
const Due = z.object({ events: z.array(z.object({ position: z.string(), kind: z.string(), body: Body })) });

/** What the owner asked for and did not happen is said once; Aiden still goes where the owner said, by the link. */
const NOT_DONE: Record<string, string> = {
  add: "I couldn't add myself to that event as a guest, so I'll join by the link: let me in when I ask.",
  remove: "I couldn't take myself off that event's guest list. I still won't join it.",
  tell: "I couldn't say that in the call.",
  try: "I couldn't put a test call on your calendar. Paste a Meet link on the Calls page instead.",
};

type Ev = z.output<typeof Due>["events"][number];

const notDone = (e: Ev, ref: string): Effect | undefined => {
  const text = NOT_DONE[ref.split(":")[0] ?? ""];
  return text === undefined ? undefined : { position: e.position, kind: "notify", notice: { kind: "alert", text, dedupe_key: `calls:not-done:${ref}` } };
};
const sayIt = (e: Ev, a: { text: string; typed: boolean; call: string; ref: string }): Effect =>
  ({ position: e.position, kind: "call", connection: "calls", tool: "calls_say", args: { text: a.text, typed: a.typed, call: a.call, ref: a.ref }, ref: a.ref });

/** What one event asks of this pass: a change to the calendar, words for the call, or a look-up for it. */
async function wanted(ctx: HostApi, e: Ev): Promise<Effect | undefined> {
  const { change, act } = e.body;
  if (change) {
    const what = change.tool === "calendar_create_call" ? "try" : change.args.present ? "add" : "remove";
    return { position: e.position, kind: "call", connection: "google_workspace", ...change, ref: `${what}:${e.position}` };
  }
  if (act?.kind === "say") {
    if (!act.confirm) return sayIt(e, act);
    try {
      const key = await cardKey(ctx.db.query, { kind: "tell", call: act.call, about: act.ref, words: act.text, typed: act.typed });
      await ctx.host("owner.question", { key, text: "Say this in the call?", quote: act.text, options: [SHARE, "Don't share"], seconds: TAP_S });
      return undefined;
    } catch (err) {
      console.error(`calls: the owner could not be asked: ${err instanceof Error ? err.message : String(err)}`);
      return notDone(e, act.ref);
    }
  }
  if (act?.kind === "owner") return { position: e.position, kind: "notify", notice: { kind: "report", text: `From the call you're in:\n\n${act.text}`, dedupe_key: `calls:${act.ref}` } };
  return act && lookUp(e.position, act);
}

/** How a call this module asked for ended. */
function ended(e: Ev): Effect | undefined {
  const { ref = "", outcome, why } = e.body;
  if (outcome === "delivered") return void waiting(ref)?.done();
  waiting(ref)?.failed(why ?? "it did not get there");
  return notDone(e, ref);
}

/** The owner's answer to a question, or its deadline. `join`: it says which calls to join. */
async function answered(ctx: HostApi, e: Ev): Promise<{ join: boolean; effect?: Effect }> {
  const { key = "", option } = e.body;
  const card = await cardOf(ctx.db.query, key);
  if (card?.kind === "join" && option) await decide(ctx.db.query, card.about, option === JOIN);
  else if (card?.kind === "tell" && card.call && card.words && option === SHARE) return { join: false, effect: sayIt(e, { text: card.words, typed: card.typed, call: card.call, ref: card.about }) };
  else if (card) tapped(card, option);
  return { join: card?.kind === "join" };
}

export async function onDue(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const { events } = Due.parse(input);
  // A nudge from the page or the listener is an event delivery, kept to the database: it only asks for the pass.
  if (events.every((e) => e.kind === "calls.asked")) return events.map((e) => ({ position: e.position, kind: "emit" as const, event: "calls.due", body: e.body }));
  const out: (Effect | undefined)[] = [];
  // What someone in the call is waiting for doesn't wait for the calendar.
  let last: Ev | undefined;
  for (const e of events) {
    if (e.kind === "call.outcome") {
      out.push(ended(e));
      // The test call asked for is on the calendar now, and starts at once, or could not be made.
      if (e.body.ref?.startsWith("try:")) {
        await ctx.db.query("update control set try_at = null");
        last = e;
      }
    } else if (e.kind === "question.outcome") {
      const { join, effect } = await answered(ctx, e);
      out.push(effect);
      if (join) last = e;
    } else {
      out.push(await wanted(ctx, e));
      if (!e.body.act) last = e;
    }
  }
  const effects = out.filter((x) => x !== undefined);
  return last ? [...effects, ...(await pass(ctx, last))] : effects;
}

async function pass(ctx: HostApi, { position }: Ev): Promise<Effect[]> {
  const now = new Date();
  const status = await service.status(ctx);
  // Another account may have signed in, whose address Google did not name.
  if (status) await ctx.db.query("update control set address = $1", [status.address ?? null]);
  const self = await address(ctx);
  await ctx.db.query("update calls set starts_at = $1, ends_at = $2, queued_at = $1 where manual and state = 'due' and queued_at is null", [now, new Date(now.getTime() + PASTED_MS)]);
  if (status) {
    await reconcile(ctx, now, status);
    await rejoin(ctx, status);
  }
  await sync(ctx, now, self);
  const joins = await join(ctx, now, self, status, position);
  return [...joins, ...(await report(ctx, position, now))];
}

/** A pasted link, asked for by hand: the next pass stamps it with its own clock and joins it. */
export async function ask(ctx: HostApi, link: string): Promise<"asked" | "busy" | "not_meet"> {
  const url = meetUrl(link);
  if (!url) return "not_meet";
  return ctx.db.tx(async ({ query: q }) => {
    // One request at a time: the newest replaces the one still waiting.
    await q("select 1 from control for update");
    if (await live(q)) return "busy";
    await q("delete from calls where state = 'due' and event_id is null");
    await q("update calls set state = 'done', outcome = 'left' where state = 'due' and manual");
    await q("insert into calls (url, title, starts_at, ends_at, manual) values ($1, $2, now(), now(), true)", [url, `Meet call ${url.slice(url.lastIndexOf("/") + 1)}`]);
    return "asked";
  });
}
