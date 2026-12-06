// Aria's five settings, checked whole, one shape each (copied from modules/aria/service/src/settings.ts; both copies take
// any fix until phase 9). A bad value is refused with a sentence the owner can act on, on every path: the page's Save and an
// agent's change go through aria_configure, and any other save through the module's hook:validate.
type Dict = Record<string, unknown>;

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const KEYS = ["aria_working_hours", "aria_stretch_hours", "aria_blocking_calendars", "aria_preferences", "aria_optimizer_prompt"] as const;
export type Key = (typeof KEYS)[number];

/** The module's defaults: manifest.yaml `settings:` carries the same values (test/aria.test.ts keeps them equal). */
export const DEFAULTS: Record<Key, unknown> = {
  aria_working_hours: { mon: "09:00-18:00", tue: "09:00-18:00", wed: "09:00-18:00", thu: "09:00-18:00", fri: "09:00-18:00", sat: "off", sun: "off" },
  aria_stretch_hours: 2,
  aria_blocking_calendars: ["primary"],
  aria_preferences: { lines: [] },
  aria_optimizer_prompt: "Tighten my next 10 working days: move a meeting to a better window or to close a gap, one occurrence at a time. Move only meetings I organise, never one starting within 24 hours, and only where everyone invited is free; move team-only meetings without asking and leave the rest. Leave alone anything I moved, refused or named a time for. Move at most 3 meetings a night. Note each move and what you left alone on your task.",
};

const isMap = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const RANGE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
const minutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

export function ranges(text: string): [number, number][] {
  const t = text.trim();
  if (t === "off" || t === "") return [];
  const out = t.split(",").map((r) => {
    const x = r.trim();
    if (!RANGE.test(x)) throw new Error(`"${x}" isn't a time range like 09:00-18:00`);
    const [a = "", b = ""] = x.split("-");
    if (minutes(b) <= minutes(a)) throw new Error(`"${x}" ends before it starts`);
    const range: [number, number] = [minutes(a), minutes(b)];
    return range;
  });
  for (let i = 1; i < out.length; i++) if (out[i]![0] < out[i - 1]![1]) throw new Error(`"${t}" has ranges that overlap or are out of order`);
  return out;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const int = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
// The kernel holds every string inside a setting to plain text: no control characters and no `$` (settings/decide.ts).
const strings = (v: unknown, max: number, len: number): v is string[] => Array.isArray(v) && v.length <= max && v.every((s) => typeof s === "string" && s.trim() === s && s.length >= 1 && s.length <= len && !/[\x00-\x1f\x7f$]/.test(s));
const only = (v: Dict, keys: string[], label: string) => { const x = Object.keys(v).find((k) => !keys.includes(k)); if (x) throw new Error(`${label}: there is no ${x.slice(0, 40)} (${keys.join(", ")})`); };

export function problem(key: Key, value: unknown): string | undefined {
  try {
    switch (key) {
      case "aria_working_hours": {
        if (!isMap(value)) return "working hours is a map of weekdays";
        only(value, [...DAYS], key);
        for (const d of DAYS) {
          const v = value[d];
          if (typeof v !== "string") return `${d} needs hours like 09:00-18:00, or off`;
          try { ranges(v); } catch (e) { return `${d}: ${message(e)}`; }
        }
        return undefined;
      }
      case "aria_stretch_hours":
        return int(value, 0, 6) ? undefined : "stretch hours is 0 to 6";
      case "aria_blocking_calendars":
        return strings(value, 20, 200) && value.length >= 1 ? undefined : "blocking calendars is a list of at least one calendar (primary, or its address), without a dollar sign";
      case "aria_preferences": {
        if (!isMap(value)) return "preferences is { lines: [...] }";
        only(value, ["lines"], key);
        if (!strings(value.lines, 20, 300)) return "up to 20 lines of at most 300 characters each, without a dollar sign";
        return undefined;
      }
      case "aria_optimizer_prompt":
        return typeof value === "string" && value.trim() === value && value.length >= 1 && value.length <= 500 && !/[$\r\n]/.test(value) ? undefined : "the tidy-up prompt is one paragraph of 1 to 500 characters, without a line break or a dollar sign";
    }
  } catch (e) { return message(e); }
}

export function problems(all: Partial<Record<Key, unknown>>): Partial<Record<Key, string>> {
  const out: Partial<Record<Key, string>> = {};
  for (const k of KEYS) { const p = problem(k, all[k]); if (p) out[k] = p; }
  return out;
}
