// `MatchConfig`: the owner's timezone, names and emails; the matching thresholds are constants here.
import { localParts, MINUTE, toIso } from "./time.ts";
import { containsWord, normalizeTokens, titleSimilarity, tokensMatch, latinWords } from "./text.ts";
import type { CalendarEvent, MatchDecision, ScoredCandidate, SourceEvidence } from "./types.ts";

const WINDOW_MINUTES = 90;
const AUTO_MATCH = 75;
const REVIEW = 55;
const AMBIGUITY_MARGIN = 10;
const REVIEW_MIN_TEMPORAL = 40;
export const WINDOW_MS = WINDOW_MINUTES * MINUTE;
const TITLE_STOPWORDS = ["meeting", "call", "sync", "chat", "weekly", "daily", "the", "and", "with", "for", "of", "a", "an", "to", "on", "re", "x", "vs", "transcript", "notes", "by", "gemini"];
export type MatchConfig = { timezone: string; self: { names: string[]; emails: string[] } };

const WEIGHTS = { temporal: 50, title: 20, attendees: 15, filename: 10, link: 5 } as const;

interface Ctx {
  tz: string;
  selfNames: string[];
  selfEmails: string[];
  stop: Set<string>;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** A date that disagrees with the occurrence's local date rules the occurrence out. */
export function dateRulesOut(dateHint: string | undefined, startMs: number, tz: string): boolean {
  return dateHint !== undefined && dateHint !== localParts(startMs, tz).date;
}

/** Whether `at` lies in the occurrence's span widened by the candidate window on each side. */
export function fitsWindow(at: number | undefined, startMs: number, endMs: number): boolean {
  return at !== undefined && !Number.isNaN(at) && at >= startMs - WINDOW_MS && at <= endMs + WINDOW_MS;
}

function temporalScore(ev: SourceEvidence, startMs: number, endMs: number, ctx: Ctx, notes: string[]): number {
  if (dateRulesOut(ev.dateHint, startMs, ctx.tz)) {
    notes.push(`date mismatch (${ev.dateHint} vs ${localParts(startMs, ctx.tz).date})`);
    return 0;
  }
  if (ev.startMs !== undefined) {
    const d = Math.abs(ev.startMs - startMs) / MINUTE;
    let score = d <= 5 ? 50 : d >= WINDOW_MINUTES ? 0 : 50 * (1 - (d - 5) / (WINDOW_MINUTES - 5));
    if (ev.startMs >= startMs && ev.startMs <= endMs - 5 * MINUTE) score = Math.max(score, 40);
    notes.push(`start Δ ${Math.round(d)} min`);
    return score;
  }
  if (ev.endMs !== undefined) {
    // Only an end hint (e.g. file mtime). Transcripts usually finish at or shortly
    // after the meeting ends; cap lower than a real start time.
    const delta = (ev.endMs - endMs) / MINUTE;
    notes.push(`end Δ ${Math.round(delta)} min`);
    if (delta >= -5 && delta <= 25) return 45;
    if (delta > 25) return delta >= WINDOW_MINUTES ? 0 : 45 * (1 - (delta - 25) / (WINDOW_MINUTES - 25));
    const early = -delta - 5;
    const duration = (endMs - startMs) / MINUTE;
    if (ev.endMs < startMs) return 0;
    return Math.max(0, 45 * (1 - early / Math.max(30, duration)));
  }
  if (ev.dateHint) {
    notes.push("date only");
    return 15;
  }
  return 0;
}

function nonSelfAttendees(event: CalendarEvent, ctx: Ctx): CalendarEvent["attendees"] {
  return event.attendees.filter((a) => {
    if (a.self) return false;
    if (a.email && ctx.selfEmails.includes(a.email.toLowerCase())) return false;
    if (a.name && ctx.selfNames.some((n) => n.toLowerCase() === a.name!.toLowerCase())) return false;
    return true;
  });
}

function nameTokens(a: { name?: string; email?: string }): string[] {
  const tokens = new Set<string>();
  for (const t of latinWords(a.name ?? "")) if (t.length >= 3) tokens.add(t);
  for (const t of latinWords((a.email ?? "").split("@")[0] ?? "")) if (t.length >= 3) tokens.add(t);
  return [...tokens];
}

function attendeeScore(ev: SourceEvidence, event: CalendarEvent, ctx: Ctx, notes: string[]): number {
  const others = nonSelfAttendees(event, ctx);
  if (others.length === 0) return 0;
  const textLower = ev.text.toLowerCase();
  const people = ev.peopleHints.map((p) => p.toLowerCase());
  let hits = 0;
  const hitNames: string[] = [];
  for (const a of others) {
    const tokens = nameTokens(a);
    const hit =
      tokens.some((t) => containsWord(textLower, t)) ||
      people.some((p) => tokens.some((t) => p.split(/\s+/).some((pt) => tokensMatch(pt, t))));
    if (hit) {
      hits++;
      hitNames.push(a.name ?? a.email ?? "?");
    }
  }
  if (hits) notes.push(`people: ${hitNames.slice(0, 5).join(", ")}`);
  return WEIGHTS.attendees * Math.min(1, hits / Math.min(2, others.length));
}

function filenameScore(ev: SourceEvidence, event: CalendarEvent, eventWords: string[], ctx: Ctx, notes: string[]): number {
  if (!ev.filenameTitle) return 0;
  const fileWords = normalizeTokens(ev.filenameTitle, ctx.stop);
  if (fileWords.length === 0) return 0;
  const others = nonSelfAttendees(event, ctx);
  const personHit = others.some((a) => nameTokens(a).some((t) => fileWords.some((f) => tokensMatch(f, t))));
  if (personHit) {
    notes.push("filename names an attendee");
    return WEIGHTS.filename;
  }
  if (titleSimilarity(fileWords, eventWords) >= 0.5) {
    notes.push("filename resembles title");
    return WEIGHTS.filename * 0.6;
  }
  return 0;
}

function linkScore(ev: SourceEvidence, event: CalendarEvent, notes: string[]): { score: number; explicit: boolean } {
  if (ev.driveFileId && event.attachments.some((a) => a.file_id === ev.driveFileId || a.url?.includes(ev.driveFileId!))) {
    notes.push("source is attached to the event");
    return { score: WEIGHTS.link, explicit: true };
  }
  const textLower = ev.text.toLowerCase();
  const code = event.meet_link?.match(/[a-z]{3}-[a-z]{4}-[a-z]{3}/i)?.[0];
  if (code && textLower.includes(code.toLowerCase())) {
    notes.push("meeting link code found");
    return { score: WEIGHTS.link, explicit: false };
  }
  if (event.location && event.location.length >= 6 && textLower.includes(event.location.toLowerCase())) {
    notes.push("location mentioned");
    return { score: WEIGHTS.link * 0.6, explicit: false };
  }
  return { score: 0, explicit: false };
}

/** Declined events stay eligible for shared meeting documents (the user still gets Gemini notes for meetings he declined), but not for a local transcript: that is his own recording. */
function eligibleEvent(event: CalendarEvent, ctx: { selfEmails: string[] }, sharedDocument = false): boolean {
  if (event.all_day) return false;
  if (event.status === "cancelled") return false;
  const self = event.attendees.find((a) => a.self || (a.email && ctx.selfEmails.includes(a.email.toLowerCase())));
  if (self?.response_status === "declined" && !sharedDocument) return false;
  return true;
}

export function scoreCandidates(ev: SourceEvidence, events: CalendarEvent[], cfg: MatchConfig): ScoredCandidate[] {
  const ctx: Ctx = {
    tz: cfg.timezone,
    selfNames: cfg.self.names,
    selfEmails: cfg.self.emails.map((e) => e.toLowerCase()),
    stop: new Set([...TITLE_STOPWORDS, ...cfg.self.names.flatMap((n) => n.toLowerCase().split(/\s+/))]),
  };
  const hintWords = [...ev.titleHints, ...(ev.filenameTitle ? [ev.filenameTitle] : [])].map((h) => normalizeTokens(h, ctx.stop));
  const out: ScoredCandidate[] = [];
  for (const event of events) {
    if (!eligibleEvent(event, ctx, ev.driveFileId !== undefined)) continue;
    const startMs = Date.parse(event.start);
    const endMs = Date.parse(event.end);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) continue;
    const notes: string[] = [];
    const eventWords = normalizeTokens(event.title, ctx.stop);
    const temporal = temporalScore(ev, startMs, endMs, ctx, notes);
    const titleSim = Math.max(0, ...hintWords.map((h) => titleSimilarity(h, eventWords)));
    const title = WEIGHTS.title * titleSim;
    const attendees = attendeeScore(ev, event, ctx, notes);
    const filename = filenameScore(ev, event, eventWords, ctx, notes);
    const link = linkScore(ev, event, notes);
    const components = {
      temporal: round1(temporal),
      title: round1(title),
      attendees: round1(attendees),
      filename: round1(filename),
      link: round1(link.score),
    };
    out.push({
      event_id: event.id,
      title: event.title,
      start: toIso(startMs),
      end: toIso(endMs),
      score: round1(Math.min(100, temporal + title + attendees + filename + link.score)),
      components,
      explicit_link: link.explicit,
      notes,
    });
  }
  return out.sort((a, b) => b.score - a.score || a.start.localeCompare(b.start));
}

