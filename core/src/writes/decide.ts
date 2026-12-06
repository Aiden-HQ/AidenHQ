import { refuse, type Refusal } from "../kinds/index.ts";

export type WriteState = "intent" | "awaiting_decision" | "sending" | "delivered" | "failed" | "unknown" | "refused" | "cancelled";
export type WriteEvent =
  | { kind: "refuse" }
  | { kind: "escalate" }
  | { kind: "claim" }
  | { kind: "sent"; ok: boolean }
  | { kind: "lost"; status: "delivered" | "failed" | "unknown" }
  | { kind: "decided"; decision: "approve" | "reject" | "expired" | "cancelled" }
  | { kind: "resolved"; outcome: "delivered" | "failed" };

const from: Record<WriteEvent["kind"], WriteState> = {
  refuse: "intent",
  escalate: "intent",
  claim: "intent",
  sent: "sending",
  lost: "sending",
  decided: "awaiting_decision",
  resolved: "unknown",
};

function target(e: WriteEvent): WriteState {
  switch (e.kind) {
    case "refuse":
      return "refused";
    case "escalate":
      return "awaiting_decision";
    case "claim":
      return "sending";
    case "sent":
      return e.ok ? "delivered" : "failed";
    case "lost":
      return e.status;
    case "decided":
      return e.decision === "approve" ? "intent" : "cancelled";
    case "resolved":
      return e.outcome;
    default: {
      const never: never = e;
      return never;
    }
  }
}

// The write lifecycle. Nothing leads back to `sending`, so a write is sent at most once; only the owner resolves `unknown`.
export function writeStep(state: WriteState, e: WriteEvent): { kind: "move"; from: WriteState; state: WriteState; event?: string } | Refusal {
  if (state !== from[e.kind]) return refuse("conflict", `a write in state ${state} cannot take ${e.kind}`);
  const to = target(e);
  const event = to === "sending" || to === "intent" || to === "awaiting_decision" ? undefined : `write.${to}`;
  return { kind: "move", from: state, state: to, ...(event ? { event } : {}) };
}

/** JSON with sorted keys and undefined dropped: the input of a write's digest. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
