// Whether an update night passed with this host asleep or off: a laptop or a Mac VM that always sleeps then would never update.
// A night counts as had by the updater's own minutes in it, since a sleeping host also wakes for moments nothing could run in.
import { inHours, NIGHT } from "./decide.ts";

const MIN = 60_000;
/** Ticks further apart than this had a sleep or a stop between them. */
const GAP_MS = 5 * MIN;
/** Awake in the window this long without a gap, the kernel's hourly check had its turn: the night was had. */
const HAD_MS = 90 * MIN;

/** Whether a whole window lies between `since` and `now`. */
function windowPassed(since: number, now: number, tz: string): boolean {
  let was = true, entered = false;
  for (let t = since; t <= now; t += 15 * MIN) {
    const open = inHours(t, tz, NIGHT);
    if (open && !was) entered = true;
    if (!open && entered) return true;
    was = open;
  }
  return false;
}

/** `last`: the durable time of the last night had (its first write: when the watch began). */
export function nightWatch(d: { last: { read(): string | null; write(at: string): void }; now(): number; zone(): string }) {
  let since = 0;
  let ticked = Number.NEGATIVE_INFINITY;
  const had = () => d.last.write(new Date(d.now()).toISOString());
  return {
    /** Once a minute. */
    tick(): void {
      const t = d.now();
      if (t - ticked > GAP_MS || t < ticked || !inHours(t, d.zone(), NIGHT)) since = t;
      ticked = t;
      const last = d.last.read();
      if (last === null || (t - since >= HAD_MS && t - Date.parse(last) >= HAD_MS)) had();
    },
    /** A whole night has passed since the last one had. */
    missed(): boolean {
      const last = d.last.read();
      return last !== null && windowPassed(Date.parse(last), d.now(), d.zone());
    },
    /** The missed night is made up for: the next release waits for its own. */
    had,
  };
}
