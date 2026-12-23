import { randomUUID } from "node:crypto";
import { z, type HostApi } from "@aidenhq/core-sdk";
import { spelled } from "./answer/address.ts";
import { notesAsk } from "./answer/notes.ts";
import { idOf } from "./answer/presence.ts";
import { NAMED_MS, type Event } from "./answer/question.ts";
import { Person } from "./contract.ts";
import { callOver, chatGone, company, inCall } from "./live.ts";
import { introduce, prepare } from "./say.ts";
import * as service from "./service.ts";
import { control, finish, goBack, live, type Query } from "./store.ts";
import { unstick } from "./unstick.ts";

// The source's held connection: long-polls the service's events, keeps the final caption and chat lines of the call, follows its
// state, hands what is heard to the assistant's part in the call, and wakes the work pass when a call ends or broke off. A service that
// started again (a new `boot`) lost the call it was in.

const WAIT_S = 25;
const LINE_MAX = 4_000;
/** The wait before asking a service that did not answer again: it restarts, and its credential is made as the add-on is switched on. */
const RETRY_MS = 2_000;

type Line = Extract<service.Event, { type: "caption" | "chat" }>;
type State = Extract<service.Event, { type: "state" }>;
const keyOf = (e: Line) => (e.type === "caption" ? `caption:${e.line}` : `chat:${e.message}`);

/** One finished line said or typed in a call, on the record unless notes are paused. */
const keep = (q: Query, e: Line, text: string) =>
  q(
    `insert into lines (call_id, key, person, chat, text) select id, $2, $3, $4, $5 from calls where id::text = $1 and not muted
     on conflict (call_id, key) do update set person = excluded.person, text = excluded.text`,
    [e.call, keyOf(e), e.person.name, e.type === "chat", text.slice(0, LINE_MAX)],
  );

/** When each person last said the assistant's name alone: their next line may be what they want of it. */
const bare = new Map<string, number>();

/** Keeps a finished line, in the order said, with a pause or resume of the notes taking effect right there. Answers it as it is heard. */
async function finished(q: Query, e: Line): Promise<Event | undefined> {
  const row = (await q("select name, muted, people from calls where id::text = $1 and state = 'live' for update", [e.call])).rows[0];
  if (!row) return undefined;
  const who = `${e.call}|${e.type}|${idOf(e.person)}`;
  const others = (z.array(Person).nullable().catch(null).parse(row.people) ?? []).filter((p) => idOf(p) !== idOf(e.person)).map((p) => p.name);
  // Only what was heard can be misheard: a typed name is the one meant.
  const text = e.type === "caption" ? spelled(e.text, String(row.name), others) : e.text;
  const ask = notesAsk(text, String(row.name), others, Date.now() - (bare.get(who) ?? 0) < NAMED_MS);
  bare.delete(who);
  if (ask === "name") {
    for (const [old, at] of bare) if (Date.now() - at >= NAMED_MS) bare.delete(old);
    bare.set(who, Date.now());
  }
  const line = { kind: "line" as const, key: keyOf(e), person: e.person, text, typed: e.type === "chat" };
  const mute = (muted: boolean) => q("update calls set muted = $2 where id::text = $1", [e.call, muted]);
  if (ask === undefined || ask === "name") {
    await keep(q, e, text);
    return { ...line, ...(row.muted === true ? { off: true as const } : {}) };
  }
  if (ask.on) await mute(false);
  await keep(q, e, ask.kept);
  if (!ask.on) await mute(true);
  return { ...line, notes: ask.on };
}

const ends = (e: State): boolean => e.reason !== undefined || e.state === "idle";

/** The connection or the browser failed, which says nothing about the call itself. */
const DROPPED = new Set(["lost", "crashed"]);

async function moved(q: Query, call: string, e: State): Promise<void> {
  if (ends(e)) {
    const why = e.reason ?? "ended";
    if (!DROPPED.has(why) || !(await goBack(q, call))) await finish(q, call, why);
    return;
  }
  await q("update calls set phase = $2 where id::text = $1 and state = 'live'", [call, e.state]);
  if (e.state === "in_call") {
    await q("update calls set joined_at = coalesce(joined_at, now()) where id::text = $1", [call]);
    await q("update control set refusals = 0");
  }
}

