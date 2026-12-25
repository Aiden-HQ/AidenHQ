// Google Meet document title hints.
import { offsetMs, zoneOrUtc } from "@aidenhq/core-sdk";
import { localParts } from "./time.ts";

type TitleHints = { title?: string | undefined; startMs?: number; date?: string };

type MeetDocKind = "occurrence" | "series" | "unknown";

/**
 * The kind of Meet document a title names, from the suffix convention Google uses: a transcript belongs to one
 * occurrence, while Gemini notes may be a running document reused across occurrences. Anything else stays unknown
 * and follows the conservative matcher path.
 */
export function meetDocKind(title: string): MeetDocKind {
  if (/(?:^|\s)-\s*Transcript\s*$/i.test(title)) return "occurrence";
  if (/(?:^|\s)-\s*Notes by Gemini\s*$/i.test(title)) return "series";
  return "unknown";
}

/**
 * Hints from Google Meet / Gemini document titles, e.g.
 *   "OMS <> Nimbus Integration (2026-10-04 14:00 GMT+02:00) - Transcript"
 *   "OMS <> Nimbus Integration - 2026/10/04 14:00 CEST - Notes by Gemini"
 */
/** UTC offsets (minutes) for unambiguous timezone abbreviations in Meet/Gemini titles; IST and CST resolve below when the calendar's own zone uses them. */
const TZ_ABBREVIATIONS: Record<string, number> = {
  UTC: 0, GMT: 0, WET: 0, WEST: 60, BST: 60, CET: 60, CEST: 120, EET: 120, EEST: 180, MSK: 180,
  EST: -300, EDT: -240, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420, AKST: -540, AKDT: -480, HST: -600,
  SGT: 480, HKT: 480, JST: 540, KST: 540, AEST: 600, AEDT: 660, NZST: 720, NZDT: 780,
};

/** Ambiguous abbreviations: their default UTC offset (minutes), and the ICU long names of the zones whose standard time they name. */
const AMBIGUOUS_ABBREVIATIONS: Record<string, { defaultOffsetMin: number; standardNames: readonly string[] }> = {
  IST: { defaultOffsetMin: 330, standardNames: ["India Standard Time", "Israel Standard Time", "Irish Standard Time"] },
  CST: { defaultOffsetMin: 480, standardNames: ["Central Standard Time", "China Standard Time", "Cuba Standard Time"] },
};

function usesAbbreviation(zone: string, standardNames: readonly string[], year: number): boolean {
  const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "long" });
  return [Date.UTC(year, 0, 15), Date.UTC(year, 6, 15)].some((at) =>
    format.formatToParts(at).some((part) => part.type === "timeZoneName" && standardNames.includes(part.value)),
  );
}

function abbreviationOffset(abbr: string, tz: string, year: number): number | undefined {
  const fixed = TZ_ABBREVIATIONS[abbr];
  if (fixed !== undefined) return fixed;
  const ambiguous = AMBIGUOUS_ABBREVIATIONS[abbr];
  if (!ambiguous || usesAbbreviation(zoneOrUtc(tz), ambiguous.standardNames, year)) return undefined;
  return ambiguous.defaultOffsetMin;
}

export function parseMeetDocTitle(title: string, tz: string): TitleHints {
  const m = /^(?<title>.*?)\s*(?:\(|-\s+)(?<date>\d{4}[-/]\d{2}[-/]\d{2})\s+(?<time>\d{1,2}:\d{2})(?:\s*(?:GMT|UTC)(?<off>[+-]\d{1,2})(?::?(?<offm>\d{2}))?|\s*(?<abbr>[A-Z]{2,5}))?\)?/.exec(title);
  if (!m?.groups) return { title: title.replace(/\s*-\s*(Transcript|Notes by Gemini)\s*$/i, "").trim() || undefined };
  const date = (m.groups.date ?? "").replace(/\//g, "-");
  const [y = 0, mo = 1, d = 1] = date.split("-").map(Number);
  const [h = 0, mi = 0] = (m.groups.time ?? "0:0").split(":").map(Number);
  let startMs: number;
  const abbrOffset = m.groups.abbr ? abbreviationOffset(m.groups.abbr, tz, y) : undefined;
  if (m.groups.off !== undefined) {
    const sign = m.groups.off.startsWith("-") ? -1 : 1;
    const offMin = sign * (Math.abs(Number(m.groups.off)) * 60 + Number(m.groups.offm ?? 0));
    startMs = Date.UTC(y, mo - 1, d, h, mi) - offMin * 60_000;
  } else if (abbrOffset !== undefined) {
    startMs = Date.UTC(y, mo - 1, d, h, mi) - abbrOffset * 60_000;
  } else {
    const asUtc = Date.UTC(y, mo - 1, d, h, mi);
    const first = asUtc - offsetMs(asUtc, tz);
    startMs = asUtc - offsetMs(first, tz);
  }
  return { title: (m.groups.title ?? "").trim() || undefined, date: localParts(startMs, tz).date, startMs };
}
