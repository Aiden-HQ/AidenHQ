import { randomUUID } from "node:crypto";
import { readSetting, z, type HostApi } from "@aidenhq/core-sdk";
import { answering, type Ports } from "./answer/index.ts";
import type { Event } from "./answer/question.ts";
import { Person } from "./contract.ts";
import * as service from "./service.ts";
import { finish } from "./store.ts";

// The call the assistant is in now, and its part in it (answer/): what is heard goes in, and what it decides goes out through the
// kernel. Held in memory by the worker that listens, so a restart forgets what was being answered and shares nothing it held.

/** Whose memory an answer may draw on, and whose chat the owner is asked in. */
const LEAD = "chief-of-staff";
const TICK_MS = 500;
/** The newest lines an answer may need; the model call cuts them to what fits. */
const LINES = 600;
const HERE = "I'm here";
const SHARE = "Share in call";
const TAP_S = 120;
const DAY_S = 86_400;

/** What the work pass does for the call, since a module's writes and tasks are that pass's effects. `ref` names who waits for it. */
export const Act = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("say"), ref: z.string(), call: z.string(), text: z.string(), typed: z.boolean() }),
  z.object({ kind: z.literal("owner"), ref: z.string(), text: z.string() }),
  z.object({ kind: z.literal("look_up"), ref: z.string(), question: z.string(), what: z.string() }),
]);
export type Act = z.output<typeof Act>;

type Waiting = { done(text?: string): void; failed(why: string): void };
type Live = { call: string; hear(e: Event): void; waiting: Map<string, Waiting>; stop(): void; /** Whether the call's chat takes its messages, as far as it knows. */ chat: boolean };
let current: Live | undefined;

/** Its part in the call, begun with the first thing heard there; undefined once the call is over. */
export async function inCall(ctx: HostApi, call: string): Promise<Live | undefined> {
  if (current?.call === call) return current;
  current?.stop();
  const row = (await ctx.db.query("select name, people from calls where id::text = $1 and state = 'live'", [call])).rows[0];
  if (!row) return undefined;
  const owner = await readSetting(ctx, "owner_name");
  const waiting: Live["waiting"] = new Map();
  const hear = answering({ assistant: String(row.name), owner: typeof owner === "string" ? owner : "" }, ports(ctx, call, waiting));
  hear({ kind: "people", people: z.array(Person).nullable().catch(null).parse(row.people) });
  const timer = setInterval(() => hear({ kind: "tick" }), TICK_MS);
  const stop = () => {
    clearInterval(timer);
    for (const w of waiting.values()) w.failed("the call is over");
    current = undefined;
  };
  const live: Live = { call, hear, waiting, stop, chat: true };
  return (current = live);
}

/** The call is over, or (with no `call`) nobody listens to it any more. */
export function callOver(call?: string): void {
  if (call === undefined || current?.call === call) current?.stop();
}

/** The call's chat turned a message of its down: from now on it speaks instead. */
export function chatGone(call: string): void {
  if (current?.call === call) current.chat = false;
}
export const chatWorks = (call: string): boolean => current?.call !== call || current.chat;

/** The owner's tap on a question about this call, or its deadline (no `option`). */
export function tapped(key: string, option: string | undefined): void {
  const [kind, call, id = ""] = key.split("|");
  const now = current;
  if (!now || now.call !== call) return;
  if (kind === "share") now.hear({ kind: "share", id, yes: option === SHARE });
  else if (option === HERE) now.hear({ kind: "here", id });
}

/** Who waits for `ref`; with none given, whether anybody waits at all. */
export const waiting = (ref: string): Waiting | undefined => current?.waiting.get(ref);
export const anyWaiting = (): boolean => (current?.waiting.size ?? 0) > 0;

function ports(ctx: HostApi, call: string, waiting: Live["waiting"]): Ports {
  const q = ctx.db.query;
  /** Has the work pass do it, and waits for how it ended. */
  async function done(act: Act): Promise<string | undefined> {
    const end = Promise.withResolvers<string | undefined>();
    waiting.set(act.ref, { done: end.resolve, failed: (why) => end.reject(new Error(why)) });
    try {
      await ctx.events.append({ kind: "calls.asked", sourceId: `act:${randomUUID()}`, body: { act } });
      return await end.promise;
    } finally {
      waiting.delete(act.ref);
    }
  }
  /** Asks in the owner's own chat. Its key is kept with the call, so the question closes when the call ends. */
  async function ask(key: string, o: { text: string; quote?: string; options: string[]; seconds: number }): Promise<void> {
    await q("update calls set cards = array_append(cards, $2) where id::text = $1", [call, key]);
    await ctx.host("owner.question", { key, ...o });
  }
  return {
    now: () => Date.now(),
    lines: async () =>
      (await q("select person, text from (select person, text, seq from lines where call_id::text = $1 order by seq desc limit $2) l order by seq", [call, LINES])).rows.map((r) => ({ person: String(r.person), text: String(r.text) })),
    model: async ({ memory, ...asked }) => {
      const r = await ctx.host("model.answer", { ...asked, ...(memory ? { memory: LEAD } : {}) });
      if ("refused" in r) throw new Error(`the model gave no answer (${String(r.refused)}): ${String(r.why)}`);
      return r.answer;
    },
    lookUp: ({ id, question, what }) => done({ kind: "look_up", ref: `look|${call}|${id}`, question, what }),
    chat: () => chatWorks(call),
    toOwner: async (key, text) => void (await ctx.events.append({ kind: "calls.asked", sourceId: `act:${randomUUID()}`, body: { act: { kind: "owner", ref: `own|${call}|${key}`, text } satisfies Act } })),
    say: async (key, text, typed) => void (await done({ kind: "say", ref: `say|${call}|${key}`, call, text, typed })),
    askHere: ({ id, lasts }) => ask(`here|${call}|${id}`, { text: "Are you on this call?", options: [HERE], seconds: lasts ? DAY_S : TAP_S }),
    askShare: ({ id, words }) => ask(`share|${call}|${id}`, { text: "Share this in the call?", quote: words, options: [SHARE, "Don't share"], seconds: TAP_S }),
    withdrawShare: async (id) => void (await ctx.host("owner.withdraw", { key: `share|${call}|${id}` })),
    noteQuestion: async ({ person, question }) => void (await q("update calls set questions = questions || jsonb_build_array($2::text) where id::text = $1", [call, `${person}: ${question}`])),
    notes: async (on, key) => {
      await ctx.db.tx(async ({ query }) => {
        // Waits for lines being kept now (they share-lock the call); then those that came after the request go.
        await query("update calls set muted = $2 where id::text = $1", [call, !on]);
        if (!on) await query("delete from lines where call_id::text = $1 and seq > (select seq from lines where call_id::text = $1 and key = $2)", [call, key]);
      });
    },
    leave: async () => {
      await finish(q, call, "asked_to_leave");
      await service.leave(ctx, call);
    },
  };
}
