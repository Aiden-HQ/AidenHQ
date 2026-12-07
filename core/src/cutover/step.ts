import type { WorkspaceId } from "../kinds/index.ts";
import type { Settings } from "../settings/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";
import type { CredentialsPort } from "./credentials.ts";
import type { LegacySources } from "./legacy.ts";

// The shape every import step shares, apart from the entry so the steps and the entry import it without a cycle.

/** The DDL of one legacy warehouse schema; the cutover verb runs `pg_dump` from the release's Postgres image (plan Tech Stack). */
export type DumpSchema = (legacyUrl: string, schema: string) => Promise<string>;
/**
 * What the cutover needs of the module host (plan Task 7): each loaded module's declared legacy files, the directory its
 * worker reads read-only (`dir` on the host, `at` as the worker sees it) and the call into the module.
 */
export type ModuleImports = {
  files(module: string): readonly string[] | undefined;
  // Where the module's worker reads staged files read-only (`dir` on the host, `at` as the worker sees it); no other
  // module's worker sees it.
  stage(module: string): { dir: string; at: string } | undefined;
  invoke(module: string, input: unknown): Promise<{ ok: true; value: unknown } | { error: string; why: string }>;
};
export type Stage = "pre" | "final" | "tail";
export type Counts = { legacy: number; imported: number; dropped: Record<string, number> };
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
 * one it maps into and `credentials` the module host's entries that carry legacy's sign-ins and keys (the tail stage).
 */
export type ExtraCtx = { runnerLogs?: string; legacyVault?: string; vault?: { get(name: string): string | undefined; put(name: string, value: string): void }; credentials?: CredentialsPort };
export type ImportStep = { name: string; stage: Stage; run(ctx: StepCtx): Promise<Counts> };
