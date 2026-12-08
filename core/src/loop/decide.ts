// Pure: a parsed turn and the loop's counter → the next action. A stop here is a malfunction (output that never
// parses), not a cap on agents: it fails loudly to the requester. A refused call is not one: its error result goes back to
// the model, as Codex answered a bad call, and a run that only repeats it is the progress guard's.

const MALFORMED_MAX = 3;

/** A parsed turn; each call is run or rejected (`parse.ts` fills in what a call carries). */
export type Parsed<C extends { kind: "run" | "reject" }> =
  | { kind: "tools"; calls: C[] }
  | { kind: "final"; text: string }
  | { kind: "no_reply"; note?: string }
  | { kind: "malformed"; why: "markup_in_final" | "empty_final" | "incomplete" | "bad_call_ids"; detail: string };

export type LoopState = { malformedInARow: number };
export type Action<C> =
  | { kind: "run_tools"; calls: C[] }
  | { kind: "reply"; text: string }
  | { kind: "stop_silent"; note?: string }
  | { kind: "correct"; turn: string }
  | { kind: "fail"; why: "malformed_output" };

const CORRECTION = {
  markup_in_final: "Your previous answer held tool-call markup as text. Call the tool through the tool interface, or answer in plain words.",
  empty_final: "Your previous answer was empty. Answer in plain words, or end with exactly NO_REPLY when nothing needs saying.",
  bad_call_ids: "Your previous tool calls repeated or left out a call id, so none of them ran. Make the calls again, each with its own id.",
} as const;

export function next<C extends { kind: "run" | "reject" }>(s: LoopState, p: Parsed<C>): Action<C> {
  if (p.kind === "malformed" && s.malformedInARow + 1 >= MALFORMED_MAX) return { kind: "fail", why: "malformed_output" };
  switch (p.kind) {
    case "tools":
      return { kind: "run_tools", calls: p.calls };
    case "final":
      return { kind: "reply", text: p.text };
    case "no_reply":
      return p.note ? { kind: "stop_silent", note: p.note } : { kind: "stop_silent" };
    case "malformed":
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
