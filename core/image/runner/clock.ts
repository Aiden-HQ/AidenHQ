const started = Date.now() - performance.now();
/**
 * The run's clock, which every deadline in the box is read on: the wall time it started at plus the time it ran since. Bun's timers
 * and `performance.now()` read CLOCK_MONOTONIC, which stands still while the host sleeps, so a sleep takes nothing from the run.
 */
export const awakeNow = (): number => started + performance.now();
