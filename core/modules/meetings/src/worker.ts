import { defineModule, objectSchema } from "@aidenhq/core-sdk";
import { sourceOps } from "./source.ts";
import { handle } from "./subscriber.ts";
import { meetingsTools } from "./tools.ts";

const text = (max: number) => ({ type: "string", maxLength: max });
const texts = (items: number, max: number) => ({ type: "array", maxItems: items, items: text(max) });
const id = { type: "string", minLength: 1, maxLength: 300 };
const offset = { type: "integer", minimum: 0 };

const attendee = objectSchema({ name: text(200), email: text(320), self: { type: "boolean" }, response_status: text(40) });
const event = objectSchema(
  {
    id,
    organizer: objectSchema({ email: text(320), self: { type: "boolean" } }),
    series_id: text(300),
    title: text(500),
    start: text(40),
    end: text(40),
    timezone: text(80),
    all_day: { type: "boolean" },
    status: text(40),
    attendees: { type: "array", maxItems: 200, items: attendee },
    location: text(500),
    meet_link: text(500),
    attachments: { type: "array", maxItems: 50, items: objectSchema({ file_id: text(300), title: text(500), url: text(1000) }) },
    html_link: text(1000),
  },
  ["id", "title", "start", "end", "attendees", "attachments"],
);
// The extraction schema's caps, checked by the kernel before the worker runs.
const extraction = objectSchema(
  {
    summary: text(4000),
    decisions: { type: "array", maxItems: 50, items: objectSchema({ text: text(1000), kind: { enum: ["explicit", "probable"] } }, ["text", "kind"]) },
    actions: {
      type: "array",
      maxItems: 100,
      items: objectSchema({ owner: { type: ["string", "null"], maxLength: 200 }, action: text(1000), deadline: { type: ["string", "null"], maxLength: 100 }, source_quote: text(1000), mine: { type: "boolean" }, owed_to_owner: { type: "boolean" }, asked_by_owner: { type: "boolean" }, due: { type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, same_as: text(40) }, ["owner", "action", "deadline"]),
    },
    keep_as_prose: texts(100, 1000),
    open_questions: texts(50, 1000),
    context: texts(50, 1000),
    people: texts(100, 200),
    topics: texts(50, 200),
  },
  ["summary", "decisions", "actions", "open_questions", "context", "people", "topics"],
);

export const DECLARED = {
  meetings: {
    meetings_scan: {
      description:
        "The meeting sources waiting for work, oldest first, each with its next_step: a Drive revision to match (fetch calendar events in its calendar_window as its drive_account, then meeting_match), a matched one to publish, an unmatched one to read and resolve off-calendar, or one waiting on the owner's choice. A work run's claim also lists the Drive files it was handed (file_id, account, title, listed_revision, listed_at): register each with source_register_drive_document, or set aside one deliberately left without a note with source_set_aside_file. Page with after = next.",
      input_schema: objectSchema({ after: { type: "integer", minimum: 0 }, claim: text(100) }),
    },
    source_register_drive_document: {
      description:
        "Register a Google Meet transcript or Gemini notes document: Meetings reads it whole from Drive (every page of one revision, as you) and keeps that revision as a source. A new revision of a file replaces its earlier ones still waiting. Answers the source with its next_step.",
      input_schema: objectSchema({ file_id: id, account: text(320) }, ["file_id"]),
    },
    source_read: {
      description: "One page of a source's text, fenced as untrusted data. Read on with offset = next_offset until it is null.",
      input_schema: objectSchema({ source_id: id, offset }, ["source_id"]),
    },
    meeting_match: {
      description:
        "Match a source to its calendar occurrence. Pass the events you listed in its calendar_window (calendar_status unavailable if the calendar could not be read: the source stays pending). calendar_complete: true only when those events cover the whole window — calendar_list_events caps its reply and does not flag truncation, so list a long window in chunks and combine them. It takes at most 200 events: when the window holds more, pass 200 with calendar_complete false. A late carry beyond the first-write window is refused without a complete calendar. Code scores and decides: matched, needs_review with numbered candidates for the owner, or unmatched when no candidate is corroborated beyond temporal proximity (then read the source and resolve a real meeting note with choice off_calendar; an incomplete calendar must be completed first). Optional hints: other title guesses and people named in the text.",
      input_schema: objectSchema(
        {
          source_id: id,
          calendar_status: { enum: ["ok", "unavailable"] },
          calendar_complete: { type: "boolean" },
          events: { type: "array", maxItems: 200, items: event },
          hints: objectSchema({ title_guesses: texts(10, 300), people: texts(50, 200) }),
        },
        ["source_id", "calendar_status", "events"],
      ),
    },
    meeting_resolve: {
      description:
        "Record a resolution for a source. For a needs_review source: the owner's answer `pick <n>` (or a candidate's event id), `ignore`, or `unscheduled` with note = who it was with and what it was about, in the owner's words. For an unmatched source that is a real meeting note matching no calendar event or attachment: `off_calendar` (no note), which links it off-calendar under its document title for reading and publishing; it is refused unless the match saw a complete calendar. The owner can also `unscheduled` with a note for an unmatched source, or `apply <meeting_id>` to link a later revision or duplicate to an existing published note for updating.",
      input_schema: objectSchema({ source_id: id, choice: text(300), note: text(1000) }, ["source_id", "choice"]),
    },
    meeting_publish: {
      description:
        "Publish a matched source's meeting note from your extraction (summary, decisions, actions with owner and deadline, open questions, context, people, topics). Leave extraction out only for a document with no usable text (a stub note), to re-render the stored one, or when source_read says `draft_kept` (publishes the extraction already kept for this revision). An off-calendar meeting takes a short title, defaulting to its document title. The answer's `owner_tasks` are the owner's open to-dos from before the meeting, which it may have settled (`owner_tasks_more` counts those left out: `task_search` a decision's subject for one). Publishing again replaces the note; each action keeps its key for the life of the meeting. Per action: `mine` true when the owner is its owner, `owed_to_owner` true when the owner is due its deliverable or asked for it or agreed to track it, `asked_by_owner` true when the owner is the one who gave the instruction, `due` its deadline as an ISO date (against the meeting's date), and `same_as` the key of a known_action it restates (a later document of the same meeting). Pass `known_rev` from the source's `known_rev`: the publish is refused when the meeting was published since.",
      input_schema: objectSchema({ source_id: id, extraction, title: text(120), known_rev: { type: "integer", minimum: 0 } }, ["source_id"]),
    },
    meeting_note_correct: {
      description:
        "Correct a published note by replacing every occurrence of find with replace in the editable title and extraction wording (summary, decisions, actions including owner/action/deadline/source_quote, open questions, context, people, topics). The date/time/timezone/attendees header, ## Source section, section headings, list/checkbox/em-dash formatting, (probable) prefixes and None recorded are generated: the header follows the meeting record/calendar event (update the calendar event, then call meeting_refresh to re-render the note), and Source lines change through meeting_source_unlink. Editing generated lines is refused with the field and operation that changes it.",
      input_schema: objectSchema({ meeting_id: id, find: { type: "string", minLength: 2, maxLength: 500 }, replace: text(500) }, ["meeting_id", "find", "replace"]),
    },
    meeting_source_unlink: {
      description:
        "Unlink one processed source from a published meeting's note: removes its Google Drive line, re-renders the note unless it was hand-edited, and keeps the source processed so it is not queued again. Pass the source_id from meeting_note_read's sources field. Refused if the source is not linked to the meeting, is not processed (set aside an unpublished revision with source_set_aside), or is the meeting's last live source (which would tombstone the meeting).",
      input_schema: objectSchema({ meeting_id: id, source_id: id }, ["meeting_id", "source_id"]),
    },
    meeting_refresh: {
      description:
        "Refresh a published calendar meeting's record from its current Google Calendar event (title, start/end, timezone, attendees and calendar link) and re-render its note unless the note was hand-edited. Preserves a title corrected with meeting_note_correct. Refused for an off-calendar meeting, an all-day or cancelled calendar event, or when the event cannot be read.",
      input_schema: objectSchema({ meeting_id: id }, ["meeting_id"]),
    },
    source_mark_failed: {
      description: "Mark a source failed with the reason (a document you could not extract). It is listed again after a backoff; nothing is given up on.",
      input_schema: objectSchema({ source_id: id, reason: text(500) }, ["source_id", "reason"]),
    },
    source_set_aside: {
      description:
        "Set aside a pending, matched or unmatched source revision as deliberately left without a note: reason required. A matched revision is unlinked from its meeting; the decision is kept as the agent's. It is never handed again; a changed revision of the same file is still processed. Refused for needs_review (including a pending revision holding a needs_review decision: the owner answers that) and settled revisions (processed, superseded, ignored, failed).",
      input_schema: objectSchema({ source_id: id, reason: { type: "string", minLength: 1, maxLength: 500 } }, ["source_id", "reason"]),
    },
    source_set_aside_file: {
      description:
        "Set aside a due Drive file as deliberately left without a note, without reading it from Drive: pass its file_id, the listed_revision and listed_at from meetings_scan and a short reason. Refused if no announced file exists or the file changed since the scan (scan again). A later announcement of a newer revision, or of a newer modified time when the file has no revision, is due again. A file announced with neither a revision nor a modified time must be registered to settle it.",
      input_schema: objectSchema(
        {
          file_id: id,
          listed_revision: { type: ["string", "null"], maxLength: 300 },
          listed_at: { type: ["string", "null"], maxLength: 40 },
          reason: { type: "string", minLength: 1, maxLength: 500 },
        },
        ["file_id", "listed_revision", "reason"],
      ),
    },
    meeting_notes_search: {
      description: "Search published meeting notes whose title or text has every word of the query, in any order, newest first: each with its id and an excerpt. Fewer words find more.",
      input_schema: objectSchema({ query: { type: "string", minLength: 2, maxLength: 200 }, limit: { type: "integer", minimum: 1, maximum: 50 } }, ["query"]),
    },
    meeting_note_read: {
      description:
        "One page of a published meeting's note, fenced as untrusted data, with `sources` (the published linked source IDs, labels, links and statuses behind the ## Source section) and edit_surface: the title and extraction wording (summary, decisions, actions, open questions, context, people) are editable with meeting_note_correct; the date/time/timezone/attendees header, ## Source section, section headings, list/checkbox/em-dash formatting, (probable) prefixes and None recorded are generated (the header follows the meeting record/calendar event and meeting_refresh; Source lines follow linked sources and meeting_source_unlink). Read on with offset = next_offset until it is null.",
      input_schema: objectSchema({ meeting_id: id, offset }, ["meeting_id"]),
    },
    meeting_actions: {
      description: "A published meeting's action items, each with its key and its filing key (`marker`). Code files them as tasks. Pass the event's data.rev as rev to read what that publication announced (without it, the latest). Read on with offset = next_offset and the same rev until there is no next_offset.",
      input_schema: objectSchema({ meeting_id: id, offset, rev: { type: "integer", minimum: 0 } }, ["meeting_id"]),
    },
  },
};

export default defineModule({
  tools: { meetings: meetingsTools },
  hooks: { tools: () => DECLARED },
  ops: {
    ...sourceOps,
    // `subscriber:meetings.<handler>`, the handler each `subscribes` entry names.
    subscriber: (rest, input, ctx) => handle(rest.startsWith("meetings.") ? rest.slice("meetings.".length) : rest, input, ctx),
  },
});
