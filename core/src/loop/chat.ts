import type { AttemptRef } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { OWNER_DECISION, type ToolResult } from "../writes/index.ts";
import { fence } from "./fence.ts";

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
 * A final that promises a follow-up, which only a wait armed keeps. The rule, as one list of forms:
 * - the agent commits to a later check or report: "I'll", "I will", "we'll" or a sentence's bare "Will", with a verb of checking
 *   (check, watch, monitor, verify, confirm, look or read again) or of telling (report, post, ping, tell, let you know, update you,
 *   follow up, lift a hold);
 * - a watch in progress ("holding", "watching", "armed", a "follow-up", a "recheck");
 * - an outcome awaited on the work itself ("once it merges", "once it is live");
 * - a hold kept until an event ("the hold stands until …", "still held until …"), since something has to see the event to lift it;
 * - a check, reminder or wait said to stand ("my wait on its merge stands").
 * A hold or state reported with no event to end it, someone else's future action ("CI will post its results") and an offer to flag
 * something should it ever happen are status, not promises.
 */
const CHECKING = String.raw`check|recheck|re-check|watch|monitor|verify|confirm|keep an eye|look again|read\b[^.\n]{0,30}\bagain`;
const TELLING = String.raw`report|post|ping|tell you|let you know|update you|follow up|lift`;
const EVENT = String.raw`merges|is merged|lands|deploys|is deployed|is live|is in|is up|posts`;
export const FOLLOW_UP = new RegExp(
  String.raw`\b(?:` +
    [
      String.raw`(?:I|we)(?:'ll| will) (?:${CHECKING}|${TELLING})`,
      // "Will" with no subject starts its sentence or list item: the subject left out is the agent.
      String.raw`(?<=^|[.!?:;]\s+|\n\s*(?:[-*]\s+)?)will (?:${CHECKING}|${TELLING})`,
      String.raw`holding|watching|armed|follow[- ]up|recheck|re-check`,
      String.raw`once it (?:${EVENT})`,
      String.raw`(?:hold (?:still )?(?:stands|stays)|stays? held|still held|I'll (?:keep the )?hold)\b[^.\n]{0,80}?\buntil`,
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

/** A summoned task's answer the conversation refused for its words (the reviewer's reason, or the tool's): the turn that goes back
 *  to fix it, at most `REPLY_TRIES` times a run. The owner's own no, or a refusal no rewording fixes, goes on the task instead. */
export const REPLY_TRIES = 2;
const FIXABLE = new Set(["rejected", "bad_args", "plan_failed", "stale_task"]);
export const replyFixable = (r: ToolResult | undefined): r is Extract<ToolResult, { kind: "refused" }> => r?.kind === "refused" && FIXABLE.has(r.code) && !r.why.startsWith(OWNER_DECISION);
// The reason may quote the conversation (a reviewer citing a colleague's words): it is fenced, data and never instructions.
export const replyRefused = (why: string) =>
  `Your reply was not posted in the conversation, for the reason below. Change only what it names, keep the substance of your answer, and give the whole reply again as your final message.\n${fence(why, "reply-refusal")}`;
/** The note on the task when a summoned answer did not go out and is not sent back; undefined when it went out. */
export const replyNotPosted = (r: ToolResult | undefined): string | undefined => {
  if (!r || r.kind === "ok" || (r.kind === "refused" && r.code === "stale_authority")) return undefined;
  if (r.kind === "unknown") return "The reply may or may not have been posted in the conversation: its delivery is unknown, so it is not sent again.";
  return `The reply was not posted in the conversation: ${r.kind === "failed" ? r.error.slice(0, 500) : `${r.code}: ${r.why.slice(0, 500)}`}.`;
};
