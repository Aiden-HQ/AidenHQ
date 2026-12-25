import { z } from "zod";
import { dayIn } from "../schedule/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { log as kernelLog } from "../kinds/index.ts";

// The spend limits' total, kept in the kernel's memory (ADR 0032, owner 2026-12-10: no lock and no scan per call; a small
// overshoot is fine): the database's money spent this day and month as of its last read. A check reads it with no database
// work; one a minute old is read again in the background, never holding up a call.

/** The day and month totals of money spent. */
export type Totals = { day: number; month: number };
export type MeterLimits = { dayUsd: number; monthUsd: number; timezone?: string };
export type SpendMeter = {
  /** The last read. The first one (and one after a timezone change) reads the database in the caller's transaction. */
  totals(tx: Tx, l: MeterLimits): Promise<Totals>;
  /** Reads the database's total now, joining one already running. */
  reconcile(l: MeterLimits): Promise<void>;
};
type ReadTotals = (tx: Tx, l: MeterLimits) => Promise<Totals>;

const EVERY_MS = 60_000;
const Sums = z.object({ day: z.coerce.number(), month: z.coerce.number() });

// `date`: the owner-day (YYYY-MM-DD in `zone`) a read belongs to; a new day or month counts nothing older.
type Base = Totals & { date: string };
type State = { zone: string; base: Base; tried: number; reconciling?: Promise<void> | undefined };
const zoneOf = (l: MeterLimits) => l.timezone ?? "UTC";

export function spendMeter(store: Store, read: ReadTotals, o: { now?: () => number; log?: (msg: string, err: unknown) => void } = {}): SpendMeter {
  const now = o.now ?? Date.now;
  const log = o.log ?? ((msg, err) => kernelLog("error", "policy", msg, err));
  let state: State | undefined;
  let loading: Promise<State> | undefined;

  const readBase = async (tx: Tx, l: MeterLimits): Promise<{ base: Base; at: number }> => {
    const at = now();
    return { base: { ...(await read(tx, l)), date: dayIn(zoneOf(l), at) }, at };
  };
  // A first read in the caller's transaction (no second connection), shared by every caller that arrives meanwhile.
  const load = (tx: Tx, l: MeterLimits): Promise<State> =>
    (loading ??= readBase(tx, l)
      .then((got) => (state = { zone: zoneOf(l), base: got.base, tried: got.at }))
      .finally(() => void (loading = undefined)));
  const reconcile = (st: State, l: MeterLimits): Promise<void> =>
    (st.reconciling ??= store
      .tx((tx) => readBase(tx, l))
      .then((got) => void (st.base = got.base))
      // Fail open: the last total keeps deciding, so a database hiccup never stops the fleet.
      .catch((err: unknown) => log("spend: reconciling the spend total failed; the limits keep the last total", err))
      .finally(() => void (st.reconciling = undefined)));

  return {
    async totals(tx, l) {
      const st = state && state.zone === zoneOf(l) ? state : await (loading ?? load(tx, l));
      const t = now();
      const today = dayIn(st.zone, t);
      // A clock that moved back (a test's, a corrected host's) makes a read due at once.
      if (t < st.tried || t - st.tried >= EVERY_MS) {
        st.tried = t;
        void reconcile(st, l);
      }
      return { day: st.base.date === today ? st.base.day : 0, month: st.base.date.slice(0, 7) === today.slice(0, 7) ? st.base.month : 0 };
    },
    async reconcile(l) {
      if (state) await reconcile(state, l);
    },
  };
}

export const parseTotals = (row: unknown): Totals => Sums.parse(row);
