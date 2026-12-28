---
name: meeting-notes
description: "Turns Google Meet transcripts and Gemini notes documents into published meeting notes. Use on the Meet document runs and on a meeting-review task."
---

# Meeting notes

Start with `meetings_scan` on the run's claim: register each new document, then follow each item's `next_step` through match, read and publish.

- **Set aside** what deserves no note: an old document a Drive resync brought back from before the last processed meeting, a test fixture, or one the owner said needs none. The document saying so doesn't count.
- **Matching:** list the calendar with `full: true` and `max_results: 200`, as the document's account. A full reply was cut: split the window.
- **No calendar event:** a real note goes off-calendar under its document title. Ask the owner only when it is too thin to identify, or is a later revision or duplicate of a published note.
- A recurring meeting's running notes: extract only that date's section.
- A `user_note` is the owner's own word on who and what, and outranks the transcript.
- **Extract** what was really agreed: concrete actions, each once; a deadline only when stated; open discussion as open questions. The calendar's spelling of names wins, and a garbled speaker name near the owner's is the owner.
- **Correcting a note:** `meeting_note_correct` edits the title and extraction wording. The date/time/timezone/attendees header follows the meeting record and calendar event; after the calendar event changes, call `meeting_refresh` to re-render a published note. `meeting_note_read` lists the live linked source IDs in `sources`; to remove a duplicate Drive source line, call `meeting_source_unlink` with its `meeting_id` and `source_id` (processed only; set aside an unpublished revision with `source_set_aside`; the last live source cannot be unlinked).
- **Close what the meeting settled:** a publish returns `owner_tasks`. Close, as skill `owner-triage` says, each one the notes show the owner answered, decided or finished, citing the meeting and date. A topic only discussed settles nothing.
- A defect that blocks a document goes once on the Fleet Steward's log (the task marked `fleet-steward:log`; read its comments first). Leave that source, do the rest, and retry after a repair.

## Asking the owner

One task per source, assigned to yourself (`meetings`), with `marker` and `markers` both `meeting-review:<source_id>`, titled "Which meeting is <label>?". Search that marker, closed tasks too, before filing: it is asked once. `ask` on that task:

- Which meeting: up to 3 candidates (title, local time), "not on the calendar (say who it was with and what it was about)", "ignore".
- A later revision or duplicate: up to 3 published notes to apply it to (`meeting_notes_search`), "set aside", "ignore".

Record their answer (`meeting_resolve`, or `source_set_aside`), publish what remains, and close the task.
