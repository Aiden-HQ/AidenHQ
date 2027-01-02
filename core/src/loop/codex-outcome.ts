import { disposition, type Disposition, type ModelErrorKind } from "../models/index.ts";
import type { AgentRunEnd } from "../sandbox/index.ts";
import type { Unfinished } from "../work/index.ts";
import { setRunOutcome, type RunState } from "./codex-tools.ts";
import type { RunEndCode } from "../kinds/index.ts";
import { checkedNote } from "./dispatch.ts";
import { head } from "./fence.ts";
import { NO_REPLY } from "./parse.ts";

// What a finished Codex run's end and its calls' state mean, pure: what it posts, and whether it did its work.

// The tail of a notice: said only once the automatic tries are spent, or where another would only repeat the failure or a send.
export const AGAIN = "It won't try again by itself: reply here to have it go on.";
/** The tail where the cause must be fixed first: the work then goes on by itself (`work/retries.ts`), unless it had already sent something. */
export const RESUMES = "This should go on by itself once that works again; if it doesn't, reply here.";
/** What a person does about a provider's refusal. */
const PROVIDER_FIX: Record<ModelErrorKind, string> = {
  quota: `Add credit or raise its limit. ${RESUMES}`,
  auth: `Reconnect it in Settings > Model and provider. ${RESUMES}`,
  model_unavailable: "Pick another model in Settings > Model and provider, then reply here to have it go on.",
  request: AGAIN,
  transient: AGAIN,
  ambiguous: AGAIN,
};
// Stops another actor made (the owner's Stop, a reassignment, a closed task): the stop is already said where it happened.
export const QUIET_STOPS = new Set(["stopped", "superseded", "reassigned", "disabled", "closed"]);
// Why the progress watchdog stopped the run, as its attempt records it.
export const stalledWhy = (state: RunState) => `stopped for making no progress${state.stalled ? `: ${head(state.stalled, 300)}` : ""}`;

export const SILENT = /\n\s*NO_REPLY\s*$/;

/** A run that stopped with no other reason: how its box exited. */
const endCode = (exit: AgentRunEnd["exit"]): RunEndCode => (exit === "done" ? "no_reply" : exit === "stopped" ? "stopped" : exit === "timeout" ? "timeout" : exit === "harness_failed" ? "harness_failed" : "lost");

/**
 * An Engineer's run that ended on words alone: no work in its computer, no call that did work,
 * no close and no deliberate silence. Its words are a plan, not an answer.
 */
export function madeNoChange(end: Pick<AgentRunEnd, "exit" | "final" | "steps">, state: RunState): boolean {
  const final = end.final.trim();
  return end.exit === "done" && final !== "" && final !== NO_REPLY && !SILENT.test(final) && end.steps === 0 && !state.worked && !state.close;
}

/** A run whose last this many tool calls all failed gave up on them: it did not get its work done. */
const FAILING_CALLS = 3;
/** Why a run's tool calls say it could not work: it repeated a call past the limit, or it ended on a run of failing calls. */
function toolsFailed(state: Pick<RunState, "failing" | "looped">): { why: string; code: RunEndCode } | undefined {
  if (state.looped) return { why: `its tool calls looped: ${state.looped}`, code: "tool_loop" };
  if (state.failing >= FAILING_CALLS) return { why: `its last ${state.failing} tool calls failed`, code: "tools_failing" };
  return undefined;
}

/**
 * A run that ended on words alone with no tool call at all, no work in its computer and no close: it said what it would do
 * and stopped ("I'll read…", then nothing).
 */
export function madeNoCall(end: Pick<AgentRunEnd, "exit" | "final" | "steps">, state: RunState): boolean {
  return madeNoChange(end, state) && state.calls === 0 && !state.reported;
}

