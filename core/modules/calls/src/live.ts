import { randomUUID } from "node:crypto";
import { readSetting, z, type HostApi } from "@aidenhq/core-sdk";
import { answering, type Ports } from "./answer/index.ts";
import { shown } from "./answer/words.ts";
import { idOf, type Person as Other } from "./answer/presence.ts";
import type { Event } from "./answer/question.ts";
import { Person } from "./contract.ts";
import * as service from "./service.ts";
import { cardKey, closeCards, control, finish, live, type Card } from "./store.ts";

// The call the assistant is in now, and its part in it (answer/): what is heard goes in, and what it decides goes out through the
// kernel. Held in memory by the worker that listens, so a restart forgets what was being answered and shares nothing it held.

/** Whose memory an answer may draw on, and whose chat the owner is asked in. */
const LEAD = "chief-of-staff";
const TICK_MS = 500;
/** The newest lines an answer may need; the model call cuts them to what fits. */
const LINES = 600;
const HERE = "Yes, that's me";
const NOT_HERE = "No";
export const SHARE = "Share in call";
export const TAP_S = 120;
const DAY_S = 86_400;
const TITLE_BYTES = 200;

/** What the work pass does for the call, since a module's writes and tasks are that pass's effects. `ref` names who waits for it. */
export const Act = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("say"), ref: z.string(), call: z.string(), text: z.string(), typed: z.boolean(), /** Only once the owner has seen the words and says so. */ confirm: z.boolean().optional() }),
  z.object({ kind: z.literal("owner"), ref: z.string(), text: z.string() }),
  z.object({ kind: z.literal("look_up"), ref: z.string(), question: z.string(), what: z.string(), status: z.boolean().default(false) }),
]);
export type Act = z.output<typeof Act>;

type Waiting = { done(text?: string): void; failed(why: string): void };
type Live = { call: string; hear(e: Event): void; waiting: Map<string, Waiting>; stop(): void; /** Whether the call's chat takes its messages, as far as it knows. */ chat: boolean; /** The others who are there. */ others: Set<string> };
let current: Live | undefined;

/** Its part in the call, begun with the first thing heard there; undefined once the call is over. */
export async function inCall(ctx: HostApi, call: string): Promise<Live | undefined> {
  if (current?.call === call) return current;
  current?.stop();
  const row = (await ctx.db.query("select name, people, pair, title, url from calls where id::text = $1 and state = 'live'", [call])).rows[0];
  if (!row) return undefined;
  const owner = await readSetting(ctx, "owner_name");
  const waiting: Live["waiting"] = new Map();
  const hear = answering({ assistant: String(row.name), owner: typeof owner === "string" ? owner : "" }, ports(ctx, { id: call, title: String(row.title), url: String(row.url) }, waiting), (await control(ctx.db.query)).ownerPhoto ?? undefined);
  hear({ kind: "people", people: z.array(Person).nullable().catch(null).parse(row.people), pair: row.pair === true });
  const timer = setInterval(() => hear({ kind: "tick" }), TICK_MS);
  const stop = () => {
    clearInterval(timer);
    for (const w of waiting.values()) w.failed("the call is over");
    current = undefined;
  };
  return (current = { call, hear, waiting, stop, chat: true, others: new Set() });
}

/** The call is over, or (with no `call`) nobody listens to it any more. */
export function callOver(call?: string): void {
  if (call === undefined || current?.call === call) current?.stop();
}

/** Somebody came in: a chat that took nothing before may take messages now. */
export function company(call: string, people: Other[]): void {
  if (current?.call !== call) return;
  const now = new Set(people.map(idOf));
  for (const id of now) if (!current.others.has(id)) current.chat = true;
  current.others = now;
}

/** The call's chat turned a message of its down: until somebody else comes in it speaks instead. */
export function chatGone(call: string): void {
  if (current?.call === call) current.chat = false;
}
export const chatWorks = (call: string): boolean => current?.call !== call || current.chat;

/** The owner's tap on a question about this call, or its deadline (no `option`). */
export function tapped({ call, kind, about: id }: Card, option: string | undefined): void {
  if (current?.call !== call) return;
  if (kind === "share") current.hear({ kind: "share", id, yes: option === SHARE });
  else if (kind === "here" && option !== undefined) current.hear({ kind: option === HERE ? "here" : "not_here", id });
}

/** Who waits for `ref`; with none given, whether anybody waits at all. */
export const waiting = (ref: string): Waiting | undefined => current?.waiting.get(ref);
export const anyWaiting = (): boolean => (current?.waiting.size ?? 0) > 0;

function ports(ctx: HostApi, { id: call, title, url }: { id: string; title: string; url: string }, waiting: Live["waiting"]): Ports {
  const q = ctx.db.query;
  /** Has the work pass do it, and waits for how it ended. */
  async function done(a: Act): Promise<string | undefined> {
    const end = Promise.withResolvers<string | undefined>();
    waiting.set(a.ref, { done: end.resolve, failed: (why) => end.reject(new Error(why)) });
    try {
      await act(a);
      return await end.promise;
    } finally {
      waiting.delete(a.ref);
    }
  }
  const act = (a: Act) => ctx.events.append({ kind: "calls.asked", sourceId: `act:${a.ref}`, body: { act: a } });
  /** Asks in the owner's own chat; the question closes when the call ends. */
  const ask = async (kind: "here" | "share", about: string, o: { text: string; quote?: string; options: string[]; seconds: number }) =>
    void (await ctx.host("owner.question", { key: await cardKey(q, { call, kind, about }), ...o }));
  return {
    now: () => Date.now(),
    lines: async () =>
      (await q("select person, text from (select person, text, seq from lines where call_id::text = $1 order by seq desc limit $2) l order by seq", [call, LINES])).rows.map((r) => ({ person: String(r.person), text: String(r.text) })),
    model: async ({ memory, ...asked }) => {
      const r = await ctx.host("model.answer", { ...asked, ...(memory ? { memory: LEAD } : {}) });
      if ("refused" in r) throw new Error(`the model gave no answer (${String(r.refused)}): ${String(r.why)}`);
      return r.answer;
    },
    lookUp: ({ question, what, status }) => done({ kind: "look_up", ref: `look:${randomUUID()}`, question, what, status }),
    remember: async (photo) => void (await q("update control set owner_photo = $1", [photo])),
    chat: () => chatWorks(call),
    toOwner: async (text) => void (await act({ kind: "owner", ref: `own:${randomUUID()}`, text })),
    // One that left because of it says so itself.
    deaf: async () => {
      if ((await live(q))?.id === call) await act({ kind: "owner", ref: `deaf:${call}`, text: "I can't hear the call, and I couldn't say so there." });
    },
    say: async (text, typed) => void (await done({ kind: "say", ref: `say:${randomUUID()}`, call, text, typed })),
    askHere: ({ id, lasts }) => ask("here", id, { text: `Are you on “${shown(title, TITLE_BYTES)}” now? Someone with your name is.\n${url}`, options: [HERE, NOT_HERE], seconds: lasts ? DAY_S : TAP_S }),
    askShare: ({ id, words }) => ask("share", id, { text: "Share this in the call?", quote: words, options: [SHARE, "Don't share"], seconds: TAP_S }),
    withdrawShare: (id) => closeCards(ctx, "call_id::text = $1 and kind = 'share' and about = $2", [call, id]),
    noteQuestion: async ({ person, question }) => void (await q("update calls set questions = questions || jsonb_build_array($2::text) where id::text = $1", [call, `${person}: ${question}`])),
    leave: async () => {
      await finish(q, call, "asked_to_leave");
      await service.leave(ctx, call);
    },
  };
}
