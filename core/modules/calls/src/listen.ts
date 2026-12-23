import { randomUUID } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import type { Event } from "./answer/question.ts";
import { callOver, inCall } from "./live.ts";
import * as service from "./service.ts";
import { control, finish, live, type Query } from "./store.ts";

// The source's held connection: long-polls the service's events, keeps the final caption and chat lines of the call, follows its
// state, hands what is heard to the assistant's part in the call, and wakes the work pass when a call ends. A service that started
// again (a new `boot`) lost the call it was in.

const WAIT_S = 25;
const LINE_MAX = 4_000;
/** The wait before asking a service that did not answer again: it restarts, and its credential is made as the add-on is switched on. */
const RETRY_MS = 2_000;

type Line = Extract<service.Event, { type: "caption" | "chat" }>;
type State = Extract<service.Event, { type: "state" }>;
const keyOf = (e: Line) => (e.type === "caption" ? `caption:${e.line}` : `chat:${e.message}`);

const heard = (e: Exclude<service.Event, State>): Event => {
  if (e.type === "people") return { kind: "people", people: e.people };
  if (e.type === "caption" && !e.final) return { kind: "talking", person: e.person };
  return { kind: "line", key: keyOf(e), person: e.person, text: e.text, typed: e.type === "chat" };
};

/** One finished line said or typed in a call, kept unless notes are paused. */
const keep = (q: Query, e: Line) =>
  q(
    `insert into lines (call_id, key, person, chat, text) select id, $2, $3, $4, $5 from calls where id::text = $1 and not muted
     on conflict (call_id, key) do update set person = excluded.person, text = excluded.text`,
    [e.call, keyOf(e), e.person.name, e.type === "chat", e.text.slice(0, LINE_MAX)],
  );

const ends = (e: State): boolean => e.reason !== undefined || e.state === "idle";

async function moved(q: Query, call: string, e: State): Promise<void> {
  if (ends(e)) return void (await finish(q, call, e.reason ?? "ended"));
  await q("update calls set phase = $2 where id::text = $1 and state = 'live'", [call, e.state]);
  if (e.state === "in_call") {
    await q("update calls set joined_at = coalesce(joined_at, now()) where id::text = $1", [call]);
    await q("update control set refusals = 0");
  }
}

async function poll(ctx: HostApi): Promise<void> {
  const at = await control(ctx.db.query);
  let got = await service.events(ctx, at.after, WAIT_S);
  const restarted = at.boot !== null && got.boot !== at.boot;
  // The new start numbers its events from the beginning. A call it names, or says it is in, was asked of it since; any other was lost.
  if (restarted) got = await service.events(ctx, 0, 0);
  const still = new Set(restarted ? [(await service.status(ctx))?.call?.id, ...got.events.map((e) => e.call)] : []);
  const over = await ctx.db.tx(async ({ query: q }) => {
    const current = restarted ? await live(q) : undefined;
    const lost = current && !still.has(current.id) ? current.id : undefined;
    if (lost) await finish(q, lost, "broke");
    for (const e of got.events) {
      if (!e.call) continue;
      if (e.type === "state") await moved(q, e.call, e);
      else if (e.type === "people") await q("update calls set people = $2 where id::text = $1 and state = 'live'", [e.call, e.people === null ? null : JSON.stringify(e.people)]);
      else if (e.type === "chat" || e.final) await keep(q, e);
    }
    await q("update control set boot = $1, after = $2", [got.boot, got.next]);
    return [lost, ...got.events.map((e) => (e.type === "state" && ends(e) ? e.call : undefined))].filter((id) => id !== undefined);
  });
  for (const e of got.events) if (e.call && e.type !== "state") (await inCall(ctx, e.call))?.hear(heard(e));
  for (const call of over) callOver(call);
  if (over.length) await ctx.events.append({ kind: "calls.asked", sourceId: `ended:${randomUUID()}`, body: {} });
}

export async function listen(ctx: HostApi): Promise<void> {
  const { signal } = ctx.call;
  // What is said in the call goes out under this listening call, so it ends with it.
  signal.addEventListener("abort", () => callOver(), { once: true });
  while (!signal.aborted) {
    try {
      await poll(ctx);
    } catch (err) {
      if (signal.aborted) return;
      console.error(`calls: the meeting service's events could not be read: ${err instanceof Error ? err.message : String(err)}`);
      await new Promise<void>((done) => {
        const timer = setTimeout(done, RETRY_MS);
        signal.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
      });
    }
  }
}
