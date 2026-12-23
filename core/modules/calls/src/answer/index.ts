import { askOf, reading, type Ask, type Said } from "./model.ts";
import { presence, type Presence } from "./presence.ts";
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
  /** `key` never sends twice. Rejects when the message did not get there. */
  chat(key: string, text: string): Promise<void>;
  say(key: string, text: string): Promise<"spoken" | "interrupted" | "not_started">;
  /** The owner's own chat: "Are you on this call?" (the tap comes back with this id), and the exact words with Share in call and Don't share. */
  askHere(id: string): Promise<void>;
  askShare(x: { id: string; person: string; question: string; words: string }): Promise<void>;
  withdrawShare(id: string): Promise<void>;
  noteQuestion(x: { id: string; person: string; question: string }): Promise<void>;
  notes(on: boolean): Promise<void>;
  leave(): Promise<void>;
};

export function answering(who: Who, ports: Ports) {
  const state = start();
  // One thing is said at a time, in order.
  let speaking: Promise<unknown> = Promise.resolve();
  let sent = 0;

  type Reply = { id: string; text: string; typed: boolean };
  async function give(a: Reply): Promise<void> {
    const { chat, say } = delivery(a.text, a.typed);
    const key = `${a.id}:${++sent}`;
    if (chat !== undefined) await ports.chat(key, chat);
    if (say === undefined) return;
    const said = await ports.say(`${key}:said`, say).catch(() => "not_started" as const);
    if (said === "not_started" && chat === undefined) await ports.chat(key, say);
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
        return ports.askHere(a.id);
      case "ask_share":
        return ports.askShare({ id: a.id, person: a.person, question: a.question, words: a.words });
      case "withdraw_share":
        return ports.withdrawShare(a.id);
      case "note_question":
        return ports.noteQuestion({ id: a.id, person: a.person, question: a.question });
      case "notes": {
        const done = await ports.notes(a.on).then(() => true, (e: unknown) => (failed(e), false));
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

  return {
    /** Takes what happened, at once. A `tick` about twice a second lets time pass. */
    on,
    /** Whether the owner is known to be in the call now, for the answer to an "I'm here" tap. */
    owner: (): Presence => presence(state.people, who.owner, state.owner),
    /** Whether a Share tap would still release this answer. */
    sharing: (id: string): boolean => state.questions.some((q) => q.id === id && q.stage.at === "sharing" && ports.now() < q.stage.ends),
  };
}

function failed(e: unknown): undefined {
  console.error(`calls: an answer in the call failed: ${e instanceof Error ? e.message : String(e)}`);
}
