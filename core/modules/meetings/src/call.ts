// A call Aiden took notes in (the optional `calls` add-on): its transcript becomes a source like a Meet document, matched by the
// id of the calendar event it joined, never by title, so Google's own documents of the meeting land on the same one.
import { createHash } from "node:crypto";
import { isMap } from "@aidenhq/core-sdk";
import { link, lockFile, lockRevs, saveDecision, setStatus, upsertMeeting, type Query } from "./store.ts";
import type { CalendarEvent } from "./types.ts";

const str = (v: unknown): string => (typeof v === "string" ? v : "");

const eventOf = (v: unknown): CalendarEvent | undefined =>
  isMap(v) && typeof v.id === "string" && typeof v.start === "string" && typeof v.end === "string"
    ? ({ ...v, title: str(v.title), attendees: Array.isArray(v.attendees) ? v.attendees : [], attachments: Array.isArray(v.attachments) ? v.attachments : [] } as CalendarEvent) // as: the calls module sends the calendar event it read, in the shape meeting_match takes
    : undefined;

/** Keeps the transcript as a source revision; true when it is new. A call rejoined later sends it again, longer. */
export async function onCall(q: Query, body: unknown, timezone = "UTC"): Promise<boolean> {
  const b = isMap(body) ? body : {};
  const call = str(b.call);
  const content = str(b.text);
  const start = str(b.start);
  if (!call || !content || !start) return false;
  const event = eventOf(b.event);
  const fileId = `call:${call}`;
  const hash = createHash("sha256").update(content).digest("hex");
  const id = `${fileId}@${hash.slice(0, 12)}`;
  // The title Meet gives its own transcripts, so the matcher reads the occurrence's start from it.
  const title = `${event?.title || str(b.title)} (${start.slice(0, 10)} ${start.slice(11, 16)} UTC) - Transcript`;
  await lockRevs(q);
  await lockFile(q, fileId);
  const ins = await q(
    `insert into sources (id, file_id, version, title, modified_at, content, content_hash, hints, next_at) values ($1, $2, $3, $4, $5, $6, $7, '{}', now())
     on conflict (file_id, content_hash) do nothing`,
    [id, fileId, hash.slice(0, 12), title, str(b.ended) || start, content, hash],
  );
  if (!ins.rowCount) return false;
  await q("update sources set status = 'superseded', next_at = null, claim = null where file_id = $1 and id <> $2 and status in ('pending', 'matched', 'unmatched', 'needs_review', 'failed')", [fileId, id]);
  if (!event) return true;
  await link(q, id, await upsertMeeting(q, event, [], { timezone }));
  const candidate = { event_id: event.id, title: event.title, start: event.start, end: event.end, score: 1, components: { temporal: 1, title: 1, attendees: 0, filename: 0, link: 1 }, explicit_link: true, notes: [], event };
  await saveDecision(q, { source_id: id, status: "matched", score: 1, event_id: event.id, candidates: [candidate], explanation: "Aiden took these notes in this meeting's call.", decided_by: "matcher" });
  await setStatus(q, id, "matched", "taken in the meeting's own call");
  return true;
}
