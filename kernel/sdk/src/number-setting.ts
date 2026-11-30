// A number setting's declared range (module.yaml or kernel/settings.json `min`, `max`, `whole`, `exclusiveMin`): one check
// for the compiler (the gate: an agent writes the commit), the board (the owner's feedback as he types, before filing) and the
// kernel's settings change. Plain TypeScript Node runs as is (scripts/modules.ts and kernel/src/settings-change.ts import this
// file directly); the board holds a synced copy (scripts/sync-shared.ts). docs/design/settings-changes.md.

/** What a number setting declares: its inclusive `min` and `max`, `whole` (no fraction), `exclusiveMin` (strictly above `min`). */
export interface NumberBounds {
  min?: number;
  max?: number;
  whole?: boolean;
  exclusiveMin?: boolean;
}

/** Whether a declaration says anything about the number (otherwise it is any number, as before). */
export const hasBounds = (b: NumberBounds | undefined): b is NumberBounds => Boolean(b && (b.min !== undefined || b.max !== undefined || b.whole || b.exclusiveMin));

/** A bound in words: 100000 reads "100,000" (the owner's own figures, not a machine's). */
const bound = (n: number) => n.toLocaleString("en-US");

/** Why `value` can't be this setting's number, or null when it can: a range and whole-number rule in words the owner can act on. */
export function numberProblem(value: unknown, b: NumberBounds): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return "a number";
  if (b.whole && !Number.isInteger(value)) return "a whole number";
  const { min, max } = b, lo = min === undefined ? undefined : bound(min), hi = max === undefined ? undefined : bound(max);
  if (min !== undefined && (b.exclusiveMin ? value <= min : value < min)) {
    if (hi === undefined) return b.exclusiveMin ? `a number above ${lo}` : `a number ${lo} or more`;
    return b.exclusiveMin ? `a number above ${lo} and at most ${hi}` : `a number from ${lo} to ${hi}`;
  }
  if (max !== undefined && value > max) {
    if (lo === undefined) return `a number at most ${hi}`;
    return b.exclusiveMin ? `a number above ${lo} and at most ${hi}` : `a number from ${lo} to ${hi}`;
  }
  return null;
}
