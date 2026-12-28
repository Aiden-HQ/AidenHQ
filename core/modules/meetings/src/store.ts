// Reads and writes of Meetings' own schema (mod_meetings), shared by the tools and the source.
import { createHash } from "node:crypto";
import { canonicalJson, isMap } from "@aidenhq/core-sdk";
import type { HostApi } from "@aidenhq/core-sdk";
import type { Extraction } from "./extraction.ts";
import { renderNote } from "./note.ts";
import type { CalendarEvent, ScoredCandidate } from "./types.ts";

export type Query = HostApi["db"]["query"];
type Dict = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const NUMERIC_REVISION = /^[0-9]+$/;
const DATED_REVISION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const numericRevision = (r: string) => NUMERIC_REVISION.test(r);
const datedRevision = (r: string) => DATED_REVISION.test(r);

/** Whether two revisions can be ordered: Drive versions and modified times are their own domains; a mix is not provably ordered. */
export function revisionComparable(listed: string, read: string): boolean {
  if (listed === read) return true;
  if (numericRevision(listed) !== numericRevision(read)) return false;
  return datedRevision(listed) === datedRevision(read);
}

/** Whether an announced revision is newer than the revision last read: versions numerically, times chronologically, opaque ids in order. A mixed pair is not provably older, so a confirming read is due. */
export function revisionNewer(listed: string, read: string): boolean {
  if (listed === read) return false;
  if (!revisionComparable(listed, read)) return true;
  if (numericRevision(listed)) return BigInt(listed) > BigInt(read);
  return datedRevision(listed) ? Date.parse(listed) > Date.parse(read) : listed > read;
}

export type Hints = { title_hint?: string; date_hint?: string; start_hint?: string };
export type Status = "pending" | "matched" | "needs_review" | "unmatched" | "processed" | "failed" | "superseded" | "ignored";
export type Source = {
  id: string;
  file_id: string;
  version: string;
  account?: string;
  title: string;
  modified_at: string;
  web_link?: string;
  content: string;
  hints: Hints;
  status: Status;
  detail?: string;
  fails: number;
  user_note?: string;
  // The extraction an import kept for this revision before it was matched.
  draft?: Extraction;
  seq: number;
};
export type StoredCandidate = ScoredCandidate & { event: CalendarEvent };
export type Decision = { source_id: string; status: "matched" | "needs_review" | "unmatched" | "ignored"; score: number | null; event_id?: string; candidates: StoredCandidate[]; explanation: string; decided_by: "matcher" | "owner" | "agent"; calendar_complete?: boolean };
export type Meeting = {
  id: string;
  series_id?: string;
  title: string;
  start_at: string;
  end_at: string;
  timezone?: string;
  attendees: { name?: string; email?: string }[];
  html_link?: string;
  organized_by_owner?: boolean;
  dated: boolean;
  extraction?: Extraction;
  note?: string;
  note_hash?: string;
  note_edited?: true;
  title_edited?: true;
  published_at?: string;
  deleted: boolean;
  rev: number;
  changed_at: string;
  pub_rev?: number;
};

const STATUSES: readonly Status[] = ["pending", "matched", "needs_review", "unmatched", "processed", "failed", "superseded", "ignored"];
const statusOf = (v: unknown): Status => STATUSES.find((s) => s === v) ?? "pending";

function hintsOf(v: unknown): Hints {
  if (!isMap(v)) return {};
  const out: Hints = {};
  for (const k of ["title_hint", "date_hint", "start_hint"] as const) {
    const x = str(v[k]);
    if (x) out[k] = x;
  }
  return out;
}

export function sourceOf(r: Dict): Source {
  return {
    id: String(r.id),
    file_id: String(r.file_id),
    version: String(r.version),
    ...(str(r.account) ? { account: String(r.account) } : {}),
    title: String(r.title),
    modified_at: iso(r.modified_at),
    ...(str(r.web_link) ? { web_link: String(r.web_link) } : {}),
    content: String(r.content ?? ""),
    hints: hintsOf(r.hints),
    status: statusOf(r.status),
    ...(str(r.detail) ? { detail: String(r.detail) } : {}),
    fails: Number(r.fails ?? 0),
    ...(str(r.user_note) ? { user_note: String(r.user_note) } : {}),
    ...(isMap(r.draft) ? { draft: stored<Extraction>(r.draft) } : {}),
    seq: Number(r.seq),
  };
}

