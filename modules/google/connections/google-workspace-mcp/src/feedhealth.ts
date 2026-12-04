// The health rows a feed writes to src_meta.ingest_run, bounded in rate (Gmail polls every 20 s, Drive every 60 s).
//
// A gap marker (status 'gap', no error) is written at once, whenever the feed may have missed something; the next healthy poll
// writes the normal pass row that clears it, whatever the interval. Otherwise a healthy poll writes a pass row at most once per
// `everyMs` (5 minutes, like the GitHub change feed's health runs): the detector's stale window is an hour, so its freshness is
// plenty, while a row on every poll would add over a million rows a day to a table nothing prunes (`reach.ts` keeps the last write
// per `<source>\0<account>` in the durable state, so a restart neither bursts nor waits an interval to refresh).
// With no warehouse store both are no-ops, as every sources call is in this module.
export type HealthWrites = { gap(source: string, scope: string, why: string): Promise<void>; run(source: string, scope: string, fn: () => Promise<number>): Promise<number> };
export type HealthState = { lastPass(key: string): number | undefined; gapOpen(key: string): boolean; markGap(key: string): void; markPass(key: string, at: number): void };

export const HEALTH_EVERY_MS = 5 * 60_000;
const keyOf = (source: string, account: string) => `${source}\0${account}`;

export function feedHealth(o: { sources?: HealthWrites; state: HealthState; log: { warn: (o: object, msg: string) => void }; now?: () => number; everyMs?: number }) {
  const now = o.now ?? Date.now, every = o.everyMs ?? HEALTH_EVERY_MS;
  return {
    /** Records a gap: mail or files the feed may have missed. Keeps `log.warn`, and no-ops without a warehouse store. */
    gap: async (source: string, account: string, why: string) => {
      o.log.warn({ source, account, why }, "feed gap");
      if (!o.sources) return;
      try {
        await o.sources.gap(source, account, why);
        // Only after the row landed: `pass()` takes the flag as proof a gap row exists. A marker whose insert failed is not
        // written in state either, so no later pass can clear a gap that was never recorded.
        o.state.markGap(keyOf(source, account));
      } catch (err) {
        o.log.warn({ source, account, err: String((err as Error).message).slice(0, 200) }, "feed gap row not written; recorded again if the gap recurs");
      }
    },
    /** Records a normal pass: always after a gap (that row is the recovery), else at most once per `everyMs`. */
    pass: async (source: string, account: string) => {
      if (!o.sources) return;
      const key = keyOf(source, account), at = now(), last = o.state.lastPass(key);
      if (!o.state.gapOpen(key) && last !== undefined && at - last < every) return;
      try {
        await o.sources.run(source, account, async () => 0);
        o.state.markPass(key, at);
      } catch (err) {
        o.log.warn({ source, account, err: String((err as Error).message).slice(0, 200) }, "feed health row not written; retried next poll");
      }
    },
  };
}
