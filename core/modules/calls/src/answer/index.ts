import { askOf, reading, type Ask, type Said } from "./model.ts";
import { start, step, type Action, type Event } from "./question.ts";
import { delivery, SAY, type Who } from "./words.ts";

// The assistant's part in one live call: hears the lines, decides, and answers through what the caller passes in. One per call.

export type Ports = {
  now(): number;
  /** What was said and typed in this call so far, oldest first, the assistant's own words included and paused notes left out. */
  lines(): Promise<Said[]>;
  /** One answer in the ask's schema within its `timeout_ms`, or undefined when there is none. */
  model(ask: Ask): Promise<unknown>;
  /** What a task that can only read found, or undefined. It may take longer than anyone waits. */
  lookUp(x: { id: string; question: string; what: string; /** About the server, the agents or their tasks. */ status: boolean }): Promise<string | undefined>;
  /** Typed in the chat, or said aloud (typed after all where it can't speak). Rejects when it did not get there. */
  say(text: string, typed: boolean): Promise<void>;
  /** Whether the call's chat takes messages, as far as is known: it shows only when one is refused. */
  chat(): boolean;
  /** Told to the owner alone, in their own chat. */
  toOwner(text: string): Promise<void>;
  /** The owner's own chat: whether they are on this call (the tap comes back with this id), and the exact words with Share in call and Don't share. */
  askHere(x: { id: string; lasts: boolean }): Promise<void>;
  askShare(x: { id: string; words: string }): Promise<void>;
  withdrawShare(id: string): Promise<void>;
  /** The owner's account picture, to know them by in later calls. */
  remember(photo: string): Promise<void>;
  noteQuestion(x: { id: string; person: string; question: string }): Promise<void>;
  /** Nothing said is heard, and the call could not be told. */
  deaf(): Promise<void>;
  leave(): Promise<void>;
};

/** `photo`: the owner's account picture, where an earlier call showed it. */
export function answering(who: Who, ports: Ports, photo?: string) {
  const state = start(photo);
  // One thing is said at a time, in order.
  let speaking: Promise<unknown> = Promise.resolve();

  type Reply = { text: string; typed: boolean };
  async function give(a: Reply): Promise<void> {
    const { chat, owner, say } = delivery(who, a.text, a.typed, ports.chat());
    if (owner !== undefined) await ports.toOwner(owner);
    if (chat !== undefined) {
      try {
        await ports.say(chat, true);
      } catch (e) {
        if (ports.chat()) throw e;
        return give(a);
      }
    }
    if (say !== undefined) await ports.say(say, false);
  }

  /** Whether it reached the call. */
  function speak(a: Reply): Promise<boolean> {
    const said = reached(speaking.then(() => give(a)));
    speaking = said;
    return said;
  }

  async function perform(a: Action): Promise<void> {
    switch (a.kind) {
      case "think": {
        const raw = await ports.lines().then((lines) => ports.model(askOf(who, a.asked, lines))).catch(failed);
        return on({ kind: "read", id: a.id, reading: reading(raw) });
      }
      case "look_up":
        return on({ kind: "found", id: a.id, text: await ports.lookUp({ id: a.id, question: a.question, what: a.what, status: a.status }).catch(failed) });
      case "reply": {
        const said = await speak(a);
        return a.final ? on({ kind: "given", id: a.id, reached: said }) : undefined;
      }
      case "still":
        speaking = reached(speaking.then(() => (state.questions.some((q) => q.id === a.id && q.stage.at === "looking") ? ports.say(SAY.still, false) : undefined)));
        await speaking;
        return on({ kind: "waited", id: a.id });
      case "ask_here":
        if (!(await reached(ports.askHere({ id: a.id, lasts: a.lasts })))) return on({ kind: "unasked", id: a.id });
        await speak({ typed: a.typed, text: SAY.tap(who) });
        return;
      case "ask_share": {
        if (!(await reached(ports.askShare({ id: a.id, words: a.words })))) return on({ kind: "unasked", id: a.id });
        if (await speak({ typed: a.typed, text: SAY.asked(who) })) on({ kind: "asked", id: a.id });
        return;
      }
      case "withdraw_share":
        return ports.withdrawShare(a.id);
      case "remember":
        return ports.remember(a.photo);
      case "note_question":
        return ports.noteQuestion({ id: a.id, person: a.person, question: a.question });
      case "notes":
        await speak({ typed: a.typed, text: a.on ? SAY.resumed : SAY.paused });
        return;
      case "deaf":
        if (!(await speak({ typed: true, text: SAY.deaf }))) await ports.deaf();
        return;
      case "leave":
        return ports.leave();
      default:
        a satisfies never;
    }
  }

  function on(e: Event): void {
    for (const a of step(state, e, ports.now(), who)) void perform(a).catch(failed);
  }

  /** Takes what happened, at once. A `tick` about twice a second lets time pass. */
  return on;
}

const reached = (sent: Promise<unknown>): Promise<boolean> => sent.then(() => true, (e: unknown) => (failed(e), false));

function failed(e: unknown): undefined {
  console.error(`calls: an answer in the call failed: ${e instanceof Error ? e.message : String(e)}`);
}
