import type { WhyHit } from "./contract.ts";
import type { SourcesPort } from "./ports.ts";
import { whyNot, type WhyNot } from "../sources/index.ts";
import { resync as resyncSubscription, type WorkDeps } from "../work/index.ts";

// A disposition as the Board's "why didn't it arrive" answers it: a scope's subject reads as its name, a subscription's as its id.
const whyHit = (r: WhyNot): WhyHit => ({
  outcome: r.outcome,
  at: r.at.toISOString(),
  scope: r.subject_kind === "source" ? r.subject : null,
  subscription: r.subject_kind === "subscription" ? r.subject.replace(/^subscription:/, "") : null,
  // Replay re-delivers one poisoned event, or drains the connection a withheld event holds; every other record is not replayable
  // (a subscription behind retention is resynced).
  position: (r.outcome === "poison" || r.outcome === "withheld") && r.position !== null ? r.position.toString() : null,
  detail: r.why,
  // A replay's own receipt is a settled record, never an action.
  resolved: r.resolved_at !== null || r.outcome === "replayed",
});

/** The sources the Board reads and acts on: the runner's resync and the consumer's replay as given, the disposition reads and a subscription's resync over the work deps. */
export function sourcesPort(work: WorkDeps, runner: Pick<SourcesPort, "resync" | "replay">): SourcesPort {
  return {
    resync: runner.resync,
    whyNot: async (tx, ws, q, o) => (await whyNot(tx, ws, q, o)).map(whyHit),
    resyncSubscription: async (tx, ws, subscription, by) => (await resyncSubscription({ ...work, tx, ws }, subscription, by)) ?? undefined,
    replay: runner.replay,
  };
}
