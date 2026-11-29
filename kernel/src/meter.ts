// Metering at admission: an engine that calls its vendor itself (no `gateway: true` in its engines.json entry, e.g. Claude Code on
// the owner's plan) spends where the gateway can't see it, so its job holds an amount against every spend limit before it starts
// (the gateway's hold, under the job's run id), passes it on as the engine's budget (budget_usd, with headroom), and settles it
// exactly once from what the engine reports (usage events' cost_usd, summed on the job row): the cost seen since the hold, or the
// hold itself when the run ended without a result (killed, lost), or nothing for a job that never started. A session settles
// and holds again at each turn's result, so its spend lands on the day it was made and no hold stands for days.
//
// The hold is the job row's (`hold`: its key, amount, who it is for and the usage at the time), claimed with a compare-and-set
// before it is settled, so the job's end, the start-up pass and a session's turn never settle it twice. It survives a kernel
// restart: the next kernel's sweep closes the gateway row at the hold, and the settlement corrects it from either state.
import type { DatabaseSync } from "node:sqlite";
import { JobError } from "./jobs.ts";
import { readEngines, type SandboxConfig } from "./sandbox.ts";

/** What a job may spend before it settles (an API-equivalent estimate on a plan). */
export const METERED_HOLD_USD = 10;
/** The headroom over the expected spend the engine's budget gets (its own accounting can trail the result's): the hold covers it. */
export const HEADROOM = 1.2;
/** Metered jobs at once (sessions apart: their own max_parallel bounds them), so plan calls through the gateway (an advisor) still go. */
export const METERED_JOBS_MAX = 2;

type Usage = { input: number; cached: number; output: number; cost?: number; n?: number };
type Who = { runKey: string; agentId: string; runId: string; issueId: string; perpetual: boolean };
type Hold = { key: string; usd: number; model: string; who: Who; base: Usage };

/** The gateway as the meter uses it (main.ts: the gateway once it exists). */
export type MeterGateway = {
  hold(w: Who, usd: number, model: string): { key: string; usd: number };
  settleHold(key: string, u?: { input: number; cached: number; output: number; costUsd?: number; model: string }): void;
  /** A failed run's vendor error (the engine's CLI's own words, never the agent's) as the active provider's error kind (its adapter's classify). */
  classify(text: string): { kind: string; resetAt?: string } | undefined;
  pause(kind: "quota" | "auth", until?: string): void;
};

