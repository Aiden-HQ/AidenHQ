import { cap, head } from "../kinds/index.ts";

// A tool result that is over the size an agent reads is cut at a row or line boundary and says how much is left out, so the
// agent never reads half a row as a whole one (a calendar answer once ended mid-event and the agent guessed its title).
// [R:design.code-over-prompt] The tool's shape, not the handbook, steers the model to ask for less.

const ASK = "ask again for less (a narrower range, a smaller limit, or the tool's page or cursor argument) to read them";

/** Text cut after its last whole line inside `max` characters, saying how many lines were left out. */
export function fitText(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = head(text, max);
  const at = room.lastIndexOf("\n");
  const kept = at > max / 2 ? room.slice(0, at) : room;
  const rest = text.slice(kept.length);
  const lines = rest.split("\n").filter((l) => l !== "").length;
  return `${kept}\n… (${lines} more line${lines === 1 ? "" : "s"} omitted of ${text.split("\n").length}; ${ASK})`;
}

const json = (v: unknown) => JSON.stringify(v ?? null);

/** The array a result pages through: the result itself, or the largest array one of its fields holds. */
function pageOf(result: unknown): { rest: Record<string, unknown>; key: string; rows: unknown[] } | undefined {
  if (Array.isArray(result)) return { rest: {}, key: "items", rows: result };
  if (result === null || typeof result !== "object") return undefined;
  const fields = Object.entries(result);
  let best: { key: string; rows: unknown[]; size: number } | undefined;
  for (const [key, v] of fields) {
    if (!Array.isArray(v) || v.length < 2) continue;
    const size = json(v).length;
    if (!best || size > best.size) best = { key, rows: v, size };
  }
  return best ? { rest: Object.fromEntries(fields), key: best.key, rows: best.rows } : undefined;
}

/**
 * A tool's answer as text of at most about `max` characters. Over it, a result that holds rows (an array, or an object with
 * one) keeps the leading whole rows that fit, plus `output_truncated` saying how many were shown, how many left out and how to
 * ask for the rest; anything else is cut as text.
 */
export function fitResult(result: unknown, max: number): string {
  if (typeof result === "string") return fitText(result, max);
  const whole = json(result);
  if (whole.length <= max) return whole;
  const page = pageOf(result);
  if (!page) return cap(whole, max);
  const { rest, key, rows } = page;
  const shape = (n: number) => {
    const output_truncated = { shown: n, omitted: rows.length - n, total: rows.length, how: `The omitted rows are not shown, and a cursor or next-page value in this result starts after them: ${ASK}.` };
    return json({ ...rest, [key]: rows.slice(0, n), output_truncated });
  };
  // The most whole rows that fit: the size only grows with the row count.
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (shape(mid).length <= max) lo = mid;
    else hi = mid - 1;
  }
  const out = shape(lo);
  return out.length <= max ? out : cap(whole, max);
}
