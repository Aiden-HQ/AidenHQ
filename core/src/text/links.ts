// Markdown links in text that leaves the kernel. An agent names a Board page by its route (`[label](#/…)`); the Board opens
// it as it is, and `boardLinks` gives it the Board's address wherever the text goes out to a channel.

/** `text` with each Markdown link to a Board route (`[label](#/…)`) pointing at the Board's `origin`; as written with no origin. */
export const boardLinks = (text: string, origin: string | undefined): string => (origin ? text.replace(/\]\(#\/([^\s()]*)\)/g, (_, route: string) => `](${origin}/#/${route})`) : text);

const LINK = /\[[^\]\n]*\]\([^)\s]*\)|https?:\/\/[^\s)]+/g;

/** Markdown cut to about `n` characters with an ellipsis, never inside a link, and with the bold or code it cut through closed. */
export function clipMarkdown(s: string, n: number): string {
  if (s.length <= n) return s;
  let end = n - 1;
  for (const m of s.matchAll(LINK)) if (m.index < end && m.index + m[0].length > end) end = m.index;
  let out = s.slice(0, end).trimEnd();
  for (const mark of ["`", "**"]) {
    if (out.split(mark).length % 2) continue;
    out = out.endsWith(mark) ? out.slice(0, -mark.length).trimEnd() : `${out}${mark}`;
  }
  return `${out}…`;
}
