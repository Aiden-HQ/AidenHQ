import { createHash } from "node:crypto";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { dayIn, zoneOr } from "../schedule/index.ts";

const PLACEHOLDER = String.raw`\{\{(date|timestamp|slot)\}\}|\$\{settings\.([A-Za-z0-9_.-]+)\}`;

// A setting's value as a run's text: a list as its entries joined, a string as is, anything else as JSON.
const asText = (v: unknown): string => (Array.isArray(v) ? v.map(asText).join(", ") : typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

/** A template's stable identity: its title, body and declared setting defaults, never the saved values or dates filling
 * it. A standing task carries this so a re-registration can prove it is the predecessor's rather than matching a body. */
export function routineTemplateFingerprint(t: { title: string; body: string; settings?: Record<string, unknown> | undefined }): string {
  const settings = t.settings ? Object.fromEntries(Object.entries(t.settings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : null;
  return createHash("sha256").update(JSON.stringify({ title: t.title, body: t.body, settings })).digest("hex");
}

/** The rendered title and body a standing task was last filed with, so a refresh moves it only while it still carries
 * them and a hand-edited task is left alone. */
export function routineFiledFingerprint(filed: { title: string; body: string }): string {
  return createHash("sha256").update(JSON.stringify([filed.title, filed.body])).digest("hex");
}

// The body a routine task reads: `{{date}}` the slot's day (else the filing day) in the schedule's zone, `{{timestamp}}` the
// filing time, `{{slot}}` the slot's time (the filing time when there is no slot), each
// `${settings.<key>}` as saved now (else its declared default), in one pass, so no value's text is read as a placeholder.
export async function renderRoutineBody(
  w: { tx: Tx; ws: WorkspaceId },
  t: { body: string; settings?: Record<string, unknown> | undefined },
  at: Date,
  tz: string | null,
  slot?: Date,
): Promise<string> {
  const keys = Object.keys(t.settings ?? {});
  const saved = keys.length
    ? new Map((await w.tx.query("select key, value from core.settings where workspace_id = $1 and key = any($2)", [w.ws, keys])).rows.map((r) => [String(r.key), r.value]))
    : new Map<string, unknown>();
  // A routine with no schedule line (its one-off runs) has no zone of its own: the install's time zone.
  const zone = tz ?? zoneOr((await w.tx.query("select value from core.settings where workspace_id = $1 and key = 'timezone'", [w.ws])).rows[0]?.value);
  const date = dayIn(zone, slot ?? at);
  return t.body.replace(new RegExp(PLACEHOLDER, "g"), (whole, word: string | undefined, key: string | undefined) => {
    if (word === "date") return date;
    if (word === "timestamp") return at.toISOString();
    if (word === "slot") return (slot ?? at).toISOString();
    if (key !== undefined && t.settings && Object.hasOwn(t.settings, key)) return asText(saved.has(key) ? saved.get(key) : t.settings[key]);
    return whole;
  });
}
