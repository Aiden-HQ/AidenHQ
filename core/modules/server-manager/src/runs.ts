// What the tools share when they reach the service and the run records: one machine's live check, a bound on a slow step, and the
// settling of a finished run (its outcome, the pending reboot it concerns and its slot, in one transaction).
import { isMap } from "@aidenhq/core-sdk";
import type { HostApi } from "@aidenhq/core-sdk";
import type { Machine } from "../service/src/config.ts";
import { ok, svc, noServers } from "./service.ts";
import * as db from "./store.ts";
import { type Row } from "./store.ts";

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Bounds one slow step: a check that outlasts its share of the call's budget fails on its own, so one server never holds the rest of the fleet. */
export async function bounded<T>(ms: number, what: string, fn: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([fn(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** One machine's live check, recorded as its status row. Failure is a result, never a throw. */
export async function checkOne(ctx: HostApi, m: Machine, refresh: boolean): Promise<Row> {
  const r = ok(await svc(ctx, "POST", "/check", { name: m.name, refresh }), `checking ${m.name}`);
  const row = isMap(r.row) ? r.row : { name: m.name, state: "failed" };
  await db.putStatus(ctx.db.query, { machine: m.name, row, fingerprint: str(r.fingerprint) ?? null });
  // A reboot the host already needs enters the machine's reboot flow; an id already noted keeps its clock and offered mark.
  const pending = isMap(r.reboot) ? str(r.reboot.pending_id) : undefined;
  if (r.ok === true && pending) await db.notePending(ctx.db.query, m.name, pending, { fingerprint: str(r.fingerprint) ?? null });
  else if (r.ok === true && isMap(r.reboot) && r.reboot.needed === false) await db.dropPending(ctx.db.query, m.name);
  return r;
}

/** Applies a finished run's outcome, the pending reboot it concerns and its slot in one transaction, guarded by the run's move out of `running`: a second settle changes nothing. */
export async function settle(ctx: HostApi, run: db.RunRow, outcome: Row): Promise<void> {
  await ctx.db.tx(async ({ query: q }) => {
    if (!(await db.finishRun(q, run.id, "done", outcome))) return;
    const machine = run.machine;
    const pending = str(outcome.pending_id);
    if (run.action === "reboot" && outcome.ok === true) await db.dropPending(q, machine);
    // A deferred run keeps its pending id and fingerprint and its expiry, but is offered again when the next window opens.
    else if (pending && (outcome.ok === true || outcome.refused === "deferred")) await db.notePending(q, machine, pending, { fingerprint: str(outcome.fingerprint) ?? null, reoffer: outcome.refused === "deferred" });
    if (run.slot) {
      const [kind, slot] = run.slot.split("|");
      // A patch the window closed on installed nothing: its slot is due again, and the schedule offers it once a window is open.
      if (kind && slot) await (outcome.refused === "deferred" && run.action === "patch" ? db.releaseSlot(q, { machine, kind, slot }) : db.finishSlot(q, { machine, kind, slot }, outcome.ok === true, str(outcome.text)?.split("\n")[0] ?? "run finished"));
    }
  });
}

/** Asks the service about every run still marked running and records the ones that finished. */
export async function syncRuns(ctx: HostApi): Promise<void> {
  const running = await db.runningRuns(ctx.db.query);
  for (const run of running) {
    // A run still being submitted is the service's to answer after the POST returns: only a submitted run it does not know was cut off, and one never submitted is given ten minutes.
    if (!run.submitted && run.age_s < 600) continue;
    // The service is asked while it answers: a removed server list is saved before the host has stopped it.
    const r = await svc(ctx, "GET", `/runs/${run.id}`).catch(async (e: unknown) => {
      if (!(await noServers(ctx))) throw e;
    });
    // Stopped with the last server: nothing is left to finish the run.
    if (!r) {
      await db.finishRun(ctx.db.query, run.id, "interrupted", null);
      continue;
    }
    if (r.body.state === "done" && isMap(r.body.outcome)) await settle(ctx, run, r.body.outcome);
    else if (r.body.state === "interrupted" || r.status === 404) await db.finishRun(ctx.db.query, run.id, "interrupted", null);
  }
}
