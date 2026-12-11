// What a work pass hands back to the kernel (the status calls the heads owe, the tail effects kept at its position) and the event that asks for the next pass.
import { randomUUID } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import { entryOf } from "./config.ts";
import { loadConfig } from "./settings.ts";
import { statusCall, type CallEffect } from "./status.ts";
import type { Tx } from "./state.ts";

export type Head = { repo: string; number: number; head: string };

/** The status calls the heads owe now (a subscriber's own effects). A caller that stores them in the event's deliveries row passes its own `tx`, so a claimed cause comment and that row commit together. */
export async function statusFor(ctx: HostApi, heads: Head[], position: string | undefined, tx?: Tx): Promise<CallEffect[]> {
  const prs = heads.filter((x) => x.number > 0);
  if (!position || !prs.length) return [];
  const cfg = await loadConfig(ctx);
  const calls = async (t: Tx) => (await Promise.all(prs.map((x) => statusCall(t, entryOf(cfg, x.repo), x, position)))).flat();
  return tx ? calls(tx) : ctx.db.tx(calls);
}

/** Appends a batch's tail effects to the row they are returned at, in the same transaction that claims any cause comment:
 *  the row then holds exactly what the handler returns, so a replay re-files every call under its first ordinal and key. */
export async function storeTail(tx: Tx, position: string | undefined, effects: readonly object[]): Promise<void> {
  if (!position || !effects.length) return;
  await tx.query("insert into deliveries (position, effects) values ($1, $2::jsonb) on conflict (position) do update set effects = deliveries.effects || $2::jsonb", [position, JSON.stringify(effects)]);
}

export const DUE = "code-review.due";

export type Emit = { position: string; kind: "emit"; event: string; body: Record<string, never> };

/** The module's own `code-review.due` event when the work pass has something to do now: the pass runs on its own subscription (`onPostOutcome`), never in the event path. */
export async function wake(ctx: HostApi, position: string | undefined): Promise<Emit[]> {
  if (!position) return [];
  const owed = await ctx.db.query(
    `select exists (select 1 from due where ready_at <= now()) or exists (select 1 from inbox where ready_at <= now()) or exists (select 1 from stops) or exists (select 1 from owed_calls) or exists (select 1 from owed_status where pending is not null)
       or exists (select 1 from finished) or exists (select 1 from runs where check_id is null and status = 'queued')
       or exists (select 1 from runs where status = 'done' and posted = 'pending' and receipt is not null and post_position is null)
       or exists (select 1 from thread_due where ready_at <= now()) as owed`,
  );
  return owed.rows[0]?.owed === true ? [{ position, kind: "emit", event: DUE, body: {} }] : [];
}

/** Asks for the work pass from a tool (which returns no effects): queued reviews start there, never inline. */
export async function askPass(ctx: HostApi, key: string): Promise<void> {
  await ctx.events.append({ kind: DUE, sourceId: `ask:${key}:${randomUUID()}`, body: {} });
}
