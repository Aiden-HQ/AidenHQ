import type { WorkspaceId } from "../kinds/index.ts";
import type { Settings } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";
import type { Connection, Manifest } from "@aidenhq/core-sdk";
import type { StoredToken } from "../modhost/index.ts";
import type { LegacySources } from "./legacy.ts";

// The shape every import step shares, apart from the entry so the steps and the entry import it without a cycle.

/** The DDL of one legacy warehouse schema; the cutover verb runs `pg_dump` from the release's Postgres image (plan Tech Stack). */
export type DumpSchema = (legacyUrl: string, schema: string) => Promise<string>;
/**
 * What the cutover needs of the module host (plan Task 7): each loaded module's declared legacy files, the directory its
 * worker reads read-only (`dir` on the host, `at` as the worker sees it) and the call into the module.
 */
export type ModuleImports = {
  /** Every loaded module that declares `legacy_import` files: the cutover reports each declared one legacy has no data for. */
  modules(): readonly string[];
  files(module: string): readonly string[] | undefined;
  /** Each loaded module's declared legacy warehouse tables (`legacy_import.warehouse`), by module: the warehouse copy leaves them to it. */
  warehouse(): Record<string, readonly string[]>;
  /** Each loaded source and the connection it reads through, by source: a connection may feed several sources (`gmail`, `docs`). */
  sources?(): Record<string, string>;
  // Where the module's worker reads staged files read-only (`dir` on the host, `at` as the worker sees it); no other
  // module's worker sees it.
  stage(module: string): { dir: string; at: string } | undefined;
  invoke(module: string, input: unknown): Promise<{ ok: true; value: unknown } | { error: string; why: string }>;
  /**
   * Applies every loaded module's source declaration (`source:<name>.decl`) before the warehouse copy, so a served source's
   * tables exist when `pre` copies the legacy rows that belong in them. Idempotent; a declaration that fails is
   * listed as left behind (its rows then have no table, and the tail names them).
   */
  schemas?(): Promise<void>;
};
export type Stage = "pre" | "final" | "tail";
/**
 * What one step carried: `legacy` rows read, `imported` rows written or matched in the new core, `dropped` rows skipped by reason
 * (each reason is listed in the report). Verification fails a step, and each of its `kinds`, that accounts for fewer rows than it read.
 */
export type Counts = { legacy: number; imported: number; dropped: Record<string, number>; kinds?: Record<string, Counts> };
export type ImportReport = { stage: Stage; counts: Record<string, Counts>; listed: { kind: string; ref: string; why: string }[] };

/**
 * What every import step gets: the app store (product entries), the owner store (bulk copies), the frozen sources.
 * `ownerEmail` is `--owner`: it only confirms the legacy account marked owner. `work` (the engine, for the settle runs the
 * routing stage spawns) and `connections` (each event connection's source and account, which legacy events do not carry)
 * are what the cutover verb passes for the event stages; a stage that needs one stops by name without it.
 */
export type StepCtx = { store: Store; owner: Store; ws: WorkspaceId; src: LegacySources; stage: Stage; now(): Date; dumpSchema: DumpSchema; settings: Settings; ownerEmail?: string; work?: WorkDeps; writes?: Writes; modules?: ModuleImports; connections?: Record<string, { source: string; account: string }> } & ExtraCtx;
/**
 * `runnerLogs`: the staged legacy runner logs (run transcripts); `legacyVault`: a copy of legacy's vault, `vault` the new
 * one it maps into and `credentials` the module host's entries that carry legacy's sign-ins and keys (the tail stage);
 * `archived`: what the cutover verb kept in the legacy archive (the tail lists it and files its report).
 */
/** One item the cutover verb kept in the legacy archive (archive.ts): its path there, the legacy path, its size and probable module. */
export type ArchivedItem = { path: string; from: string; size: number; module: string | null; tables?: string[] | undefined };
export type ExtraCtx = { archived?: ArchivedItem[]; runnerLogs?: string; legacyVault?: string; vault?: { get(name: string): string | undefined; put(name: string, value: string): void }; credentials?: CredentialsPort; appHost?: AppHostFacts; ciRunners?: string; localPins?: LocalPins };
/** The held kernel's module host for the local modules: `place` puts one, from the staged instance copy at the pinned commit, in
 * its pin store (modhost `placeLocal`); `load` has it converge on the saved pins once (the held kernel starts no module itself). */
export type LocalPins = { place(name: string, from: { module: string; rules: string }): { dir: string; digest: string } | { refused: string }; load(): Promise<unknown> };
/** What the host tells the import about legacy's apps (names only): `apps.ts` `AppHost`. */
export type AppHostFacts = { secrets: string[]; volumes: { app: string; name: string; kind: "volume" | "dir"; target: string | null }[] };
/**
 * `must`: the move stops when this step fails. Only for what the new core cannot be used or trusted without: the owner's sign-in, the
 * agents and tasks, the limits and pauses on what agents and app users may do, what keeps an old event from being acted on again, and Aiden's own keys. Any
 * other step that fails is left behind: listed, and Aiden finishes it after the move (finish.ts).
 */
export type ImportStep = { name: string; stage: Stage; must?: true; run(ctx: StepCtx): Promise<Counts> };

/** What the import needs of the held kernel's module host. */
export type CredentialsPort = {
  /** Every loaded module's manifest, by name (the connections map is derived from them). */
  manifests(): Map<string, Manifest>;
  /** The release's own (official) modules among them: the only ones legacy's keys and sign-ins are carried to. */
  official(): Map<string, Manifest>;
  /** The connection as the kernel holds it now (its address with the settings put in), or none when no loaded module serves it. */
  decl(connection: string): Connection | undefined;
  /** The destination a token for this connection is bound to (`credentials.put` stamps it). */
  binding(connection: string): Binding;
  /** The folded binding an older sign-in saved (the borrower fingerprint hashed into the tenant), or none when it borrows nothing. */
  folded(connection: string): Binding | undefined;
  /** The connection's own destination, without what its borrowers add (the tenant headers a legacy sign-in was made under). */
  destination(connection: string): Binding;
  put(connection: string, account: string, token: StoredToken): Promise<boolean>;
  saveSecret(module: string, name: string, value: string): Promise<{ ok: true } | { kind: "refused"; why: string }>;
  /**
   * The connection's declared health read, as the owner's own read; never reached for a token about to expire. `skipped` when
   * the kernel did not send it (the tool not listed yet while held, a transport its client does not read): only a vendor's
   * answer is a failure.
   */
  probe(connection: string, tool: string, args: unknown): Promise<{ kind: "ok" | "skipped" | "failed"; why?: string }>;
  /** The wait before the kernel's view of a saved setting is read again, and before a failed probe is retried (real time by default). */
  pause?(ms: number): Promise<void>;
};
export type Binding = Pick<StoredToken, "endpoint" | "resource" | "tenant" | "auth" | "borrowers">;

