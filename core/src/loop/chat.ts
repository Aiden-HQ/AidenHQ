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
  const { rows } = await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and chat_agent is not null", [ref.ws, ref.task]);
  return rows.length ? FAILED_REPLY : undefined;
}

/**
 * A final that says the run will follow something up (a hold to lift, a watch, a check again, a report to come), which only a
 * wait armed keeps. A hold that stands with no event to lift it, and an offer to flag something if it ever happens, are status.
 */
export const FOLLOW_UP = new RegExp(
  String.raw`\b(?:` +
  [
    String.raw`(?:I'll|I will|will) (?:check|recheck|re-check|watch|follow up|confirm|report|look again|keep an eye|post|ping|lift|let you know|tell you|read\b[^.\n]{0,30}\bagain)`,
    String.raw`holding|watching|armed|follow[- ]up|recheck|re-check`,
    String.raw`once (?:it|the PR|your (?:fix|PR)|#\d+)[^.\n]{0,20}? (?:merges|lands|deploys|is live|is in|is up|posts)`,
    // A hold kept until an event: something has to notice the event to lift it.
    String.raw`(?:hold (?:still )?(?:stands|stays)|stays? held|still held|I'll (?:keep the )?hold)\b[^.\n]{0,80}?\buntil`,
    // A check, reminder or wait said to stand: it must be armed for it to.
    String.raw`(?:the|my|a|its|that) [^.\n]{0,30}?\b(?:check|reminder|wait)\b(?: on [^.\n]{0,30}?)? (?:still )?stands`,
  ]
    .map((p) => `(?:${p})`)
    .join("|") +
    String.raw`)\b`,
  "i",
);
/** The turn a run gets back when its final promises a follow-up and nothing is armed to wake it (once a run). */
export const FOLLOW_UP_CONTINUE =
  "Your answer says you will follow something up, but nothing is armed to wake you on this task. Arm it now (github_wait for a pull request, commit or deploy, core__task_block on the task doing the work, core__remind_at for a time), then give your answer again. If a wait an earlier run armed still stands, or nothing is left to follow up, give your answer again as it should read.";
