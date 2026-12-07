// A run that stops making progress is stopped (the legacy dispatch watchdog's rule, same thresholds): no write, close or
// coding session for WINDOW_MS, or the same read repeated READS times with no write between, fails the run with the
// reason, and the requester and the owner hear it the way they hear any failed run. A write is any call that is not a
// read; a different read (another tool or other arguments) shows something new and doesn't count as a repeat. Time spent
// waiting (a plan or key pause, a coding session's box) is not idle time. [R:core.loop-steps]

export const WINDOW_MS = 35 * 60_000;
export const READS = 20;

export function createProgress(o: { now(): Date; windowMs?: number; reads?: number }) {
  const windowMs = o.windowMs ?? WINDOW_MS;
  const limit = o.reads ?? READS;
  let last = o.now().getTime(); // the last write, or the start
  let waited = 0; // waiting since then
  let activity = "none";
  const reads = new Map<string, number>(); // each identical read, since the last write

  return {
    /** A write, a close or a finished coding session: the run moved. */
    wrote(what: string) {
      last = o.now().getTime();
      waited = 0;
      activity = what;
      reads.clear();
    },
    /** A read, named by its tool and exact arguments; answers how often it has now been made since the last write. */
    read(tool: string, args: unknown): number {
      const key = `${tool} ${JSON.stringify(args)}`;
      const n = (reads.get(key) ?? 0) + 1;
      reads.set(key, n);
      activity = tool;
      return n;
    },
    /** Runs `fn`, whose time does not count as idle. */
    async waiting<T>(fn: () => Promise<T>): Promise<T> {
      const from = o.now().getTime();
      try {
        return await fn();
      } finally {
        waited += o.now().getTime() - from;
      }
    },
    /** Why the run should stop, or undefined. */
    check(): string | undefined {
      const lastly = `last activity: ${activity}`;
      if (o.now().getTime() - last - waited > windowMs) return `no progress for ${Math.round(windowMs / 60_000)} min; ${lastly}`;
      for (const [read, n] of reads) if (n >= limit) return `the same read repeated ${n} times with no write (${read.slice(0, 120)}); ${lastly}`;
    },
  };
}
