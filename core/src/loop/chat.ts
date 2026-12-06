import type { AttemptRef } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// What owner chat keeps from the lane, on the same loop: the acknowledgement past 8 s, the promise check, and a reply
// even when the turn fails. [R:core.no-chat-suspension]

export const ACK = "On it: this needs a little longer. I'll follow up here.";
export const ACK_AFTER_MS = 8_000;
export const FAILED_REPLY = "I couldn't finish that one. Send it again and I'll take another run at it.";
export const CONTINUE_TRIES = 2;
export const CONTINUE = "Answer now, or file the work with task_create and say so.";
/** A final that may only promise the answer: the checker decides whether it does (lane `PROMISE`). */
export const PROMISE = /\b(on it|follow up|get back to you|working on (it|this)|looking into (it|this))\b/i;

/** The checker's one word: only `DEFERRED` sends the turn back. */
export const deferred = (answer: string) => /^\W*DEFERRED\W*$/i.test(answer.trim());

/** A6/P4's reply after the engine's last retry: every owner message in chat gets an answer, a background task none. */
export async function failedReply(tx: Tx, ref: AttemptRef): Promise<string | undefined> {
  const { rows } = await tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and chat_task = $3", [ref.ws, ref.agent, ref.task]);
  return rows.length ? FAILED_REPLY : undefined;
}
