// Whether a login a page split across stored values spells out one of the hidden ones: the kernel's session check only (runtime/box-ops.ts); the image has no use for it.
import { spellings } from "./hidden.ts";

/**
 * Whether the values, kept in order or in reverse order, spell out one of `hidden` across a few of them: a value gives a prefix,
 * a suffix or its whole text (never a slice out of the middle, so unrelated tokens do not compose a short password), a piece of
 * two or more characters, and unrelated entries between the pieces are skipped. A page may store the second half of a password
 * before the first, so a sequence is read both ways. Bounded by `budget` characters read; a sequence the reader cannot afford
 * answers `true`, so the caller refuses rather than lets an unread one through.
 */
export function reassembles(values: readonly string[], hidden: readonly string[], user = "", budget = 2_000_000): boolean {
  const spent = { left: budget };
  const backwards = [...values].reverse();
  return [...new Set(hidden.flatMap((v) => spellings(v, user)))].some((f) => spelledBy(f, values, spent) || spelledBy(f, backwards, spent) || spent.left <= 0);
}

function spelledBy(f: string, values: readonly string[], spent: { left: number }): boolean {
  let reach = [0];
  for (const v of values) {
    spent.left -= v.length;
    if (spent.left <= 0) return true;
    const next = [...reach];
    for (const p of reach) {
      // A page that split the value across entries writes each entry's piece whole; a piece may also open or close its entry.
      // A slice out of an entry's middle is the per-value check's job, so random token characters cannot compose a password here.
      for (let a = 0; a < v.length; a++) {
        if (v[a] !== f[p]) continue;
        let k = 1;
        while (p + k < f.length && a + k < v.length && f[p + k] === v[a + k]) k++;
        if (!(a === 0 && k === v.length) && !((a === 0 || a + k === v.length) && k >= 2)) continue;
        if (p + k === f.length) return true;
        if (!next.includes(p + k)) next.push(p + k);
      }
    }
    reach = next;
  }
  return reach.includes(f.length);
}