/** What a finished Codex run posts; a notice says how a run that did not finish stopped. */
// `failed`: why the run did not finish (the attempt's recorded reason); the notice says so, and in a chat it is the reply (the
// lane's failure reply), never a silent note. `code`: the same, as the literal the attempt records with it.
// `scheduled`: a schedule started the run, so its record, when it closed its task and changed nothing else, lists the reads behind it.
// `cause: "interrupted"`: the machinery lost the run (no progress, the box lost, killed for memory, or its turn interrupted with
// no error): it resumes by itself, unsaid.
// `close`: a close the run already asked for goes with every end but a quiet stop: finish honours it while nothing unread arrived.
export function codexOutcome(end: Pick<AgentRunEnd, "exit" | "final" | "why" | "stopReason" | "oom" | "interrupted" | "interim" | "unreachable">, state: RunState, scheduled = false): { reply?: string; notice?: string; failed?: string; code?: RunEndCode; cause?: Unfinished["cause"]; disposition?: Disposition; close?: "done" | "cancelled" } {
  const close = state.close ? { close: state.close } : {};
  // A quiet stop posts no notice, but a tool's own note (a `task_block` comment, a report) was meant to be said: keep it.
  if (end.stopReason && QUIET_STOPS.has(end.stopReason)) return state.reported ? { notice: state.reported } : {};
  const final = end.final.trim();
  // A run that ended on its words after its tool calls kept failing did not do its work, whatever it says: it fails, so the
  // fleet's failing agents list it. A run that closed its task stands.
  const broken = end.exit === "done" && !state.close ? toolsFailed(state) : undefined;
  // What it reported or said goes with the failure, as the record of what it found.
  // A run a gateway refusal ended has the harness's HTTP error as its last words (status, internal address): the notice says
  // our own sentence instead.
  const refused = end.exit === "harness_failed" && (state.spendLimit || state.provider);
  const words = [state.reported, final === NO_REPLY || refused ? "" : final].filter(Boolean).join("\n\n");
  // A tool's note (a `task_block` comment, a report) is part of this run's one post even when the notice replaces its reply.
  // A tool's note is this run's record, so it is kept whole; only the agent's own final words are bounded.
  const withNote = words ? ` The agent said: ${state.reported ? words : head(words, 1500)}` : "";
  if (broken) return { notice: `**Failed:** ${broken.why}.${withNote} ${AGAIN}`, failed: broken.why, code: broken.code };
  // Words that came before the turn's last call are no answer: without a report or a close, the run ended empty.
  const interim = end.interim === true && final !== NO_REPLY && !SILENT.test(final);
  if (end.exit === "done" && ((final && !interim) || state.close || state.reported)) {
    // A silent reply: words ending in a NO_REPLY line are a note on the task, never a reply anyone is told of.
    const silent = SILENT.exec(final);
    const note = silent ? final.slice(0, silent.index).trim() : undefined;
    const words = final === NO_REPLY || silent || (interim && state.reported) ? undefined : final || undefined;
    const said = [state.reported, words].filter((x): x is string => Boolean(x)).join("\n\n");
    // One post per close: the close note is posted only by a run that says nothing else.
    // The record of a scheduled run that closed its task and changed nothing else names the reads behind it.
    const quiet = (text: string) => (state.close && scheduled && !state.wrote ? checkedNote(text, state.reads ?? []) : text);
    const reply = state.reported || words ? quiet(said) : note ? "" : quiet(state.closeNote ?? "");
    // A silent end's note is the record when nothing else is said.
    const notice = note && !said ? quiet(note) : note;
    return { ...(reply ? { reply } : {}), ...(notice ? { notice } : {}), ...close };
  }
  // The box never reached the server's own listener (most often a host firewall drops it): no run works until that is fixed. It parks.
  if (end.unreachable && end.exit !== "done") return { notice: `**Couldn't start:** this run's computer couldn't connect to AidenHQ on its own server. Most often a firewall on the server (such as ufw) drops the connection; the updater checks it after each update and says what to allow.${withNote} ${RESUMES}`, failed: "the run's computer could not connect to AidenHQ on its server", code: "listener_unreachable", ...close };
  // The progress judge: the run was stopped for making none, and the notice says what it last did.
  // The notice is said only when the body parks it (a repeated stop); before that it resumes unsaid.
  if (end.stopReason === "progress" && end.exit !== "done") return { notice: `**Stopped:** ${state.stalled ?? "the run made no progress"}.${withNote} ${AGAIN}`, failed: stalledWhy(state), code: "no_progress", cause: "interrupted", ...close };
  // The kernel proved the box could never work (its session record no longer parses): a defect, never the agent's approach. It parks.
  if (end.stopReason === "fault" && end.exit !== "done") return { notice: `**Stopped:** ${state.stalled ?? "the run's computer could not go on"}.${withNote}`, failed: `the run's computer could not go on${state.stalled ? `: ${head(state.stalled, 300)}` : ""}`, code: "fault", ...close };
  if (end.exit === "timeout" || end.stopReason === "deadline") return { notice: `**Timed out.**${withNote} ${AGAIN}`, failed: "timed out", code: "timeout", ...close };
  const failure = end.why === null ? undefined : head(end.why.split("\n")[0] ?? "", 300);
  // The box was killed for memory: the machinery's end (code `lost`, never the agent's failure), so it resumes like a lost box.
  // The notice is said only when the body parks it (a second memory kill of the item in a row).
  if (end.oom && end.exit !== "done") return { notice: `**Stopped:** the run's computer ran out of memory${failure ? ` (${failure})` : ""}.${withNote} ${AGAIN}`, failed: `the run's computer ran out of memory${failure ? `: ${failure}` : ""}`, code: "lost", cause: "interrupted", ...close };
  // The install's own spend limit refused a call in the box: the same outcome a launch refused at that limit records,
  // never the provider's quota refusal.
  if (end.exit === "harness_failed" && state.spendLimit) return { notice: `**Failed:** the install's spend limit is reached; the run runs again by itself when there is room.${withNote}`, failed: "spend_limit", code: "spend_limit", ...close };
  // The provider answered the run's call with an outcome that ended it (the box gateway recorded it): its kind says whether the item resumes or parks.
  if (end.exit !== "done" && state.provider) return { notice: `**Failed:** the model provider said: ${head(state.provider.message, 300)}.${withNote} ${PROVIDER_FIX[state.provider.kind]}`, failed: `the model provider: ${head(state.provider.message, 300)}`, code: "provider", cause: "provider", disposition: disposition(state.provider.kind), ...close };
  // The turn ended interrupted with no error: Codex cancelled an in-flight request (a mid-run comment steered it) and kept
  // its thread, so the machinery resumes the item by itself, unsaid.
  if (end.exit === "harness_failed" && end.interrupted === true) return { failed: "the turn was interrupted", code: "lost", cause: "interrupted", ...close };
  if (end.exit === "harness_failed") return { notice: `**Failed**${failure ? `: ${failure}` : "."}${withNote} ${AGAIN}`, failed: `the harness failed${failure ? `: ${failure}` : ""}`, code: "harness_failed", ...close };
  // The launcher refused it: the refusal may hold, so the item parks and its requester hears.
  if (end.exit === "lost" && end.why === "no_computer") return { notice: `**Couldn't start:** no computer could be started for this run.${withNote} ${RESUMES}`, failed: "no computer could be started", code: "no_computer", ...close };
  if (end.exit === "lost" && end.why === "claude_signed_out") return { notice: `**Couldn't start:** Claude isn't signed in on this server: sign in again in Settings > Model and provider.${withNote} ${RESUMES}`, failed: "Claude isn't signed in", code: "signed_out", ...close };
  if (end.exit === "lost" && end.why === "untrusted") return { notice: `**Couldn't start:** this task holds code from outside its repositories, and the Claude plan's login never goes to such a computer.${withNote}`, failed: "untrusted code on the Claude plan", code: "untrusted", ...close };
  // The launcher lost the box (unobserved, no snapshot) with no stop of its own: the machinery's, so it resumes. A box a proven
  // fault stopped is never resumed by itself (it would only meet the fault again).
  if (end.exit === "lost" && end.stopReason === null) return { failed: `the computer was lost${end.why ? `: ${head(end.why, 300)}` : ""}`, code: "lost", cause: "interrupted", ...close };
  return { notice: `**Stopped before finishing:** the agent ended without a reply.${withNote} ${AGAIN}`, failed: end.exit === "done" ? "ended without a reply" : `ended ${end.exit}${end.why ? `: ${head(end.why, 300)}` : ""}`, code: endCode(end.exit), ...close };
}

