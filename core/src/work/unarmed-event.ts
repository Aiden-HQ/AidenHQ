import { z } from "zod";
import type { Actor, AgentId, TaskId } from "../kinds/index.ts";
import type { Logged } from "../events/index.ts";
import { episodeKey } from "./unarmed-sql.ts";
import { Selector } from "@aidenhq/core-sdk";
import { moduleSelects } from "./subscribe/deliver.ts";
import { emit, type W } from "./tasks.ts";
import { recordEffect } from "../engine/index.ts";

/** The event a module filing the task is told through (core/src/work/subscribe/deliver.ts delivers it only to that module). */
export const UNARMED_EVENT = "task.unarmed";

/** Why the task has nothing armed: `idle` (its run ended with nothing left to carry it on), `parked` (its run failed and waits for input or a retry),
 *  `refused` (its run was refused and parked). */
export type UnarmedWhy = "idle" | "parked" | "refused";
type UnarmedFact = { task: TaskId; agent: AgentId; number: number; item: string; gen: number; why: UnarmedWhy; reason?: string };

/** Whether an active subscription of `module` selects this event, by the very function delivery uses (an unsubscribed module is no recipient). */
const reads = async (w: W, module: string, event: Logged): Promise<boolean> => {
  const { rows } = await w.tx.query("select filter from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = $2 and state = 'active'", [w.ws, module]);
  return rows.some((r) => {
    const filter = Selector.safeParse(r.filter);
    return filter.success && moduleSelects(event, filter.data, module) !== undefined;
  });
};

const sourceIdOf = (f: UnarmedFact) => `${UNARMED_EVENT}:${f.item}:${f.gen}`;

const bodyOf = (module: string, f: UnarmedFact) => ({ module, agent: f.agent, number: f.number, item: f.item, why: f.why, ...(f.reason ? { reason: f.reason.slice(0, 1000) } : {}) });

/** The module whose own subscriber filed the task, when it reads `task.unarmed`; else undefined (the task's other routes apply). */
export async function unarmedFiler(w: W, f: UnarmedFact): Promise<string | undefined> {
  const { rows } = await w.tx.query("select filed_by from core.tasks where workspace_id = $1 and id = $2", [w.ws, f.task]);
  const module = z.string().nullable().parse(rows[0]?.filed_by ?? null);
  if (!module) return undefined;
  const actor: Actor = { kind: "system" };
  const event: Logged = { position: 0n, source: "core", sourceId: sourceIdOf(f), kind: UNARMED_EVENT, actor, taskId: f.task, body: bodyOf(module, f), at: w.now() };
  return (await reads(w, module, event)) ? module : undefined;
}

/** Tells the filing module (from `unarmedFiler`) once: the caller holds the item's episode claim, which this records as delivered to the module. */
export async function tellFiler(w: W, module: string, f: UnarmedFact): Promise<void> {
  await emit(w, UNARMED_EVENT, { task: f.task, actor: { kind: "system" }, body: bodyOf(module, f), sourceId: sourceIdOf(f) });
  await recordEffect(w, episodeKey(f.item), f.task, { to: "module", module });
}
