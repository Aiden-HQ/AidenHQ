export const TITLE_MAX = 120;
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;

/** A line cut to TITLE_MAX characters, never inside a character, with "..." marking the cut. */
export function cutTitle(line: string): string {
  const chars = Array.from(line);
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 3).join("").trimEnd()}...` : line;
}

/**
 * A new task's title and body. A title is one short line: the first line of what was given, cut at TITLE_MAX characters
 * (never inside a character). When anything was cut (a message put whole into the title field), the original text leads
 * the body, so nothing is lost and every screen that shows a title shows a title.
 */
export function taskTitle(title: string, body?: string): { title: string; body: string | undefined } {
  const text = title.trim();
  const short = cutTitle(text.split(LINE_BREAK)[0]?.trim() ?? "");
  if (short === text) return { title: text, body };
  return { title: short, body: [text, body].filter(Boolean).join("\n\n") };
}
