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
  lookUp(x: { id: string; question: string; what: string }): Promise<string | undefined>;
  /** Typed in the chat, or said aloud (typed after all where it can't speak). `key` never sends twice. Rejects when it did not get there. */
  say(key: string, text: string, typed: boolean): Promise<void>;
  /** Whether the call's chat takes messages, as far as is known: it shows only when one is refused. */
  chat(): boolean;
  /** Told to the owner alone, in their own chat. */
  toOwner(key: string, text: string): Promise<void>;
  /** The owner's own chat: "Are you on this call?" (the tap comes back with this id), and the exact words with Share in call and Don't share. */
  askHere(x: { id: string; lasts: boolean }): Promise<void>;
  askShare(x: { id: string; words: string }): Promise<void>;
  withdrawShare(id: string): Promise<void>;
  noteQuestion(x: { id: string; person: string; question: string }): Promise<void>;
  /** `key`: the line that asked. Nothing said after it is kept while notes are paused. */
  notes(on: boolean, key: string): Promise<void>;
  leave(): Promise<void>;
};

export function answering(who: Who, ports: Ports) {
  const state = start();
  // One thing is said at a time, in order.
  let speaking: Promise<unknown> = Promise.resolve();
  let sent = 0;

  type Reply = { id: string; text: string; typed: boolean };
  async function give(a: Reply): Promise<void> {
    const { chat, owner, say } = delivery(who, a.text, a.typed, ports.chat());
    if (owner !== undefined) await ports.toOwner(`${a.id}:${++sent}`, owner);
    if (chat !== undefined) {
      try {
        await ports.say(`${a.id}:${++sent}`, chat, true);
      } catch (e) {
        if (ports.chat()) throw e;
        return give(a);
      }
    }
    if (say !== undefined) await ports.say(`${a.id}:${++sent}`, say, false);
  }

  /** Whether it reached the call. */
  function speak(a: Reply): Promise<boolean> {
    const reached = speaking.then(() => give(a)).then(() => true, (e: unknown) => (failed(e), false));
    speaking = reached;
    return reached;
  }

  async function perform(a: Action): Promise<void> {
    switch (a.kind) {
      case "think": {
        const raw = await ports.lines().then((lines) => ports.model(askOf(who, a.asked, lines))).catch(failed);
        return on({ kind: "read", id: a.id, reading: reading(raw) });
      }
      case "look_up":
        return on({ kind: "found", id: a.id, text: await ports.lookUp({ id: a.id, question: a.question, what: a.what }).catch(failed) });
      case "reply": {
        const reached = await speak(a);
        return a.final ? on({ kind: "given", id: a.id, reached }) : undefined;
      }
      case "ask_here":
        return ports.askHere({ id: a.id, lasts: a.lasts }).catch((e: unknown) => (failed(e), on({ kind: "unasked", id: a.id })));
      case "ask_share": {
        const asked = await ports.askShare({ id: a.id, words: a.words }).then(() => true, (e: unknown) => (failed(e), false));
        if (!asked) return on({ kind: "unasked", id: a.id });
        await speak({ id: a.id, typed: a.typed, text: SAY.asked(who) });
        return;
      }
      case "withdraw_share":
        return ports.withdrawShare(a.id);
      case "note_question":
        return ports.noteQuestion({ id: a.id, person: a.person, question: a.question });
      case "notes": {
        const done = await ports.notes(a.on, a.id).then(() => true, (e: unknown) => (failed(e), false));
        await speak({ id: a.id, typed: a.typed, text: !done ? SAY.notDone : a.on ? SAY.resumed : SAY.paused });
        return;
      }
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

function failed(e: unknown): undefined {
  console.error(`calls: an answer in the call failed: ${e instanceof Error ? e.message : String(e)}`);
}
