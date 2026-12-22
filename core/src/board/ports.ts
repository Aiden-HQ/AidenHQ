import type { Actor, ConnectSignins, Refusal, UserId, WorkspaceId } from "../kinds/index.ts";
import type { Facts, Registry } from "../modhost/index.ts";
import type { Settings } from "../settings/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { Writes } from "../writes/index.ts";
import type { WorkDeps } from "../work/index.ts";
import type { CatalogModel } from "../models/index.ts";
import type { BoardHealthPost, Churn, PrivacyState, Today, TodayRead, UpdateStatus, WhyHit } from "./contract.ts";
import type { Report } from "../kinds/telemetry.ts";
import type { SearchPorts } from "../search/index.ts";
import type { SummaryDeps } from "./reads/summary.ts";

// What the Board's routes ask of the rest of the core; production wires every one (board/start.ts).

/** The owner's calendar for today as the board last read it (never a vendor call on a request): the day's events, and when the read landed or why the last one failed. Undefined when no module declares one. */
export type TodayPort = { today(ws: WorkspaceId, user: UserId): Promise<{ today?: Today; read: TodayRead } | undefined> };

/** What Home's Get started card shows of connections: the model key, the reach channels and the sources that are connected. */
export type StatusFacts = { model: { ready: boolean; state: "ready" | "quota" | "auth" }; reach: { set: boolean; transports: string[]; /** The same channels with the title of the module that declares each. */ channels: { connection: string; title: string }[] }; connected: string[] };
export type StatusPort = { facts(ws: WorkspaceId): Promise<StatusFacts> };

/** Phase 4's source functions. `resync` is the runner's own (S7 for a scope; it calls the vendor, so never inside a
 * transaction), as is `replay` (Q6: the consumer delivers the event in its own transactions). `whyNot` (Dispositions) and a
 * subscription's resync (Q5) run in the route's transaction. */
export type SourcesPort = {
  resync(ws: WorkspaceId, source: string, account: string, scope: string): Promise<void | Refusal>;
  whyNot(tx: Tx, ws: WorkspaceId, q: string, o: { since?: Date; limit: number }): Promise<WhyHit[]>;
  resyncSubscription(tx: Tx, ws: WorkspaceId, subscription: string, by: Actor): Promise<undefined | Refusal>;
  replay(ws: WorkspaceId, subscription: string, position: bigint, by: Actor): Promise<void | Refusal>;
};

/** A module page's own setting keys (its `board.pages` `settings`), which a page-limited save may touch. */
type PageKeysPort = { keysOf(ws: WorkspaceId, page: string): string[] | undefined };

/** 3a's routines: enqueue one run of each enabled `after_setup` routine (effect key `after_setup:<module>.<routine>`), in the caller's transaction. */
type AfterSetupPort = { runAfterSetup(tx: Tx, ws: WorkspaceId, by: Actor): Promise<void> };

/** The module host's loaded modules (the same `registry` as the Library's port): teammates, routines' modules and READMEs. */
type RegistryPort = { registry(ws: WorkspaceId): Registry | undefined; /** The shipped modules' manifest facts, loaded or not: an off module's teammate is previewed from them. */ catalogue(): Facts[] };

/** The models' catalog (`Models.catalog`): the active provider's models with their prices, `cold` until loaded. */
export type ModelsPort = { catalog(): { provider: string; models: CatalogModel[] } | "cold" };

/** The lines modules add to a task's detail (their `board.task_lines` reads); a read that fails is left out. */
export type TaskLinesPort = { lines(ws: WorkspaceId, task: number): Promise<{ id: string; label: string; text: string; tone?: "ok" | "bad" | "warn" }[]> };

/** Flow's code-churn section (a module's `board.reads` `flow_churn`); null while no module offers it, it has nothing counted or its read fails. */
export type FlowChurnPort = { churn(ws: WorkspaceId): Promise<Churn | null> };

/** The update loop: the refused update the owner may retry, and Retry itself (the loop re-runs it through the review). */
/** Product telemetry's Board-facing parts (lifecycle/telemetry-board.ts, telemetry-report.ts); absent before the kernel opened. */
export type TelemetryPorts = {
  boardHealth?(p: BoardHealthPost): Promise<void>;
  prepareReport?(note: string): Promise<{ id: string; report: Report } | Refusal>;
  sendReport?(id: string): Promise<{ ok: true } | Refusal>;
};
type UpdatesPort = {
  refused(): Promise<{ release: string; manifestSha256: string; reason: string; at: string } | undefined>;
  retry(manifestSha256: string): Promise<string>;
  /** What runs, what is available and the updater's phase and last error, for Settings › Updates. */
  status(): Promise<NonNullable<UpdateStatus>>;
  /** Update now: the loop checks at once and starts the newest approved release whatever the hour. */
  updateNow(): Promise<string>;
  /** Settings › Privacy: product telemetry on or why not, its last send and the kernel's next batch. */
  privacy?(): Promise<PrivacyState>;
} & TelemetryPorts;
/** The loaded modules' skills, for the every-agent list on Settings. */
type SkillsPort = { list(ws: WorkspaceId): { id: string; summary: string }[] };
/**
 * The release proof (runtime/box-proof.ts) as graduation asks it: `ask` files or joins one proof per route this release's agents take,
 * `results` reads every proof of the release, newest first (graduation judges the exact ones `ask` returned). `release` is the running one; `notConfigured`: the provider in use was never connected.
 */
export type BoxProofPort = {
  release: string;
  ask(): Promise<{ notConfigured: boolean; proofs: BoxProofRow[] }>;
  results(): Promise<BoxProofRow[]>;
};
export type BoxProofRow = { cause: string; task: string; number: number; verdict?: "pass" | "failed" | "inconclusive" | undefined; detail?: string | undefined; retried?: boolean | undefined };
type BoardPorts = { boxProof: BoxProofPort; skills: SkillsPort; today: TodayPort; taskLines: TaskLinesPort; flowChurn: FlowChurnPort; status: StatusPort; sources: SourcesPort; pages: PageKeysPort; search: SearchPorts; afterSetup: AfterSetupPort; modules: RegistryPort; models: ModelsPort; connects: ConnectSignins; updates?: UpdatesPort };

/** What `boardRoutes` binds: the store, the settings and write record from `startCore`, the work deps (engine, clock) and the ports. */
export type BoardDeps = { store: Store; settings: Settings; writes: Writes; work: WorkDeps; ports: BoardPorts; summary?: SummaryDeps };

/** A module's declared secrets in the module host's store: each save is checked there first (a clear may be refused: the
 *  secret is in use), and a stored value is never read back. */
export type SecretsPort = {
  // An empty value clears the secret.
  save(ws: WorkspaceId, module: string, secret: string, value: string): Promise<{ ok: true } | Refusal>;
  // A JSON-map secret's keys, one entry at a time; null clears the key.
  keys(ws: WorkspaceId, module: string, secret: string): Promise<string[]>;
  putEntry(ws: WorkspaceId, module: string, secret: string, key: string, entry: Record<string, string> | null): Promise<{ ok: true } | Refusal>;
};
