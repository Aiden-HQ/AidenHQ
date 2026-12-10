import { z } from "zod";
import type { Store, Tx } from "../store/index.ts";

// The spend limits' running total, kept in the kernel's memory (ADR 0032, owner 2026-12-10: no lock and no scan per call; a
// small overshoot is fine). `base` is the database's install-wide total as of the last reconcile; `local` is what this
// process admitted since. An admission reads base + local and adds its own amount, with no database work. A reconcile reads
// the total again in the background, never holding up a call: every 15 minutes, every minute once either limit is 80% used.
// Two calls admitted at once can both pass, so a kernel can go over a limit by about its concurrent calls times the largest call.

/** The day and month totals as the limits count them: `day` and `month` with running reservations, `spentDay` and
 * `spentMonth` only what has been spent (settled, imported). */
export type Totals = { day: number; month: number; spentDay: number; spentMonth: number };
export type MeterLimits = { dayUsd: number; monthUsd: number; timezone?: string };
export type SpendMeter = {
  /** base + local. The first read (and one after a timezone change) reads the database in the caller's transaction. */
  totals(tx: Tx, l: MeterLimits): Promise<Totals>;
  /** Counts `usd` toward today's and this month's total until a reconcile covers it: an admitted reservation, or a settled call's change from its estimate. */
  add(usd: number): void;
  /** Reads the database's total now, joining one already running. */
  reconcile(l: MeterLimits): Promise<void>;
  /** Before a refusal: the database's total read again in the caller's transaction, so a stale or over-counted total never refuses alone. */
  refresh(tx: Tx, l: MeterLimits): Promise<Totals>;
};
type ReadTotals = (tx: Tx, l: MeterLimits) => Promise<Totals>;

const EVERY_MS = 15 * 60_000;
const NEAR_EVERY_MS = 60_000;
const NEAR = 0.8;
const Sums = z.object({ day: z.coerce.number(), month: z.coerce.number(), spent_day: z.coerce.number(), spent_month: z.coerce.number() });

// `date`: the owner-day (YYYY-MM-DD in `zone`) a base or an admitted amount belongs to; a new day or month counts nothing older.
type Base = Totals & { date: string };
type Admitted = { seq: number; date: string; usd: number };
// `byDate`: `local` summed per owner-day, so a check adds up a month's days, not every amount.
type State = { zone: string; base: Base; local: Admitted[]; byDate: Map<string, number>; from: number; tried: number; reconciling?: Promise<void> | undefined };
const dateIn = (zone: string, at: number) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
const zoneOf = (l: MeterLimits) => l.timezone ?? "UTC";

export function spendMeter(store: Store, read: ReadTotals, o: { now?: () => number; log?: (msg: string, err: unknown) => void } = {}): SpendMeter {
  const now = o.now ?? Date.now;
  const log = o.log ?? ((msg, err) => console.error(msg, err));
  let state: State | undefined;
  let loading: Promise<State> | undefined;
  // Amounts in the order they were added: a read covers every one added before it began (`seq` below its `from`).
  let seq = 0;

  const readBase = async (tx: Tx, l: MeterLimits): Promise<{ base: Base; at: number; from: number }> => {
    const at = now();
    const from = seq;
    const t = await read(tx, l);
    return { base: { ...t, date: dateIn(zoneOf(l), at) }, at, from };
  };
  // A first read in the caller's transaction (no second connection), shared by every caller that arrives meanwhile.
  const load = (tx: Tx, l: MeterLimits): Promise<State> =>
    (loading ??= readBase(tx, l)
      .then((got) => (state = { zone: zoneOf(l), base: got.base, local: [], byDate: new Map(), from: got.from, tried: got.at }))
      .finally(() => void (loading = undefined)));
  // Amounts are added once their transaction committed, so one added before the read began is in the read.
  // A read that began before the one already applied (a background reconcile overtaken by a refusal's read) is dropped.
  const apply = (st: State, got: { base: Base; from: number }) => {
    if (state !== st || got.from < st.from) return;
    st.base = got.base;
    st.from = got.from;
    st.local = st.local.filter((a) => a.seq >= got.from);
    st.byDate = new Map();
    for (const a of st.local) st.byDate.set(a.date, (st.byDate.get(a.date) ?? 0) + a.usd);
  };
  const reconcile = (st: State, l: MeterLimits): Promise<void> =>
    (st.reconciling ??= store
      .tx((tx) => readBase(tx, l))
      .then((got) => apply(st, got))
      // Fail open: the last total and what was admitted since keep deciding, so a database hiccup never stops the fleet.
      .catch((err: unknown) => log("spend: reconciling the spend total failed; the limits keep the last total", err))
      .finally(() => void (st.reconciling = undefined)));

  // base + local for the owner's current day and month; `kick` starts a reconcile when one is due.
  const sum = (st: State, l: MeterLimits, kick: boolean): Totals => {
    const t = now();
    const today = dateIn(st.zone, t);
    const month = today.slice(0, 7);
    const sameDay = st.base.date === today;
    const sameMonth = st.base.date.slice(0, 7) === month;
    let day = sameDay ? st.base.day : 0;
    let total = sameMonth ? st.base.month : 0;
    for (const [date, usd] of st.byDate) {
      if (date === today) day += usd;
      if (date.slice(0, 7) === month) total += usd;
    }
    const out = { day, month: total, spentDay: sameDay ? st.base.spentDay : 0, spentMonth: sameMonth ? st.base.spentMonth : 0 };
    const near = out.day >= NEAR * l.dayUsd || out.month >= NEAR * l.monthUsd;
    // A new owner-day reads again soon too; a failed read is tried again on the same schedule.
    // A clock that moved back (a test's, a corrected host's) makes a read due at once.
    if (kick && (t < st.tried || t - st.tried >= (near || !sameDay ? NEAR_EVERY_MS : EVERY_MS))) {
      st.tried = t;
      void reconcile(st, l);
    }
    return out;
  };

  return {
    async totals(tx, l) {
      const st = state && state.zone === zoneOf(l) ? state : await (loading ?? load(tx, l));
      return sum(st, l, true);
    },
    async refresh(tx, l) {
      const st = state && state.zone === zoneOf(l) ? state : await (loading ?? load(tx, l));
      // A savepoint keeps a failed read from aborting the caller's transaction; the refusal then stands on the last total.
      try {
        await tx.query("savepoint spend_refresh");
        apply(st, await readBase(tx, l));
        await tx.query("release savepoint spend_refresh");
      } catch (err) {
        await tx.query("rollback to savepoint spend_refresh").catch(() => undefined);
        log("spend: reading the spend total before a refusal failed; the limits keep the last total", err);
      }
      return sum(st, l, false);
    },
    add(usd) {
      if (!state || !Number.isFinite(usd) || usd === 0) return;
      const date = dateIn(state.zone, now());
      state.local.push({ seq: seq++, date, usd });
      state.byDate.set(date, (state.byDate.get(date) ?? 0) + usd);
    },
    async reconcile(l) {
      if (state) await reconcile(state, l);
    },
  };
}

export const parseTotals = (row: unknown): Totals => {
  const s = Sums.parse(row);
  return { day: s.day, month: s.month, spentDay: s.spent_day, spentMonth: s.spent_month };
};