/** The call this listener introduces the assistant in. Read from the call's row, so a new listener takes it up again. */
let introducing: string | undefined;

async function introduceNow(ctx: HostApi): Promise<void> {
  const call = await live(ctx.db.query);
  if (call?.phase !== "introducing" || introducing === call.id) return;
  await inCall(ctx, call.id);
  introducing = call.id;
  chatGone(call.id);
  void introduce(ctx, call.id).catch(failed("the introduction was not said"));
}

async function poll(ctx: HostApi): Promise<void> {
  await introduceNow(ctx);
  const at = await control(ctx.db.query);
  let got = await service.events(ctx, at.after, WAIT_S);
  const restarted = at.boot !== null && got.boot !== at.boot;
  // The new start numbers its events from the beginning. A call it names, or says it is in, was asked of it since; any other was lost.
  if (restarted) got = await service.events(ctx, 0, 0);
  const still = new Set(restarted ? [(await service.status(ctx))?.call?.id, ...got.events.map((e) => e.call)] : []);
  const heard: { call: string; event: Event }[] = [];
  const over = await ctx.db.tx(async ({ query: q }) => {
    heard.length = 0;
    const current = restarted ? await live(q) : undefined;
    const lost = current && !still.has(current.id) ? current.id : undefined;
    if (lost && !(await goBack(q, lost))) await finish(q, lost, "broke");
    for (const e of got.events) {
      if (!e.call) continue;
      if (e.type === "state") await moved(q, e.call, e);
      else if (e.type === "people") {
        await q("update calls set people = $2, pair = $3 where id::text = $1 and state = 'live'", [e.call, e.people === null ? null : JSON.stringify(e.people), e.pair]);
        heard.push({ call: e.call, event: { kind: "people", people: e.people, pair: e.pair } });
      } else if (e.type === "deaf") heard.push({ call: e.call, event: { kind: "deaf" } });
      else if (e.type === "caption" && !e.final) heard.push({ call: e.call, event: { kind: "talking", person: e.person } });
      else if (e.type !== "stuck") {
        const event = await finished(q, e);
        if (event) heard.push({ call: e.call, event });
      }
    }
    await q("update control set boot = $1, after = $2", [got.boot, got.next]);
    return [lost, ...got.events.map((e) => (e.type === "state" && ends(e) ? e.call : undefined))].filter((id) => id !== undefined);
  });
  // While it is still at the door, when nothing else waits for its voice.
  if (got.events.some((e) => e.type === "state" && e.state === "joining")) void prepare(ctx).catch(failed("its usual words were not made ahead"));
  for (const e of got.events) if (e.call && e.type === "stuck") void unstick(ctx, e.call, e).catch(failed("no way past an unknown page"));
  for (const { call, event } of heard) {
    const seat = await inCall(ctx, call);
    if (event.kind === "people") company(call, event.people ?? []);
    seat?.hear(event);
  }
  for (const call of over) {
    // One it goes back to keeps what it was asked; until then nobody is known to be there.
    if ((await live(ctx.db.query))?.id === call) (await inCall(ctx, call))?.hear({ kind: "people", people: null });
    else callOver(call);
  }
  if (over.length) await ctx.events.append({ kind: "calls.asked", sourceId: `ended:${randomUUID()}`, body: {} });
}

const failed = (what: string) => (err: unknown) => console.error(`calls: ${what}: ${err instanceof Error ? err.message : String(err)}`);

export async function listen(ctx: HostApi): Promise<void> {
  const { signal } = ctx.call;
  introducing = undefined;
  // What is said in the call goes out under this listening call, so it ends with it.
  signal.addEventListener("abort", () => callOver(), { once: true });
  while (!signal.aborted) {
    try {
      await poll(ctx);
    } catch (err) {
      if (signal.aborted) return;
      failed("the meeting service's events could not be read")(err);
      await new Promise<void>((done) => {
        const timer = setTimeout(done, RETRY_MS);
        signal.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
      });
    }
  }
}