export function createMeter({ db, cfg, gateway, log, holdUsd = METERED_HOLD_USD }: {
  db: DatabaseSync; cfg: Pick<SandboxConfig, "enginesFile">; gateway: () => MeterGateway | undefined;
  log: (msg: string, fields?: Record<string, unknown>) => void; holdUsd?: number;
}) {
  const metered = (engine: string) => { const e = readEngines(cfg)[engine]; return Boolean(e && e.gateway !== true); };
  const row = (id: string) => db.prepare("SELECT state, log, profile, agent, task, engine, authority, vendor_error, usage, hold FROM jobs WHERE id = ?").get(id) as Record<string, string | null> | undefined;
  const usageOf = (r: { usage?: string | null }): Usage => ({ input: 0, cached: 0, output: 0, cost: 0, n: 0, ...(r.usage ? JSON.parse(r.usage) : {}) });
  /** A turn's hold a transient refusal (calls in flight, the gateway not up) kept from being taken at its turn's end: jobs.ts
   * retries begin() on a later tick, and its base is the settled turn's, so the spend since that settlement still lands in the
   * ledger. Only the cap's own refusal (over) discards it. */
  const pending = new Map<string, Hold>();

  /** A new hold for the job (refused: 402 at a spend limit, 503 when calls in flight hold the rest), kept on its row. */
  function take(id: string, who: Who, model: string, base: Usage): Hold {
    const g = gateway();
    if (!g) throw new JobError(503, "meter-unavailable", "the model gateway isn't up yet; the job starts on the next tick");
    let h;
    try { h = g.hold(who, holdUsd * HEADROOM, model); } catch (e) {
      const err = e as { status?: number; type?: string; message: string };
      throw new JobError(err.status === 402 ? 429 : 503, err.status === 402 ? "over-cap" : "spend-held", err.message);
    }
    // The engine's budget is in whole cents: a hold below one would start the run without one. The rest of the limit is too little.
    if (h.usd < 0.01) {
      g.settleHold(h.key, { input: 0, cached: 0, output: 0, costUsd: 0, model });
      // A 503, as for calls in flight holding the rest: the job is tried again on a later tick (the cap itself refuses with a 402).
      throw new JobError(503, "spend-held", "less than a cent is left under the spend limits for now");
    }
    const hold: Hold = { key: h.key, usd: h.usd, model, who, base };
    db.prepare("UPDATE jobs SET hold = ? WHERE id = ?").run(JSON.stringify(hold), id);
    return hold;
  }

  /**
   * Settles the row's hold once: claimed first (its exact text), then settled at `u` (no usage: at the hold). False when there was
   * nothing to settle or the gateway isn't up (the start-up pass tries again).
   */
  function settle(id: string, at: (h: Hold, r: Record<string, string | null>) => Usage | undefined | "zero"): boolean {
    const r = row(id);
    const g = gateway();
    if (!r?.hold || !g) return false;
    const h = JSON.parse(r.hold) as Hold;
    const u = at(h, r);
    // The ledger first, then the row's reference: a crash between them leaves the hold findable, and a second settle of a row the
    // ledger already closed `ok` is a no-op there (all of this runs without an await, so nothing interleaves in this process).
    g.settleHold(h.key, u === "zero" ? { input: 0, cached: 0, output: 0, costUsd: 0, model: h.model } : u && { input: u.input, cached: u.cached, output: u.output, costUsd: u.cost ?? 0, model: h.model });
    return db.prepare("UPDATE jobs SET hold = NULL WHERE id = ? AND hold = ?").run(id, r.hold).changes === 1;
  }
  /** What the run used since the hold was taken, when it reported a result since; else undefined (the hold stands). */
  const since = (h: Hold, r: Record<string, string | null>): Usage | undefined => {
    const u = usageOf(r);
    if ((u.n ?? 0) <= (h.base.n ?? 0)) return undefined;
    return { input: u.input - h.base.input, cached: u.cached - h.base.cached, output: u.output - h.base.output, cost: Math.max(0, (u.cost ?? 0) - (h.base.cost ?? 0)) };
  };

  return {
    metered,
    /** Metered jobs live now other than `id` (sessions apart). */
    live: (id: string) => {
      const kinds = Object.entries(readEngines(cfg)).filter(([, e]) => e.gateway !== true).map(([k]) => k);
      if (!kinds.length) return 0;
      return (db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE state IN ('admitted', 'running') AND profile IS NOT 'session' AND id != ? AND engine IN (${kinds.map(() => "?").join(", ")})`).get(id, ...kinds) as { n: number }).n;
    },
    /** boxes.ts launch, before anything else: the job's hold. */
    hold(job: { id: string; agent: string; task: string; perpetual: boolean; model: string }) {
      return take(job.id, { runKey: `job:${job.id}`, agentId: job.agent, runId: job.id, issueId: job.task, perpetual: job.perpetual }, job.model, usageOf({})).usd;
    },
    /** The budget a started run gets: its whole hold, headroom included, which the spend limits' room bounded (none: not metered). */
    budget(id: string): number | undefined {
      const h = row(id)?.hold;
      return h ? Math.floor((JSON.parse(h) as Hold).usd * 100) / 100 : undefined;
    },
    /** A launch that never started its run: its hold goes back whole. */
    release(id: string) {
      const r = row(id);
      if (r?.hold && !r.log) settle(id, () => "zero");
    },
    /**
     * A session's turn ended (jobs.ts, on its result): settled at what it cost. A turn already asked for (`more`: a comment the
     * engine queued while this one ran) is held again now, for the turn about to start; an idle session holds nothing, so the
     * rest of the limit stays spendable and the next message is held in its own spend period (begin). A session stopped mid-turn
     * reports nothing, so that turn settles at the hold. Only the cap's refusal (over) stops the session: a transient one (wait)
     * leaves it alive and the hold is retried on a later tick, like begin's.
     */
    turn(id: string, more = false): "taken" | "over" | "wait" {
      const r = row(id);
      if (!r?.hold || r.profile !== "session") return "taken";
      const h = JSON.parse(r.hold) as Hold;
      const d = since(h, r);
      if (!d || !settle(id, () => d)) return "taken";
      // A turn that cost nothing is the session going idle for good (the engine says so as it stops between turns), and an idle
      // session holds nothing until it is asked again (begin).
      if (!more || !(d.cost || d.input || d.cached || d.output)) return "taken";
      try {
        take(id, h.who, h.model, usageOf(r));
        return "taken";
      } catch (e) {
        // Only the cap itself (a 429 from take's 402) stops the session; a 503 is "for now", so its hold waits for a later tick.
        const over = (e as { code?: string }).code === "over-cap";
        if (over) pending.delete(id); else pending.set(id, { ...h, base: usageOf(r) });
        log(over ? "a session's next turn has no room under the spend limits: its job stops" : "a session's next turn is held up for now: its hold is retried", { job: id, err: (e as Error).message });
        return over ? "over" : "wait";
      }
    },
    /**
     * A session is asked for a new turn (jobs.ts send, before the comment reaches its inbox): its hold, unless one already stands
     * for the turn under way, reserved now — in this turn's day and under this turn's budget, never left standing while it sat
     * idle. `over`: the cap itself has no room, so the job stops, as it does at admission. `wait`: a transient hold refused it
     * (calls in flight hold the rest, the gateway isn't up): the job lives and the comment simply waits, as it does for a busy run.
     */
    begin(id: string): "taken" | "over" | "wait" {
      const r = row(id);
      if (!r || r.profile !== "session" || r.hold || !metered(String(r.engine ?? ""))) return "taken";
      const model = (() => { try { return String((JSON.parse(String(r.authority ?? "{}")) as { model?: unknown }).model ?? ""); } catch { return ""; } })();
      // A turn whose hold a transient refusal delayed keeps the base it was first asked with, so the spend since then is settled.
      const due = pending.get(id);
      try {
        take(id, due?.who ?? { runKey: `job:${id}`, agentId: String(r.agent ?? ""), runId: id, issueId: String(r.task ?? ""), perpetual: true }, due?.model ?? model, due?.base ?? usageOf(r));
        pending.delete(id);
        return "taken";
      } catch (e) {
        // Only the cap itself (a 429 from take's 402) means the job should stop; a 503 is "for now" and settles on a retry.
        const over = (e as { code?: string }).code === "over-cap";
        if (over) pending.delete(id);
        log(over ? "a session's next turn has no room under the spend limits: its job stops" : "a session's next turn is held up for now: the comment waits", { job: id, err: (e as Error).message });
        return over ? "over" : "wait";
      }
    },
    /**
     * A job ended (jobs.ts, before its job.ended fact reads the ledger; and the start-up pass for jobs that ended while no kernel
     * followed them): its hold settled at
     * the cost since it was taken, at the hold without a result, at nothing when it never started. A run whose vendor error (its
     * CLI's own error result, kept apart from the agent's final words, which any input can shape) is the provider's plan limit or a
     * lost sign-in pauses the provider (once: the gateway's pause is idempotent). Free text is never classified.
     */
    end(id: string) {
      const r = row(id);
      if (!r) return;
      pending.delete(id);
      if (r.hold) settle(id, (h, rr) => (rr.log ? since(h, rr) : "zero"));
      // Whether or not a hold was left (a session's failed turn settled at its result), the vendor's own error decides a pause.
      // Only an engine that calls its vendor itself reports one: a gateway engine's vendor errors reach the gateway directly.
      if (!r.vendor_error || !metered(String(r.engine))) return;
      try {
        const k = gateway()?.classify(r.vendor_error);
        if (k && (k.kind === "quota" || k.kind === "auth")) gateway()!.pause(k.kind, k.resetAt);
      } catch (e) {
        log("a metered job's failure couldn't be classified", { job: id, err: (e as Error).message });
      }
    },
    /** Every ended job whose hold is still on its row (it ended while no kernel, or no gateway, could settle it). */
    sweep() {
      for (const { id } of db.prepare("SELECT id FROM jobs WHERE hold IS NOT NULL AND state NOT IN ('admitted', 'running')").all() as { id: string }[]) settle(id, (h, rr) => (rr.log ? since(h, rr) : "zero"));
    },
  };
}
export type Meter = ReturnType<typeof createMeter>;
