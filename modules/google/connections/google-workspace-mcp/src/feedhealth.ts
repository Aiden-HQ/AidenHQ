// The health rows a feed writes to src_meta.ingest_run, bounded in rate (Gmail polls every 20 s, Drive every 60 s).
//
// A gap marker (status 'gap', no error) is written at once, whenever the feed may have missed something; the next healthy poll
// writes the normal pass row that clears it, whatever the interval. Otherwise a healthy poll writes a pass row at most once per
// `everyMs` (5 minutes, like the GitHub change feed's health runs): the detector's stale window is an hour, so its freshness is
// plenty, while a row on every poll would add over a million rows a day to a table nothing prunes (`reach.ts` keeps the last write
// per `<source>\0<account>` in the durable state, so a restart neither bursts nor waits an interval to refresh).
// With no warehouse store both are no-ops, as every sources call is in this module.
type HealthWrites = { gap(source: string, scope: string, why: string): Promise<boolean | void>; run(source: string, scope: string, fn: () => Promise<number>): Promise<number> };
type HealthState = { lastPass(key: string): number | undefined; gapOpen(key: string): boolean; markGap(key: string): void; markPass(key: string, at: number): void };

const HEALTH_EVERY_MS = 5 * 60_000;
const keyOf = (source: string, account: string) => `${source}\0${account}`;

/** A connect-level failure: the warehouse is not deployed (or not up) yet, and SourceStore itself already said so once. */
const UNREACHABLE = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);
/** A thrown value's message, cut short for a log line. */
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200);
const isUnreachable = (err: unknown) => {
  const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
  return typeof code === "string" && UNREACHABLE.has(code);
};

export function feedHealth(o: { sources?: HealthWrites; state: HealthState; log: { warn: (o: object, msg: string) => void }; now?: () => number; everyMs?: number }) {
  const now = o.now ?? Date.now, every = o.everyMs ?? HEALTH_EVERY_MS;
  return {
    /** Records a gap: mail or files the feed may have missed. Keeps `log.warn`, and no-ops without a warehouse store. */
    gap: async (source: string, account: string, why: string) => {
      o.log.warn({ source, account, why }, "feed gap");
      if (!o.sources) return;
      try {
        // `false` means the marker did not land (an absent warehouse resolves it quietly); anything else means it did.
        const landed = await o.sources.gap(source, account, why);
        // Only after the row landed: `pass()` takes the flag as proof a gap row exists. A marker whose insert failed is not
        // written in state either, so no later pass can clear a gap that was never recorded.
        if (landed !== false) o.state.markGap(keyOf(source, account));
      } catch (err) {
        if (!isUnreachable(err)) o.log.warn({ source, account, err: messageOf(err) }, "feed gap row not written; recorded again if the gap recurs");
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
        // No mark: the row did not land, so a gap it would have cleared stays open until a poll can write it. An unreachable
        // warehouse stays quiet here; the store warned once and probes on its own.
        if (!isUnreachable(err)) o.log.warn({ source, account, err: messageOf(err) }, "feed health row not written; retried next poll");
      }
    },
  };
}
