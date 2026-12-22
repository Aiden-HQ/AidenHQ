// Markdown links in text that leaves the kernel. An agent names a Board page by its route (`[label](#/…)`); the Board opens
// it as it is, and `boardLinks` gives it the Board's address wherever the text goes out to a channel.

/** `text` with `change` made to its prose only: a fenced block or an inline code span stays exactly as written. */
export const outsideCode = (text: string, change: (prose: string) => string): string =>
  text
    .split(/(```[\s\S]*?```|`[^`\n]+`)/)
    .map((part, i) => (i % 2 ? part : change(part)))
    .join("");

/** `text` with each Markdown link to a Board route (`[label](#/…)`) pointing at the Board's `origin`; as written with no origin. */
export const boardLinks = (text: string, origin: string | undefined): string => 
  origin ? outsideCode(text, (prose) => prose.replace(/\]\(#\/([^\s()]*)\)/g, (_, route: string) => `](${origin}/#/${route})`)) : text;

const LINK = /\[[^\]\n]*\]\((?:[^\s()]|\([^\s()]*\))*\)|https?:\/\/(?:[^\s()]|\([^\s()]*\))+/g;

/** Markdown cut to about `n` characters with an ellipsis: a link the cut lands in stays whole when it ends within `most` and is left
 * out otherwise, and bold or code the cut goes through is closed. */
export function clipMarkdown(s: string, n: number, most: number): string {
  if (s.length <= n) return s;
  let end = n - 1;
  for (const m of s.matchAll(LINK)) {
    const after = m.index + m[0].length;
    if (m.index < end && after > end) {
      end = after <= most ? after : m.index;
      break;
    }
  }
  if (end === s.length) return s;
  let out = s.slice(0, end).trimEnd();
  for (const mark of ["`", "**"]) {
    if (out.split(mark).length % 2) continue;
    out = out.endsWith(mark) ? out.slice(0, -mark.length).trimEnd() : `${out}${mark}`;
  }
  return `${out}…`;
}
