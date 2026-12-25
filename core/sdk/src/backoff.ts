// Apart from retry.ts (which reads the clock) so a pure reducer may import it.

/** The wait before try `n` (0 first): `firstMs`, doubling each try, never over `maxMs`. */
export const backoff = (n: number, { firstMs, maxMs }: { firstMs: number; maxMs: number }): number => Math.min(firstMs * 2 ** n, maxMs);
