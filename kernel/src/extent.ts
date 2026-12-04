// Largest and smallest of a list that may be large: Math.max(...list) puts every element on the stack and throws past ~100k.
export const maxOf = (xs: Iterable<number>, from = -Infinity): number => { let m = from; for (const x of xs) if (x > m) m = x; return m; };
export const minOf = (xs: Iterable<number>, from = Infinity): number => { let m = from; for (const x of xs) if (x < m) m = x; return m; };
