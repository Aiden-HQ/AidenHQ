import { randomUUID } from "node:crypto";
import { readSetting, Refused, z, type HostApi } from "@aidenhq/core-sdk";
import { sentences } from "./answer/address.ts";
import { SAY, shown } from "./answer/words.ts";
import { chatGone, chatWorks, waiting, type Act } from "./live.ts";
import * as service from "./service.ts";
import { finish, live } from "./store.ts";

// `calls_say`: the one way words leave for the call. Aloud goes a sentence at a time, each one's speech made while the last is heard; it
// ends when somebody talks, and is typed where the assistant can't speak. The work pass alone uses it: an agent asks with `calls_tell`.

const Words = { text: z.string().trim().min(1).max(2_000).describe("the exact words"), typed: z.boolean().optional().describe("type them in the call's chat instead: for a link, or when the owner asks for it") };
export const Say = z.strictObject({ ...Words, call: z.uuid(), ref: z.string().max(200).optional().describe("who waits to hear whether it was said") });
/** `unconfirmed`: Meet took it and never showed it. It is not sent again, and the notes don't claim it. */
type Said = { said: "aloud" | "in the chat"; stopped?: true; unconfirmed?: true } | { said: "nothing"; why: string };

/** `speech.say` takes 600 characters. */
const PART = /[^]{1,600}(?=\s|$)|[^]{1,600}/g;
/** A long first sentence starts with its opening clause, so the voice is heard while the rest is still being made. */
const OPENING = /^(?=[^]{90})([^]{25,}?[,;:—])\s+([^]+)$/;
function parts(text: string): string[] {
  const [first = "", ...more] = sentences(text);
  const opening = OPENING.exec(first);
  return [...(opening ? opening.slice(1) : [first]), ...more].flatMap((s) => s.match(PART) ?? []).map((s) => s.trim()).filter(Boolean);
}

/** The speech of what it says in every call, made as the call begins: these are said at once. */
const made = new Map<string, string>();
export async function prepare(ctx: HostApi): Promise<void> {
  made.clear();
  const owner = await ownerName(ctx);
  for (const part of [SAY.yes, SAY.check, SAY.still, SAY.tap({ assistant: "", owner })].flatMap(parts)) {
    const wav = await speech(ctx, part);
    if (wav) made.set(part, wav);
  }
}

async function speech(ctx: HostApi, text: string): Promise<string | undefined> {
  const had = made.get(text);
  if (had) return had;
  const r = await ctx.host("speech.say", { text });
  if ("audio_base64" in r) return String(r.audio_base64);
  console.error(`calls: no speech, so it is typed: ${String(r.why)}`);
  return undefined;
}

const SPEED = 1.25;
async function speed(ctx: HostApi): Promise<number> {
  const set = Number(await readSetting(ctx, "calls_speed"));
  return set >= 1 && set <= 2 ? set : SPEED;
}

/** Neither the chat nor its voice reaches the call: it doesn't stay where it can't say what it is or answer. */
async function unheard(ctx: HostApi, call: string): Promise<void> {
  await finish(ctx.db.query, call, "unheard");
  await service.leave(ctx, call);
}

async function type(ctx: HostApi, call: string, key: string, text: string): Promise<Said> {
  const { result, reason } = await service.chat(ctx, call, key, text);
  if (reason === "chat_off" || reason === "refused") chatGone(call);
  if (result === "not_sent") throw new Refused(reason === "chat_off" ? "the host turned the call's chat off" : reason === "refused" ? "the call's chat takes no messages from outside the host's organisation" : "the call's chat did not take it");
  if (result === "unknown") return { said: "in the chat", unconfirmed: true };
  await keep(ctx, call, key, text, true);
  return { said: "in the chat" };
}

/** How often words nobody heard whole are started over. */
const AGAIN = 2;
async function aloud(ctx: HostApi, call: string, key: string, text: string): Promise<Said> {
  const all = parts(text);
  // Worth saying only now: not started over, and not left in the chat.
  const passing = text === SAY.still;
  let said = 0;
  const fast = await speed(ctx);
  let ready = speech(ctx, all[0] ?? "");
  let after: ReturnType<typeof speech> | undefined;
  let stopped = false;
  let voice = true;
  let tries = 0;
  while (said < all.length && !stopped) {
    const wav = await ready;
    if (!wav) {
      voice = false;
      break;
    }
    const next = all[said + 1];
    if (next) (after ??= speech(ctx, next)).catch(() => undefined);
    const { result, reason } = await service.say(ctx, call, `${key}:${said}:${tries}`, wav, said > 0, fast);
    if (result === "not_started") {
      voice = reason !== "muted";
      break;
    }
    // Cut off in its first sentence, it starts over once they are done, and is typed when they never are.
    if (result === "interrupted" && !said) {
      if (!passing && tries++ < AGAIN) continue;
      break;
    }
    if (result === "interrupted") stopped = true;
    else {
      said++;
      if (after) ready = after;
      after = undefined;
    }
  }
  if (said) await keep(ctx, call, `${key}:said`, all.slice(0, said).join(" "), false);
  if (stopped) return { said: "aloud", stopped };
  if (said < all.length && passing) throw new Refused("nobody waited in silence any more, or it can't speak");
  if (said < all.length) {
    try {
      const typed = await type(ctx, call, `${key}:typed`, all.slice(said).join(" "));
      return said ? { ...typed, said: "aloud" } : typed;
    } catch (e) {
      if (!voice && !chatWorks(call)) await unheard(ctx, call);
      throw e;
    }
  }
  return { said: "aloud" };
}

