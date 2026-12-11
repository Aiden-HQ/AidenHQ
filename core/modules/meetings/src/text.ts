/** Lowercased letter and digit runs (a combining mark stays in its word), accents kept: the one way meeting text is split into words. */
export function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
}

/** Title words with accents stripped, so "Café" and "Cafe" match; stopwords, one-letter and all-digit words dropped. */
export function normalizeTokens(text: string, stopwords: Set<string>): string[] {
  return [...new Set(words(text.normalize("NFKD").replace(/[̀-ͯ]/g, "")).filter((t) => t.length > 1 && !stopwords.has(t) && !/^\d+$/.test(t)))];
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

export function tokensMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (short.length >= 4 && long.startsWith(short)) return true;
  return short.length >= 5 && editDistanceAtMostOne(a, b);
}

/** How many of `a`'s tokens match a distinct token in `b`. */
export function sharedTokens(a: string[], b: string[]): number {
  const used = new Set<number>();
  let common = 0;
  for (const x of a) {
    const idx = b.findIndex((y, i) => !used.has(i) && tokensMatch(x, y));
    if (idx >= 0) {
      used.add(idx);
      common++;
    }
  }
  return common;
}

export function titleSimilarity(hint: string[], target: string[]): number {
  if (hint.length === 0 || target.length === 0) return 0;
  const common = sharedTokens(hint, target);
  const dice = (2 * common) / (hint.length + target.length);
  const containment = common / hint.length;
  return Math.max(dice, containment);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function containsWord(haystackLower: string, word: string): boolean {
  if (word.length < 3) return false;
  return new RegExp(`(^|[^a-z0-9])${escapeRegExp(word.toLowerCase())}($|[^a-z0-9])`).test(haystackLower);
}

/** Words `containsWord` can find: its boundaries are ASCII, so a name in another script would match inside a longer one. */
export const latinWords = (text: string): string[] => words(text).filter((w) => /^[\p{Script=Latin}0-9]+$/u.test(w));
