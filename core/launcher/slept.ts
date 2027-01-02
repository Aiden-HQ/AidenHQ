/** Wall time outrunning the monotonic clock by more than this is a host sleep, not the clock being corrected. */
const GRACE_MS = 10_000;

// The host's sleeps since this launcher started; a restart forgets them.
const sleeps: { at: number; ms: number }[] = [];
let wall = Date.now(), up = performance.now();

/** How long the host slept inside [from, to]. Every listing of the boxes asks, so a sleep is placed to the minute (a sweep's). */
export function sleptSince(from: number, to = Number.POSITIVE_INFINITY): number {
  const at = Date.now(), now = performance.now();
  const ms = at - wall - (now - up);
  wall = at;
  up = now;
  if (ms > GRACE_MS) sleeps.push({ at, ms });
  return sleeps.reduce((sum, s) => sum + Math.max(0, Math.min(s.at, to) - Math.max(s.at - s.ms, from)), 0);
}