/** Its own words are part of what was said in the call, unless notes are paused. */
const keep = (ctx: HostApi, call: string, key: string, text: string, chat: boolean) =>
  ctx.db.query("insert into lines (call_id, key, person, chat, text) select id, $2, name, $3, $4 from calls where id = $1 and not muted for share on conflict do nothing", [call, `own:${key}`, chat, text]);

async function ownerName(ctx: HostApi): Promise<string> {
  const owner = await readSetting(ctx, "owner_name");
  return typeof owner === "string" ? owner : "";
}

/** What the assistant says of itself as it joins: typed by the service, or said aloud where the chat takes nothing. */
export async function introduction(ctx: HostApi, name: string): Promise<string> {
  const owner = await ownerName(ctx);
  const whose = owner ? `${owner}'s AI assistant` : "an AI assistant";
  return `Hi, I'm ${name}, ${whose}. I'm taking notes. Say my name to ask me something, or "${name}, leave" and I'll go.`;
}

const AGAIN_MS = 2_000;
/** Says it whole, however often it takes: the service hears and reads nothing before that, and gives up after a while. */
export async function introduce(ctx: HostApi, call: string): Promise<void> {
  const { rows } = await ctx.db.query("select name from calls where id::text = $1 and state = 'live'", [call]);
  if (!rows[0]) return;
  const wav = await speech(ctx, await introduction(ctx, String(rows[0].name)));
  if (!wav) return unheard(ctx, call);
  const fast = await speed(ctx);
  for (let n = 0; !ctx.call.signal.aborted; n++) {
    const { result, reason } = await service.say(ctx, call, `intro:${call}:${n}`, wav, false, fast);
    if (result === "spoken" || reason === "not_in_call" || reason === "call_over") return;
    await new Promise((done) => setTimeout(done, AGAIN_MS));
  }
}

// One thing is said at a time.
let turn: Promise<unknown> = Promise.resolve();

export async function say(a: z.output<typeof Say>, ctx: HostApi): Promise<Said> {
  if (ctx.call.ref) throw new Refused("an agent asks for this with calls_tell");
  const mine = turn.then(async (): Promise<Said> => {
    if ((await inIt(ctx)) !== a.call) throw new Refused("the assistant isn't in that call now");
    const key = ctx.call.effectKey ?? ctx.call.id;
    try {
      return await (a.typed ? type(ctx, a.call, key, a.text) : aloud(ctx, a.call, key, a.text));
    } catch (e) {
      // People talking on, or a chat that is closed, is how a call goes and no failure of this one: whoever waits for it knows what to do.
      const waits = a.ref === undefined ? undefined : waiting(a.ref);
      if (!waits || !(e instanceof Refused)) throw e;
      waits.failed(e.message);
      return { said: "nothing", why: e.message };
    }
  });
  turn = mine.catch(() => undefined);
  return mine;
}

/** The call the assistant is in, past the door. */
async function inIt(ctx: HostApi): Promise<string | undefined> {
  const call = await live(ctx.db.query);
  return call?.phase === "in_call" ? call.id : undefined;
}

/** So the question about them fits one phone notification whole. */
const CARD_BYTES = 1_900;
export const Tell = z.strictObject({ ...Words, message: z.uuid().describe("the id of the owner's own message in this chat that asks for it") });

/** From the owner's own chat into the call: only when a message of theirs there, from just now, asks for it. The work pass says it, and in
 * a chat where the call has been read, whose words may steer this, only once the owner has seen the exact words. */
export async function tell(a: z.output<typeof Tell>, ctx: HostApi): Promise<{ saying: true } | { asked: true; note: string }> {
  const words = z.looseObject({ kind: z.string().optional(), why: z.string().optional() }).parse(await ctx.host("owner.words", { comment: a.message }));
  if (words.kind) throw new Refused(words.why ?? "that is not the owner's own message");
  const call = await inIt(ctx);
  if (!call) throw new Refused("the assistant isn't in a call now");
  if (a.typed && !chatWorks(call)) throw new Refused("that call's chat takes no messages from the assistant: leave out `typed` and it says it aloud");
  const text = shown(a.text, Infinity);
  if (!text) throw new Refused("there are no words to say");
  const confirm = (await ctx.db.query("select 1 from calls where id = $1 and $2 = any(read_in)", [call, ctx.call.ref?.task ?? ""])).rowCount > 0;
  if (confirm && shown(text, CARD_BYTES) !== text) throw new Refused("too long for the owner to see whole before it is said: shorten it");
  const act: Act = { kind: "say", ref: `tell:${a.message}`, call, text, typed: a.typed === true, confirm };
  await ctx.events.append({ kind: "calls.asked", sourceId: `act:${randomUUID()}`, body: { act } });
  return confirm ? { asked: true, note: "the owner is asked to confirm these exact words; they are said once they do" } : { saying: true };
}
