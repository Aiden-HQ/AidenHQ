import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { dayIn, zoneOr } from "../schedule/index.ts";

const PLACEHOLDER = String.raw`\{\{(date|timestamp)\}\}|\$\{settings\.([A-Za-z0-9_.-]+)\}`;
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A setting's value as a run's text: a list as its entries joined, a string as is, anything else as JSON.
const asText = (v: unknown): string => (Array.isArray(v) ? v.map(asText).join(", ") : typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

/** Whether a stored standing-task body is this template with any of its dynamic values rendered. */
export function routineBodyMatches(template: string, saved: string): boolean {
  if (template === saved) return true;
  let pattern = "";
  let last = 0;
  for (const match of template.matchAll(new RegExp(PLACEHOLDER, "g"))) {
    const at = match.index ?? 0;
    pattern += `${escape(template.slice(last, at))}[\\s\\S]*?`;
    last = at + match[0].length;
  }
  pattern += escape(template.slice(last));
  return new RegExp(`^${pattern}$`).test(saved);
}

// The body a routine task reads: `{{date}}` and `{{timestamp}}` at the filing time in the schedule's zone, each
// `${settings.<key>}` as saved now (else its declared default), in one pass, so no value's text is read as a placeholder.
export async function renderRoutineBody(
  w: { tx: Tx; ws: WorkspaceId },
  t: { body: string; settings?: Record<string, unknown> | undefined },
  at: Date,
  tz: string | null,
): Promise<string> {
  const keys = Object.keys(t.settings ?? {});
  const saved = keys.length
    ? new Map((await w.tx.query("select key, value from core.settings where workspace_id = $1 and key = any($2)", [w.ws, keys])).rows.map((r) => [String(r.key), r.value]))
    : new Map<string, unknown>();
  // A routine with no schedule line (its one-off runs) has no zone of its own: the install's time zone.
  const zone = tz ?? zoneOr((await w.tx.query("select value from core.settings where workspace_id = $1 and key = 'timezone'", [w.ws])).rows[0]?.value);
  const date = dayIn(zone, at);
  return t.body.replace(new RegExp(PLACEHOLDER, "g"), (whole, word: string | undefined, key: string | undefined) => {
    if (word === "date") return date;
    if (word === "timestamp") return at.toISOString();
    if (key !== undefined && t.settings && Object.hasOwn(t.settings, key)) return asText(saved.has(key) ? saved.get(key) : t.settings[key]);
    return whole;
  });
}
