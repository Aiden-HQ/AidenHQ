// Pure: a parsed turn and the loop's counters → the next action. A stop here is a malfunction (output that never
// parses, a loop that never ends), not a cap on agents: it fails loudly to the requester.

export const MALFORMED_MAX = 3;
export const MAX_MODEL_CALLS = 100;

/** A parsed turn; each call is run or rejected (`parse.ts` fills in what a call carries). */
export type Parsed<C extends { kind: "run" | "reject" }> =
  | { kind: "tools"; calls: C[] }
  | { kind: "final"; text: string }
  | { kind: "no_reply" }
  | { kind: "malformed"; why: "markup_in_final" | "empty_final" | "incomplete" | "bad_call_ids"; detail: string };

export type LoopState = { modelCalls: number; malformedInARow: number; maxModelCalls: number };
export type Action<C> =
  | { kind: "run_tools"; calls: C[]; malformed: boolean }
  | { kind: "reply"; text: string }
  | { kind: "stop_silent" }
  | { kind: "correct"; turn: string }
  | { kind: "fail"; why: "malformed_output" | "step_budget" };

const CORRECTION = {
  markup_in_final: "Your previous answer held tool-call markup as text. Call the tool through the tool interface, or answer in plain words.",
  empty_final: "Your previous answer was empty. Answer in plain words, or end with exactly NO_REPLY when nothing needs saying.",
  bad_call_ids: "Your previous tool calls repeated or left out a call id, so none of them ran. Make the calls again, each with its own id.",
} as const;

export function next<C extends { kind: "run" | "reject" }>(s: LoopState, p: Parsed<C>): Action<C> {
  const malformed = p.kind === "malformed" || (p.kind === "tools" && p.calls.some((c) => c.kind === "reject"));
  if (malformed && s.malformedInARow + 1 >= MALFORMED_MAX) return { kind: "fail", why: "malformed_output" };
  switch (p.kind) {
    case "tools":
      if (s.modelCalls >= s.maxModelCalls) return { kind: "fail", why: "step_budget" };
      return { kind: "run_tools", calls: p.calls, malformed };
    case "final":
      return { kind: "reply", text: p.text };
    case "no_reply":
      return { kind: "stop_silent" };
    case "malformed":
      if (s.modelCalls >= s.maxModelCalls) return { kind: "fail", why: "step_budget" };
      return {
        kind: "correct",
        turn: p.why === "incomplete" ? `Your previous answer was cut off (${p.detail}). Answer shorter, or file the work with task_create and say so.` : CORRECTION[p.why],
      };
    default: {
      const never: never = p;
      return never;
    }
  }
}