// as: our own rows, written only by this module from values the kernel checked against each tool's input schema.
const stored = <T>(v: unknown): T => v as T;

export function meetingOf(r: Dict): Meeting {
  return {
    id: String(r.id),
    ...(str(r.series_id) ? { series_id: String(r.series_id) } : {}),
    title: String(r.title),
    start_at: iso(r.start_at),
    end_at: iso(r.end_at),
    ...(str(r.timezone) ? { timezone: String(r.timezone) } : {}),
    attendees: Array.isArray(r.attendees) ? r.attendees.filter(isMap).map((a) => ({ ...(str(a.name) ? { name: String(a.name) } : {}), ...(str(a.email) ? { email: String(a.email) } : {}) })) : [],
    ...(str(r.html_link) ? { html_link: String(r.html_link) } : {}),
    ...(typeof r.organized_by_owner === "boolean" ? { organized_by_owner: r.organized_by_owner } : {}),
    dated: r.dated !== false,
    ...(isMap(r.extraction) ? { extraction: stored<Extraction>(r.extraction) } : {}),
    ...(typeof r.note === "string" ? { note: r.note } : {}),
    ...(str(r.note_hash) ? { note_hash: String(r.note_hash) } : {}),
    ...(r.note_edited === true ? { note_edited: true as const } : {}),
    ...(r.title_edited === true ? { title_edited: true as const } : {}),
    ...(r.published_at ? { published_at: iso(r.published_at) } : {}),
    deleted: r.deleted === true,
    rev: Number(r.rev),
    changed_at: iso(r.changed_at),
    ...(r.pub_rev !== null && r.pub_rev !== undefined ? { pub_rev: Number(r.pub_rev) } : {}),
  };
}

export async function source(q: Query, id: string): Promise<Source | undefined> {
  const { rows } = await q("select * from sources where id = $1", [id]);
  return rows[0] ? sourceOf(rows[0]) : undefined;
}

export async function decision(q: Query, sourceId: string): Promise<Decision | undefined> {
  const { rows } = await q("select * from decisions where source_id = $1", [sourceId]);
  const r = rows[0];
  if (!r) return undefined;
  return {
    source_id: String(r.source_id),
    status: r.status === "matched" || r.status === "needs_review" || r.status === "ignored" ? r.status : "unmatched",
    score: typeof r.score === "number" ? r.score : null,
    ...(str(r.event_id) ? { event_id: String(r.event_id) } : {}),
    candidates: Array.isArray(r.candidates) ? stored<StoredCandidate[]>(r.candidates) : [],
    explanation: String(r.explanation ?? ""),
    decided_by: r.decided_by === "owner" || r.decided_by === "agent" ? r.decided_by : "matcher",
    calendar_complete: r.calendar_complete === true,
  };
}

export async function saveDecision(q: Query, d: Decision): Promise<void> {
  await q(
    `insert into decisions (source_id, status, score, event_id, candidates, explanation, decided_by, calendar_complete) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (source_id) do update set status = excluded.status, score = excluded.score, event_id = excluded.event_id, candidates = excluded.candidates,
       explanation = excluded.explanation, decided_by = excluded.decided_by, calendar_complete = excluded.calendar_complete`,
    [d.source_id, d.status, d.score, d.event_id ?? null, JSON.stringify(d.candidates), d.explanation, d.decided_by, d.calendar_complete === true],
  );
}

export async function meeting(q: Query, id: string): Promise<Meeting | undefined> {
  const { rows } = await q("select * from meetings where id = $1", [id]);
  return rows[0] ? meetingOf(rows[0]) : undefined;
}

/** Renders a meeting's note from its extraction and the sources still behind it. */
export async function renderMeetingNote(q: Query, m: Meeting, x: Extraction, o: { timezone: string; title?: string }): Promise<{ note: string; hash: string }> {
  const { rows } = await q(
    "select s.title, s.web_link from sources s join meeting_sources l on l.source_id = s.id where l.meeting_id = $1 and s.status not in ('superseded', 'ignored') order by s.seq",
    [m.id],
  );
  const note = renderNote(
    {
      title: o.title ?? m.title,
      start_at: m.start_at,
      end_at: m.end_at,
      timezone: m.timezone ?? o.timezone,
      attendees: m.attendees.map((p) => p.name ?? p.email ?? "").filter(Boolean),
      html_link: m.html_link ?? null,
    },
    x,
    rows.map((r) => ({ label: String(r.title), link: typeof r.web_link === "string" ? r.web_link : null })),
  );
  return { note, hash: sha256(note) };
}

