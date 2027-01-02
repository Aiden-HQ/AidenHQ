import type { SourcesPort } from "./ports.ts";
import { resync as resyncSubscription, type WorkDeps } from "../work/index.ts";

/** The sources the Board acts on: the runner's resync as given, and a subscription's over the work deps. */
export function sourcesPort(work: WorkDeps, runner: Pick<SourcesPort, "resync">): SourcesPort {
  return {
    resync: runner.resync,
    resyncSubscription: async (tx, ws, subscription, by) => (await resyncSubscription({ ...work, tx, ws }, subscription, by)) ?? undefined,
  };
}