export type Carried = Pick<RunState, "close" | "closeNote" | "retryLater" | "reported" | "worked" | "reads" | "wrote" | "calls" | "failing" | "looped" | "created"> & { steps: number };
/** What a run's turns so far did, carried into the next turn's state: a close, its note, a report, work, reads, calls and steps. */
export const carryOf = (s: RunState, steps: number): Carried => ({ close: s.close, closeNote: s.closeNote, retryLater: s.retryLater, reported: s.reported, worked: s.worked, reads: s.reads, ...(s.wrote ? { wrote: true as const } : {}), calls: s.calls, failing: s.failing, created: s.created, ...(s.looped ? { looped: s.looped } : {}), steps });
/** A turn's own state with what the turns before it carried: the turn's own close wins, the rest adds up. */
export function mergeRunState(carried: Carried | undefined, own: RunState): RunState {
  if (!carried) return own;
  const outcome = own.retryLater !== undefined ? { retryLater: own.retryLater } : own.close !== undefined ? { close: own.close, closeNote: own.closeNote } : carried.retryLater !== undefined ? { retryLater: carried.retryLater } : carried.close !== undefined ? { close: carried.close, closeNote: carried.closeNote } : {};
  const merged = setRunOutcome({ ...own }, outcome);
  return { ...merged, reported: [carried.reported, own.reported].filter(Boolean).join("\n\n") || undefined, worked: own.worked || carried.worked, reads: [...(carried.reads ?? []), ...(own.reads ?? [])], ...(own.wrote || carried.wrote ? { wrote: true as const } : {}), calls: own.calls + carried.calls, created: own.created + carried.created, failing: own.failing === own.calls ? carried.failing + own.failing : own.failing, ...(own.looped || carried.looped ? { looped: own.looped ?? carried.looped } : {}) };
}