function describe(c: ScoredCandidate, tz: string): string {
  const p = localParts(Date.parse(c.start), tz);
  const k = c.components;
  return `"${c.title}" ${p.date} ${p.time} score ${c.score} (time ${k.temporal}, title ${k.title}, people ${k.attendees}, filename ${k.filename}, link ${k.link})`;
}

/** Whether a candidate has a signal beyond temporal proximity: a link, a substantive title match, a filename match or a named attendee. */
function corroborated(c: ScoredCandidate): boolean {
  const k = c.components;
  return k.link > 0 || k.filename > 0 || k.title >= WEIGHTS.title / 2 || k.attendees >= WEIGHTS.attendees / 2;
}

export function decide(candidates: ScoredCandidate[], cfg: MatchConfig): MatchDecision {
  const [top] = candidates;
  if (!top) return { status: "unmatched", score: 0, candidates, explanation: "No calendar candidates in the window." };

  const explicit = candidates.filter((c) => c.explicit_link);
  if (explicit.length === 1) {
    return {
      status: "matched",
      score: explicit[0]!.score,
      chosen: explicit[0],
      candidates,
      explanation: `Explicit link: the source document is attached to ${describe(explicit[0]!, cfg.timezone)}.`,
    };
  }

  const summary = candidates.slice(0, 3).map((c) => describe(c, cfg.timezone)).join("; ");
  // A temporal-only candidate never decides a match on its own; a corroborated candidate lower in the list still counts.
  const best = candidates.find(corroborated);
  if (!best) {
    return {
      status: "unmatched",
      score: top.score,
      candidates,
      explanation: `No link, title, filename or attendee corroboration beyond temporal proximity. ${summary}`,
    };
  }
  const rival = candidates.find((c) => c !== best);
  const ambiguous = rival !== undefined && rival.score >= REVIEW && Math.abs(best.score - rival.score) < AMBIGUITY_MARGIN;
  if (best.score >= AUTO_MATCH && !ambiguous) {
    return { status: "matched", score: best.score, chosen: best, candidates, explanation: `Auto-matched ${describe(best, cfg.timezone)}.` };
  }
  if (ambiguous) {
    return {
      status: "needs_review",
      score: best.score,
      candidates,
      explanation: `Ambiguous: top candidates within ${AMBIGUITY_MARGIN} points. ${summary}`,
    };
  }
  if (best.score < REVIEW && best.components.temporal < REVIEW_MIN_TEMPORAL) {
    return {
      status: "unmatched",
      score: best.score,
      candidates,
      explanation: `Best score below review threshold. ${summary}`,
    };
  }
  return {
    status: "needs_review",
    score: best.score,
    candidates,
    explanation: `Score in review range. ${summary}`,
  };
}
