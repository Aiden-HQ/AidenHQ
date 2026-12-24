import { createHash } from "node:crypto";
import type pg from "pg";
import { serialPass, steps as stepper } from "./pass.ts";

type Pool = Pick<pg.Pool, "query">;
type Row = Record<string, unknown>;
/** Binds a value into the statement being built and answers its placeholder (`$n`). */
type Bind = (value: unknown) => string;
/** The select of the rows a step works on now. Undefined, before anything is bound, while there can be none (what it needs is off, or it waits on a time held in memory). */
export type DueRows = (bind: Bind) => string | undefined;

/**
 * One kind of timed work in a lane. A `due` step is handed the rows its select finds and nothing else, and the check asks
 * that same select, so work the check cannot see cannot run either. An `everyMs` step is upkeep on a clock kept in memory.
 */
export type DueStep = {
  name: string;
  /** False: the step is neither asked about nor run now. */
  when?: () => boolean;
  run(rows: Row[], signal: AbortSignal): Promise<unknown>;
} & ({ due: DueRows } | { everyMs: number });

const BACKSTOP_TICKS = 60;

function statement() {
  const values: unknown[] = [];
  const bind: Bind = (value) => `$${values.push(value)}`;
  return { values, bind };
}

/** The rows due now, by the select the check asks. */
export async function dueRows(pool: Pool, due: DueRows): Promise<Row[]> {
  const { values, bind } = statement();
  const text = due(bind);
  return text === undefined ? [] : (await pool.query(text, values)).rows;
}

/**
 * The kernel's one poll: a single statement a tick asks every lane's `due` selects, and a lane passes only on yes. A lane also
 * passes when its owner kicks it (a NOTIFY), and every `backstopMs`. The clock runs while it has lanes.
 */
export function dueClock(pool: Pool, o: { tickMs?: number; backstopMs?: number } = {}) {
  const tickMs = o.tickMs ?? 1000;
  const backstopMs = o.backstopMs ?? tickMs * BACKSTOP_TICKS;
  type Lane = { kinds: string[]; everyTicks: number; kick(): void; ask(bind: Bind): string[] | "now" };
  const lanes = new Set<Lane>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticks = 0;
  let asking = false;

  const tick = () => {
    ticks++;
    const { values, bind } = statement();
    const asked: { lane: Lane; sql: string }[] = [];
    for (const lane of lanes) {
      if (ticks % lane.everyTicks !== 0) continue;
      const q = lane.ask(bind);
      if (q === "now") lane.kick();
      else asked.push(...q.map((sql) => ({ lane, sql })));
    }
    if (!asked.length) return;
    const kickAll = () => {
      for (const lane of new Set(asked.map((a) => a.lane))) lane.kick();
    };
    // The last check has no answer yet (a slow database): the lanes look for themselves, so nothing waits for it.
    if (asking) return kickAll();
    asking = true;
    const text = `select ${asked.map((a, i) => `exists (${a.sql}) as d${i}`).join(",\n")}`;
    // Named, so a connection plans it once.
    const name = `due_${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
    void pool
      .query({ name, text, values })
      .then(
        ({ rows }) => {
          for (const [i, a] of asked.entries()) if (rows[0]?.[`d${i}`] === true) a.lane.kick();
        },
        (err: unknown) => {
          if (lanes.size) console.error("the due check failed: every lane passes", err);
          kickAll();
        },
      )
      .finally(() => {
        asking = false;
      });
  };

  return {
    /** Every kind of timed work the check asks about, as `<lane>/<step>`. */
    kinds: () => [...lanes].flatMap((l) => l.kinds),
    /**
     * A serial pass over `steps`, in order; one that fails is logged and the next runs. `budgetMs` bounds each step (`steps`),
     * recorded under `log`. `everyTicks`: how often the check asks for this lane.
     */
    lane(name: string, steps: DueStep[], l: { budgetMs?: number; log?: string; everyTicks?: number } = {}) {
      const last = new Map<DueStep, number>();
      const bounded = stepper(l.log ?? name);
      const elapsed = (s: DueStep, everyMs: number) => {
        const at = last.get(s);
        const now = Date.now();
        return at === undefined || now < at || now - at >= everyMs;
      };
      const loop = serialPass(
        name,
        async () => {
          for (const s of steps) {
            if (s.when?.() === false) continue;
            if ("everyMs" in s) {
              if (!elapsed(s, s.everyMs)) continue;
              last.set(s, Date.now());
            }
            const work = async (signal: AbortSignal) => {
              const rows = "due" in s ? await dueRows(pool, s.due) : [];
              if (rows.length || "everyMs" in s) await s.run(rows, signal);
            };
            if (l.budgetMs !== undefined) await bounded(s.name, l.budgetMs, work);
            else await work(new AbortController().signal).catch((err: unknown) => console.error(`${name}: ${s.name} failed`, err));
          }
        },
        backstopMs,
      );
      const lane: Lane = {
        kinds: steps.flatMap((s) => ("due" in s ? [`${name}/${s.name}`] : [])),
        everyTicks: l.everyTicks ?? 1,
        kick: loop.kick,
        ask(bind) {
          const live = steps.filter((s) => s.when?.() !== false);
          if (live.some((s) => "everyMs" in s && elapsed(s, s.everyMs))) return "now";
          const selects = new Set(live.flatMap((s) => ("due" in s ? [s.due] : [])));
          return [...selects].flatMap((due) => due(bind) ?? []);
        },
      };
      lanes.add(lane);
      timer ??= setInterval(tick, tickMs);
      return {
        kick: loop.kick,
        run: loop.run,
        async close() {
          lanes.delete(lane);
          if (!lanes.size) {
            clearInterval(timer);
            timer = undefined;
          }
          await loop.close();
        },
      };
    },
  };
}
export type DueClock = ReturnType<typeof dueClock>;
