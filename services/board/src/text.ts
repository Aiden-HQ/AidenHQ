/** `s` cut to `n` characters, the cut marked with "…". */
export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
/** Whitespace runs collapsed to single spaces. */
export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
/** First letter upper-cased. */
export const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
