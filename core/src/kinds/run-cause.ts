// Why a run that did not finish failed, from what the kernel recorded: telemetry counts it and the board says it in plain words.
import type { RunCause } from "./telemetry.ts";

/** The end codes that name their own cause; a model call's failure is the better cause only for the vague ones below. */
const OWN_CAUSE: Record<string, RunCause> = {
  spend_limit: "spend_limit",
  no_start: "box_start",
  no_computer: "box_start",
  listener_unreachable: "tools_unreachable",
  timeout: "timeout",
  signed_out: "model_auth",
  tool_loop: "stalled",
};
/** End codes that say only that the run stopped: the model gateway's last answer for the attempt tells why. */
const VAGUE = new Set(["failed", "provider", "no_progress", "harness_failed", "fault", "error", "engine_retries", "no_reply", "no_call", "text_as_call"]);
/** The model answered, but with nothing a run can use. */
const UNUSABLE = new Set(["no_reply", "no_call", "text_as_call"]);
const NOT_A_FAILURE = new Set(["done", "superseded"]);
/** End codes that are the owner's settings (an agent turned off, a limit) or the run being replaced, not something that went wrong. */
export const NOT_A_DEFECT: ReadonlySet<string> = new Set(["superseded", "spend_limit", "task_limit", "paused", "stale_authority", "agent_off", "request_limit"]);

/** Each cause in the owner's words. */
export const RUN_CAUSE_SAYS: Record<RunCause, string> = {
  model_auth: "the AI model refused your sign-in or key",
  model_credit: "your AI model account is out of credit",
  model_rate: "the AI model service is at its limit right now",
  model_error: "the AI model service had a problem",
  model_output: "the AI model's answer could not be used",
  spend_limit: "your spend limit was reached",
  box_start: "its workspace did not start",
  tools_unreachable: "its tools did not answer",
  stalled: "it stopped making progress",
  timeout: "it ran out of time",
  harness_exit: "the program running it stopped",
  other: "something went wrong",
};

/** A model call's cause: its recorded outcome and HTTP status (the gateway's literals, never the response text); null for a call that succeeded. */
function modelCause(call: { outcome: unknown; status: unknown; provider?: unknown } | null): RunCause | null {
  if (!call || call.outcome === null || call.outcome === undefined || call.outcome === "ok") return null;
  const status = Number(call.status);
  // The gateway's own reading of the call: a bare 403 it did not call `auth` is not proof of a refused key (a firewall, a plan without the model).
  if (call.outcome === "auth") return "model_auth";
  // A quota on a paid key (OpenRouter) is out of credit unless the provider said 429; on a plan (ChatGPT, Claude) it is a usage limit being hit.
  if (call.outcome === "quota") return status !== 429 && (status === 402 || call.provider === "openrouter") ? "model_credit" : "model_rate";
  // `ambiguous` (a call that may or may not have run, or a synthetic row for a stopped session) establishes no model failure: the end code decides.
  if (call.outcome === "ambiguous") return null;
  // Any other recorded classification is honoured (a 402 the gateway read as a too-large `request` is not an empty balance).
  if (call.outcome === "request" || call.outcome === "model_unavailable") return "model_error";
  return status === 429 ? "model_rate" : "model_error";
}

/**
 * Why a run that did not finish failed, from facts the kernel recorded: the attempt's own end code and the last model call the
 * gateway settled for it. A code that names its cause keeps it; a vague stop takes the model call's failure when the last call failed
 * (a key refused, credit out, rate limited, a provider error), else its own class. Null for a run that finished.
 */
export function runCause(code: string | null, state: string, lastCall: { outcome: unknown; status: unknown; provider?: unknown } | null): RunCause | null {
  if (state === "done" || state === "superseded") return null;
  const end = code ?? (state === "refused" ? "refused" : "failed");
  if (NOT_A_FAILURE.has(end)) return null;
  const own = OWN_CAUSE[end];
  if (own) return own;
  if (VAGUE.has(end)) {
    const m = modelCause(lastCall);
    if (m) return m;
    if (end === "provider") return "model_error";
    if (end === "no_progress") return "stalled";
    if (end === "harness_failed" || end === "fault") return "harness_exit";
    if (UNUSABLE.has(end)) return "model_output";
  }
  return "other";
}
