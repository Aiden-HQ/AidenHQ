// What the module's own events ask for. A verdict (`security.judged`) is database only and asks for the work pass (the tick and
// `security.due`), which alone calls out.
import { isMap, type Effect, type HostApi } from "@aidenhq/core-sdk";
import { fileFixes } from "./fixes.ts";
import { advance, type CallEffect } from "./rounds.ts";
import { closeOld, keepOwners } from "./switchover.ts";

/** The fix tasks owed, then the scan: a scan that can't move on holds back no fix that is owed. */
async function work(ctx: HostApi, position: string): Promise<(Effect | CallEffect)[]> {
  await keepOwners(ctx);
  const fixes = [...(await fileFixes(ctx, position)), ...(await closeOld(ctx, position))];
  try {
    return [...fixes, ...(await advance(ctx, position))];
  } catch (e) {
    if (!fixes.length) throw e;
    console.error(`security: the scan could not move on: ${e instanceof Error ? e.message : String(e)}`);
    return fixes;
  }
}

export async function onSecurity(input: unknown, ctx: HostApi): Promise<(Effect | CallEffect)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isMap) : [];
  const last = events[events.length - 1];
  if (!last) return [];
  const position = String(last.position);
  // The kernel delivers a verdict's event apart from the work pass's.
  return last.kind === "security.judged" ? [{ position, kind: "emit", event: "security.due", body: {} }] : work(ctx, position);
}