/** Re-renders a published note that was not hand-edited, updating note_hash when it changed. */
export async function refreshPublishedNote(q: Query, m: Meeting, timezone: string): Promise<boolean> {
  if (m.note_edited === true || !m.extraction) return false;
  const rendered = await renderMeetingNote(q, m, m.extraction, { timezone });
  if (rendered.hash === m.note_hash) return false;
  await q("update meetings set note = $2, note_hash = $3 where id = $1", [m.id, rendered.note, rendered.hash]);
  return true;
}

/**
 * Sets a source's status and what it owes next (C3): a matched or new revision is due now; one that could not be matched,
 * or failed, is due after the shared backoff, min(2^fails min, 1 h), and is never given up on; a published, ignored,
 * superseded or review-waiting one owes nothing. `backoff` makes a pending revision wait the same way (calendar unavailable).
 */
export async function setStatus(q: Query, id: string, status: Status, detail?: string, backoff = false): Promise<void> {
  const waits = status === "unmatched" || status === "failed" || (backoff && status === "pending");
  await q(
    `update sources set status = $2, detail = $3,
       fails = case when $4 then fails + 1 else 0 end,
       next_at = case when $4 then now() + make_interval(mins => least(power(2, least(fails + 1, 6))::int, 60)) when $2 in ('pending', 'matched') then now() end,
       claim = null, claim_until = null where id = $1`,
    [id, status, detail ?? null, waits],
  );
}

/** The meeting a source is linked to. */
export async function meetingOfSource(q: Query, sourceId: string): Promise<Meeting | undefined> {
  const { rows } = await q("select m.* from meetings m join meeting_sources l on l.meeting_id = m.id where l.source_id = $1", [sourceId]);
  return rows[0] ? meetingOf(rows[0]) : undefined;
}

/** Links a source to one meeting only, and tombstones a published meeting the source leaves with no source at all. */
export async function link(q: Query, sourceId: string, meetingId: string): Promise<void> {
  const { rows } = await q("delete from meeting_sources where source_id = $1 and meeting_id <> $2 returning meeting_id", [sourceId, meetingId]);
  for (const r of rows) await orphan(q, String(r.meeting_id));
  await q("insert into meeting_sources (meeting_id, source_id) values ($1, $2) on conflict do nothing", [meetingId, sourceId]);
}

export async function unlink(q: Query, sourceId: string): Promise<void> {
  const { rows } = await q("delete from meeting_sources where source_id = $1 returning meeting_id", [sourceId]);
  for (const r of rows) await orphan(q, String(r.meeting_id));
}

/**
 * Taken before any change that draws a new `rev`, and held to the commit: revisions then commit in the order they were
 * drawn, so the `meetings` source, reading past the last one it committed, never steps over one still in flight.
 */
export async function lockRevs(q: Query): Promise<void> {
  await q("select pg_advisory_xact_lock(hashtext('mod_meetings.meetings_rev'))");
}

/** Serializes the writes about one Drive file (registering a revision, publishing one) to the end of the transaction. */
export async function lockFile(q: Query, fileId: string): Promise<void> {
  await q("select pg_advisory_xact_lock(hashtext('mod_meetings.file:' || $1))", [fileId]);
}

/** Tombstones a published meeting that no live source holds up any more. */
export async function orphan(q: Query, meetingId: string): Promise<void> {
  // A superseded or ignored revision's link no longer holds the meeting up.
  const left = await q("select 1 from meeting_sources l join sources s on s.id = l.source_id where l.meeting_id = $1 and s.status not in ('superseded', 'ignored') limit 1", [meetingId]);
  if (!left.rowCount) await lockRevs(q);
  if (!left.rowCount) await q("update meetings set deleted = true, rev = nextval('meetings_rev'), changed_at = now() where id = $1 and published_at is not null and not deleted", [meetingId]);
}

/** Whether the owner organised the event: the calendar says so, or the organizer is one of the owner's own addresses; unknown when it names no organizer. */
function organizedByOwner(e: CalendarEvent, selfEmails: string[]): boolean | null {
  if (!e.organizer) return null;
  return e.organizer.self === true || (e.organizer.email !== undefined && selfEmails.includes(e.organizer.email.toLowerCase()));
}

