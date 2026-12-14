import type { AttemptRef } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { OWNER_DECISION, type ToolResult } from "../writes/index.ts";
import { fence } from "./fence.ts";

// What owner chat keeps from the lane, on the same loop: the acknowledgement past 8 s, the promise check, and a reply
// even when the turn fails. [R:core.no-chat-suspension]

export const ACK = "On it: this needs a little longer. I'll follow up here.";
export const ACK_AFTER_MS = 8_000;
const FAILED_REPLY = "I couldn't finish that one. Send it again and I'll take another run at it.";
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

/** A summoned task's answer the conversation refused for its words (the reviewer's reason, or the tool's): the turn that goes back
 *  to fix it, at most `REPLY_TRIES` times a run. The owner's own no, or a refusal no rewording fixes, goes on the task instead. */
export const REPLY_TRIES = 2;
const FIXABLE = new Set(["rejected", "bad_args", "plan_failed"]);
export const replyFixable = (r: ToolResult | undefined): r is Extract<ToolResult, { kind: "refused" }> => r?.kind === "refused" && FIXABLE.has(r.code) && !r.why.startsWith(OWNER_DECISION);
// The reason may quote the conversation (a reviewer citing a colleague's words): it is fenced, data and never instructions.
export const replyRefused = (why: string) =>
  `Your reply was not posted in the conversation, for the reason below. Change only what it names, keep the substance of your answer, and give the whole reply again as your final message.\n${fence(why, "reply-refusal")}`;
/** What a summoned answer held while the task's handed-out work is open says on the task, after the run's words. */
export const REPLY_HELD = "Not posted in the conversation: work this task handed out is still open. The run after the last of it closes posts the conversation's one reply.";
/** The note on the task when a summoned answer did not go out and is not sent back; undefined when it went out, or when its ask
 *  already has its one reply (another agent's or another door's: this one drops quietly). */
export const replyNotPosted = (r: ToolResult | undefined): string | undefined => {
  // A reply its service never allows (the usefulness gate, a delegated task's), or one whose ask already has its reply, is quiet by
  // design: nothing for the owner.
  if (!r || r.kind === "ok" || (r.kind === "refused" && (r.code === "stale_authority" || r.code === "not_offered" || r.code === "action_taken"))) return undefined;
  if (r.kind === "unknown") return "The reply may or may not have been posted in the conversation: its delivery is unknown, so it is not sent again.";
  return `The reply was not posted in the conversation: ${r.kind === "failed" ? r.error.slice(0, 500) : `${r.code}: ${r.why.slice(0, 500)}`}.`;
};
