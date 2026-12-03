// Routines that need connections (module.yaml `needs:`, docs/design/featureful-start.md): their schedules fire only while every
// connection they need is ready, so a new install has no empty or failing runs and a routine starts by itself once the owner
// connects what it needs. This reconciler alone owns `enabled` on those routines' compiled schedule triggers (setup creates
// them disabled and never re-enables them); the owner's pause stays the routine's status. Paperclip files a scheduled run's
// task before the kernel sees it, so the gate sits on the trigger: a waiting tick makes no task at all.
// A connection is ready when its /healthz answers ok with no state; it waits on `state: "missing"` (not connected) or
// `"empty"` (connected, nothing to work on yet). Any other answer (unreachable, a failure) leaves the triggers as they are.
// An expired sign-in is not a wait: the run's failing call records the need and the owner's digest names it (connection-state.ts).
import type { Log } from "./factlog.ts";

/** Paperclip routine id -> what it needs and the labels of its compiled schedules (setup writes it to the grants table). */
export type RoutineNeeds = Record<string, { needs: string[]; schedules: string[] }>;
type Trigger = { id?: string; kind?: string; label?: string | null; enabled?: boolean; cronExpression?: string | null; timezone?: string | null };
type Api = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: unknown }>;
/** A connection's /healthz answer, or undefined when it has no service to ask. */
type Probe = (connection: string) => Promise<{ ok: boolean; state?: string } | undefined>;

export const WAITING_STATES = ["missing", "empty"];

export function createRoutineNeeds(o: { needs: () => RoutineNeeds; probe: Probe; api: Api; log?: Log }) {
  const log = o.log ?? (() => {});
  let running: Promise<void> | undefined;
  async function pass(): Promise<void> {
    const verdicts = new Map<string, Promise<"ready" | "waiting" | "unknown">>();
    const verdict = (c: string) => {
      if (!verdicts.has(c)) verdicts.set(c, o.probe(c).then((h) => (h && WAITING_STATES.includes(h.state ?? "") ? "waiting" : h?.ok && !h.state ? "ready" : "unknown"), () => "unknown" as const));
      return verdicts.get(c)!;
    };
    for (const [id, r] of Object.entries(o.needs())) {
      try {
        const seen = await Promise.all(r.needs.map(verdict));
        if (seen.includes("unknown") && !seen.includes("waiting")) continue;
        const on = seen.every((v) => v === "ready");
        const got = await o.api("GET", `/api/routines/${encodeURIComponent(id)}`);
        if (got.status !== 200) { log("routine needs: the routine couldn't be read", { routine: id, status: got.status }); continue; }
        const triggers = ((got.json as { triggers?: Trigger[] }).triggers ?? []).filter((t) => t.kind === "schedule" && t.id && r.schedules.includes(t.label ?? ""));
        for (const t of triggers.filter((x) => Boolean(x.enabled) !== on)) {
          // Turning on re-saves the schedule, which moves its next run to the next tick from now: no catch-up of the ticks it waited.
          const body = on ? { cronExpression: t.cronExpression, ...(t.timezone ? { timezone: t.timezone } : {}), enabled: true } : { enabled: false };
          const w = await o.api("PATCH", `/api/routine-triggers/${encodeURIComponent(t.id!)}`, body);
          log(w.status < 300 ? "routine needs: schedule switched" : "routine needs: the schedule couldn't be switched", { routine: id, schedule: t.label, on, status: w.status });
        }
      } catch (e) {
        log("routine needs: the routine wasn't reconciled; the next pass retries", { routine: id, err: String((e as Error).message ?? e).slice(0, 300) });
      }
    }
  }
  return {
    /** One pass over every routine with needs (a pass already running is joined, then one more runs for the newest state). */
    reconcile(): Promise<void> {
      const next = (running ?? Promise.resolve()).then(pass, pass).finally(() => { if (running === next) running = undefined; });
      running = next;
      return next;
    },
  };
}
export type RoutineNeedsReconciler = ReturnType<typeof createRoutineNeeds>;