type MeetingRow = { id: string; series_id: string | null; title: string; start: string; end: string; timezone: string | null; attendees: { name?: string; email?: string }[]; html_link: string | null; organized: boolean | null; dated: boolean };
type MeetingUpsert = { unscheduled?: { id: string; title: string; start: string; end: string; timezone: string; dated: boolean }; timezone?: string };

/** The meeting row a calendar event writes. */
function meetingRowOf(e: CalendarEvent, selfEmails: string[]): MeetingRow {
  return {
    id: e.id,
    series_id: e.series_id ?? null,
    title: e.title || "Untitled meeting",
    start: e.start,
    end: e.end,
    timezone: e.timezone ?? null,
    attendees: e.attendees.filter((a) => !a.self).map((a) => ({ ...(a.name !== undefined ? { name: a.name } : {}), ...(a.email !== undefined ? { email: a.email } : {}) })),
    html_link: e.html_link ?? null,
    organized: organizedByOwner(e, selfEmails),
    dated: true,
  };
}

/** The meeting row for a calendar occurrence, created or refreshed from the event (a published meeting comes back). */
export async function upsertMeeting(q: Query, e: CalendarEvent, selfEmails: string[], o: MeetingUpsert = {}): Promise<string> {
  const timezone = o.timezone ?? "UTC";
  const unscheduled = o.unscheduled;
  const m: MeetingRow = unscheduled
    ? { id: unscheduled.id, series_id: null, title: unscheduled.title, start: unscheduled.start, end: unscheduled.end, timezone: unscheduled.timezone, attendees: [], html_link: null, organized: null, dated: unscheduled.dated }
    : meetingRowOf(e, selfEmails);
  await lockRevs(q);
  const prior = await meeting(q, m.id);
  const title = prior?.title_edited === true ? prior.title : m.title;
  const { rows } = await q(
    `insert into meetings (id, series_id, title, start_at, end_at, timezone, attendees, html_link, organized_by_owner, dated) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (id) do update set series_id = excluded.series_id, title = excluded.title, start_at = excluded.start_at, end_at = excluded.end_at,
       timezone = excluded.timezone, attendees = excluded.attendees, html_link = excluded.html_link, organized_by_owner = coalesce(excluded.organized_by_owner, meetings.organized_by_owner),
       dated = excluded.dated, deleted = false, rev = nextval('meetings_rev'), changed_at = now() returning *`,
    [m.id, m.series_id, title, m.start, m.end, m.timezone, JSON.stringify(m.attendees), m.html_link, m.organized, m.dated],
  );
  const updated = rows[0] ? meetingOf(rows[0]) : undefined;
  const moved =
    prior !== undefined &&
    updated !== undefined &&
    (prior.title !== updated.title ||
      Date.parse(prior.start_at) !== Date.parse(updated.start_at) ||
      Date.parse(prior.end_at) !== Date.parse(updated.end_at) ||
      (prior.timezone ?? undefined) !== (updated.timezone ?? undefined) ||
      (prior.html_link ?? undefined) !== (updated.html_link ?? undefined) ||
      canonicalJson(prior.attendees) !== canonicalJson(updated.attendees));
  if (moved && updated?.published_at) await refreshPublishedNote(q, updated, timezone);
  return m.id;
}

/** Refreshes a meeting from a calendar event when its title, times, series, guests, link or organizer moved; answers its id. */
export async function refreshMeeting(q: Query, e: CalendarEvent, selfEmails: string[], timezone = "UTC"): Promise<string> {
  const row = meetingRowOf(e, selfEmails);
  const m = await meeting(q, e.id);
  const same =
    m !== undefined &&
    !m.deleted &&
    m.dated &&
    Date.parse(row.start) === Date.parse(m.start_at) &&
    Date.parse(row.end) === Date.parse(m.end_at) &&
    (m.title_edited === true || row.title === m.title) &&
    (row.series_id ?? undefined) === m.series_id &&
    (row.timezone ?? undefined) === m.timezone &&
    (row.html_link ?? undefined) === m.html_link &&
    (row.organized === null || row.organized === m.organized_by_owner) &&
    canonicalJson(row.attendees) === canonicalJson(m.attendees);
  return same ? e.id : upsertMeeting(q, e, selfEmails, { timezone });
}
