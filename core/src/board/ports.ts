import type { Actor, Refusal, UserId, WorkspaceId } from "../kinds/index.ts";
import type { Registry } from "../modhost/index.ts";
import type { Settings } from "../settings/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { Writes } from "../writes/index.ts";
import type { WorkDeps } from "../work/index.ts";
import type { TeammateReach, Today, WhyHit } from "./contract.ts";
import type { SearchPorts } from "./search.ts";

// Interfaces of phases that have not merged, typed here with their plan's names and faked in tests. Absent, the feature
// they serve is left out (or refuses `not_wired`), never guessed.

/** The owner's calendar for today, read through the module host (`board.reads` `calendar_today`). */
export type TodayPort = { today(ws: WorkspaceId, user: UserId): Promise<Today | undefined> };

/** What Home's Get started card shows of connections: the model key, the reach channels and the sources that are connected. */
export type StatusFacts = { model: { ready: boolean; state: "ready" | "quota" | "auth" }; reach: { set: boolean; transports: string[] }; connected: string[] };
export type StatusPort = { facts(ws: WorkspaceId): Promise<StatusFacts> };

/** Phase 4's source functions. `resync` is the runner's own (S7 for a scope; it calls the vendor, so never inside a
 * transaction). `whyNot` (Dispositions), a subscription's resync (Q5) and `replay` (Q6) have no runner function yet:
 * absent, their routes refuse `not_wired`. */
export type SourcesPort = {
  resync(ws: WorkspaceId, source: string, account: string, scope: string): Promise<void | Refusal>;
  whyNot?(tx: Tx, ws: WorkspaceId, q: string, o: { since?: Date; limit: number }): Promise<WhyHit[]>;
  resyncSubscription?(tx: Tx, ws: WorkspaceId, subscription: string, by: Actor): Promise<undefined | Refusal>;
  replay?(tx: Tx, ws: WorkspaceId, subscription: string, position: bigint, by: Actor): Promise<undefined | Refusal>;
};

/** A module page's own setting keys (its `board.pages` `settings`), which a page-limited save may touch. */
export type PageKeysPort = { keysOf(ws: WorkspaceId, page: string): string[] | undefined };

/** 3a's routines: enqueue one run of each enabled `after_setup` routine (effect key `after_setup:<module>.<routine>`), in the caller's transaction. */
export type AfterSetupPort = { runAfterSetup(tx: Tx, ws: WorkspaceId, by: Actor): Promise<void> };

/** The module host's loaded modules (the same `registry` as the Library's port): teammates, routines' modules and READMEs. */
export type RegistryPort = { registry(ws: WorkspaceId): Registry | undefined };

/** A teammate's "How to reach" card: each channel module's declared ways (`pages`' reach points), their applied settings
 * and stored app tokens. No reader of those exists yet: absent, the route refuses `not_wired`. */
export type ReachPort = { reach(ws: WorkspaceId, agent: string): Promise<TeammateReach> };

export type BoardPorts = { today?: TodayPort; status?: StatusPort; sources?: SourcesPort; pages?: PageKeysPort; search?: SearchPorts; afterSetup?: AfterSetupPort; modules?: RegistryPort; reach?: ReachPort };

/** What `boardRoutes` binds: the store, the settings and write record from `startCore`, the work deps (engine, clock) and the ports. */
export type BoardDeps = { store: Store; settings: Settings; writes: Writes; work: WorkDeps; ports?: BoardPorts };
