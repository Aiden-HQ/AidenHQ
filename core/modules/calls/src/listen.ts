import { randomUUID } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import * as service from "./service.ts";
import { control, finish, type Query } from "./store.ts";

// The source's held connection: long-polls the service's events, keeps the final caption and chat lines of the call, follows its
// state, and wakes the work pass when a call ends. A service that started again (a new `boot`) lost the call it was in.

const WAIT_S = 25;
const LINE_MAX = 4_000;
/** The wait before asking a service that did not answer again: it restarts, and its credential is made as the add-on is switched on. */
const RETRY_MS = 2_000;

type Said = Extract<service.Event, { type: "caption" | "chat" }>;
/**
 * What happens in a call as it is heard, for whoever answers in it: a finished line (`key` as stored), someone still talking
 * (not stored), and who is there now (null: unknown, never "still there"). Passed on whether or not notes are paused.
 */
export type Live =
  | { kind: "line"; key: string; person: service.Person; text: string; typed: boolean }
  | { kind: "talking"; person: service.Person }
  | { kind: "people"; people: service.Person[] | null };
type Hear = (call: string, event: Live) => void;
type Reply = { call: string; key: string; text: string };

/** "<name>, pause notes" or "resume notes", said or typed. */
function command(name: string, text: string): "pause" | "resume" | undefined {
  const said = new RegExp(`^\\W*(?:(?:hey|ok|okay)\\W+)?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\W+(pause|resume)(?:\\W+the)?\\W+notes\\b`, "i").exec(text)?.[1];
  return said?.toLowerCase() === "pause" ? "pause" : said ? "resume" : undefined;
}

const keyOf = (e: Said) => (e.type === "caption" ? `caption:${e.line}` : `chat:${e.message}`);

const live = (e: Exclude<service.Event, { type: "state" }>): Live => {
  if (e.type === "people") return { kind: "people", people: e.people };
  if (e.type === "caption" && !e.final) return { kind: "talking", person: e.person };
  return { kind: "line", key: keyOf(e), person: e.person, text: e.text, typed: e.type === "chat" };
};

/** One finished line said or typed in a call, kept unless notes are paused. */
async function heard(q: Query, e: Said): Promise<Reply | undefined> {
  if (e.type === "caption" && !e.final) return;
  const key = keyOf(e);
  const call = (await q("select name, muted from calls where id::text = $1", [e.call])).rows[0];
  if (!call) return;
  const name = typeof call.name === "string" ? call.name : "Aiden";
  const asked = command(name, e.text);
  if (asked) {
    await q("update calls set muted = $2 where id::text = $1", [e.call, asked === "pause"]);
    return { call: e.call, key: `notes:${key}`, text: asked === "pause" ? `Notes are paused. Say "${name}, resume notes" when you want them again.` : "I'm taking notes again." };
  }
  if (call.muted === true) return;
  await q(
    `insert into lines (call_id, key, person, ref, chat, text) select id, $2, $3, $4, $5, $6 from calls where id::text = $1
     on conflict (call_id, key) do update set person = excluded.person, ref = excluded.ref, text = excluded.text`,
    [e.call, key, e.person.name.slice(0, 200), e.person.ref?.slice(0, 300) ?? null, e.type === "chat", e.text.slice(0, LINE_MAX)],
  );
}

/** A state of the call Aiden is in; true when it ended. */
async function moved(q: Query, e: Extract<service.Event, { type: "state" }>): Promise<boolean> {
  if (e.reason !== undefined || e.state === "idle") return finish(q, e.call, e.reason ?? "ended");
  await q("update calls set phase = $2 where id::text = $1 and state = 'live'", [e.call, e.state]);
  if (e.state === "in_call") {
    await q("update calls set joined_at = coalesce(joined_at, now()) where id::text = $1", [e.call]);
    await q("update control set refusals = 0");
  }
  return false;
}

async function poll(ctx: HostApi, hear: Hear | undefined): Promise<void> {
  const at = await control(ctx.db.query);
  let got = await service.events(ctx, at.after, WAIT_S);
  const restarted = at.boot !== null && got.boot !== at.boot;
  // The new start numbers its events from the beginning. A call it names, or says it is in, was asked of it since; any other was lost.
  if (restarted) got = await service.events(ctx, 0, 0);
  const still = new Set(restarted ? [(await service.status(ctx))?.call?.id, ...got.events.map((e) => e.call)] : []);
  const replies: Reply[] = [];
  const ended = await ctx.db.tx(async ({ query: q }) => {
    let any = false;
    replies.length = 0;
    if (restarted) {
      await q("update calls set people = null where state = 'live'");
      for (const r of (await q("select id::text as id from calls where state = 'live'")).rows) if (!still.has(String(r.id))) any = (await finish(q, String(r.id), "broke")) || any;
    }
    for (const e of got.events) {
      if (e.type === "state") any = (await moved(q, e)) || any;
      else if (e.type === "people") await q("update calls set people = $2 where id::text = $1 and state = 'live'", [e.call, e.people === null ? null : JSON.stringify(e.people)]);
      else {
        const reply = await heard(q, e);
        if (reply) replies.push(reply);
      }
    }
    await q("update control set boot = $1, after = $2", [got.boot, got.next]);
    return any;
  });
  if (hear) for (const e of got.events) if (e.type !== "state") hear(e.call, live(e));
  // The words are kept or not already; a chat that can't be written to changes nothing.
  for (const r of replies) await service.chat(ctx, r.call, r.key, r.text).catch(() => undefined);
  if (ended) await ctx.events.append({ kind: "calls.asked", sourceId: `ended:${randomUUID()}`, body: {} });
}

/** `hear`: where the call is handed on as it happens, to whoever answers in it. */
export async function listen(ctx: HostApi, hear?: Hear): Promise<void> {
  const { signal } = ctx.call;
  while (!signal.aborted) {
    try {
      await poll(ctx, hear);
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
