import { createHash } from "node:crypto";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

export { cleanupLag, engineUpkeep } from "./upkeep.ts";
export { handler, isEngineControl, startEngine, waitName, type Engine, type Handler, type Json, type StepCtx } from "./bind.ts";

// The logical identity of an effect: the work item and the step name, never the run, so every retry and contract
// successor of the item finds the same record.
export const effectKey = (item: string, name: string) => createHash("sha256").update(`${item}:${name}`).digest("hex");

// Claims a local step's effect key; on a rerun returns the recorded reference instead, so the step acts once.
export async function claimEffect(w: { tx: Tx; ws: WorkspaceId }, key: string, item: string, kind: string): Promise<{ fresh: true } | { fresh: false; ref: string; result: unknown }> {
  const ins = await w.tx.query(
    "insert into core.effects (workspace_id, effect_key, work_item, kind) values ($1, $2, $3, $4) on conflict do nothing",
    [w.ws, key, item, kind],
  );
  if (ins.rowCount) return { fresh: true };
  const { rows } = await w.tx.query("select ref_id, result from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, key]);
  return { fresh: false, ref: z.string().parse(rows[0]?.ref_id), result: rows[0]?.result };
}
/** True the first time `key` is claimed: an act that may happen once, whatever run asks. */
export const claimOnce = async (w: { tx: Tx; ws: WorkspaceId }, key: string, item: string, kind: string) =>
  ((await w.tx.query("insert into core.effects (workspace_id, effect_key, work_item, kind) values ($1, $2, $3, $4) on conflict do nothing", [w.ws, key, item, kind])).rowCount ?? 0) > 0;
export const recordEffect = (w: { tx: Tx; ws: WorkspaceId }, key: string, ref: string, result: unknown = null) =>
  w.tx.query("update core.effects set ref_id = $3, result = $4 where workspace_id = $1 and effect_key = $2", [w.ws, key, ref, JSON.stringify(result)]);
