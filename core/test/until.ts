// Polls a condition the system reaches asynchronously (a worker claiming, a run resuming); fails loudly on timeout.
import { kickAll } from "../src/work/loop.ts";

export async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    kickAll();
    await Bun.sleep(20);
  }
}
