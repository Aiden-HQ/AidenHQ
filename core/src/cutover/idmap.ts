import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// `cutover.idmap(kind, legacy_id) → new_id`: every import step is an upsert keyed through it, so a stage that runs again
// finds what it made the first time and changes nothing.

const NewId = z.object({ new_id: z.string() });

/** The idmap kinds every step shares, so one step finds what another imported. */
export const KIND = {
  user: "user",
  agent: "agent",
  project: "project",
  task: "task",
  comment: "comment",
  attachment: "attachment",
  // A carried sign-in: the legacy file and account → `<connection>/<account>` (credentials.ts).
  credential: "credential",
  // A carried app secret (apps.ts): `apps/<app>/<KEY>` in both vaults.
  app_secret: "app_secret",
  // A carried shared host: the app → its host (apps.ts).
  app_share: "app_share",
} as const;

export async function mapped(tx: Tx, ws: WorkspaceId, kind: string, legacy: string): Promise<string | undefined> {
  const { rows } = await tx.query("select new_id from cutover.idmap where workspace_id = $1 and kind = $2 and legacy_id = $3", [ws, kind, legacy]);
  return rows[0] ? NewId.parse(rows[0]).new_id : undefined;
}

/**
 * The new id for a legacy one: the recorded one when this legacy row was imported before, else the one `make` creates in
 * this transaction, recorded with it. `make` runs at most once per legacy id.
 */
export async function upsertMapped(tx: Tx, ws: WorkspaceId, kind: string, legacy: string, make: () => Promise<string>): Promise<{ id: string; fresh: boolean }> {
  // Two stages never run at once (the cutover verb holds its flock), so a lookup then an insert under this lock is enough.
  await tx.query("select pg_advisory_xact_lock(hashtext('cutover.idmap:' || $1 || ':' || $2 || ':' || $3))", [ws, kind, legacy]);
  const had = await mapped(tx, ws, kind, legacy);
  if (had !== undefined) return { id: had, fresh: false };
  const id = await make();
  await tx.query("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, $2, $3, $4)", [ws, kind, legacy, id]);
  return { id, fresh: true };
}

/** Lists one legacy item in the import report (a drop, a gap, a reassignment), once per kind and ref. */
/** One report row per item; a changed reason is a new finding, dated now. */
export async function listed(tx: Tx, ws: WorkspaceId, stage: "pre" | "final" | "tail", item: { kind: string; ref: string; why: string }): Promise<void> {
  await tx.query(
    "insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, $2, $3, $4, $5) on conflict (workspace_id, kind, ref) do update set why = excluded.why, at = case when report.why = excluded.why then report.at else excluded.at end",
    [ws, item.kind, item.ref, item.why, stage],
  );
}

/** The report's kind for a part of the move that failed: the move goes on without it, legacy's copy stays on the server, and Aiden's follow-up task names it. */
export const LEFT_BEHIND = "left_behind";
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 600);
/** Lists one part of the move that failed. `ref` starts with its step (`tail.modules: intake`), so running that step again clears it. */
export const leave = (tx: Tx, ws: WorkspaceId, stage: "pre" | "final" | "tail", ref: string, e: unknown): Promise<void> => listed(tx, ws, stage, { kind: LEFT_BEHIND, ref, why: reason(e) });
/** An idempotent part of the import, run once more when it fails: a restart or a timeout is not a reason to leave data behind. */
export const twice = async <T>(run: () => Promise<T>): Promise<T> => run().catch(run);
