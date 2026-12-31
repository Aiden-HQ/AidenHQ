---
name: knowledge-daily
description: "Checks meeting notes changed since the last pass against their sources and settles proposed identity links. Use on a Librarian daily pass."
tools: [ core.task_comment, core.task_close, apps.warehouse_query, apps.person_identity_decide, meetings.meeting_note_read, meetings.meeting_note_correct ]
---

# Knowledge daily pass

Every pass begins with these two `warehouse_query` checks, before any review, correction, decision or comment:

1. **Notes:** `warehouse_query` `src_meetings.changes` for notes changed since the last pass, normally the last day (`observed_at >= now() - interval '1 day'`); widen the window if the previous pass was missed. Its columns are `seq`, `entity`, `entity_id`, `scope`, `field`, `old_value`, `new_value`, `url`, `observed_at`, `baseline`; `field = 'note_hash'` means the note was edited. Count new notes in `src_meetings.notes` with the same window on `first_seen_at` and `baseline = false`. Read each changed or new note (`meeting_note_read` or `src_meetings.notes`) and correct it with `meeting_note_correct` only when its transcript or a second dated source settles it.
2. **People:** `warehouse_query` pending proposals in `mod_apps_platform.people_identities` with `status = 'proposed'`. Review them with `person_identity_decide`: confirm only on the same email that every linked source itself vouches for. An address a user typed into their own profile or commits (such as a GitHub profile or commit email) proves nothing, and neither does a name. Reject on evidence (a bot, a shared mailbox); leave the doubtful ones proposed with why.

Then comment what you found on the run task for the weekly report. A run must not end on a plan of action: after both checks and the work they call for, close the task and end the run with this exact line as your final message, with the actual date and counts:

`Librarian daily pass YYYY-MM-DD: N new notes, N corrected, N identities confirmed, N rejected, N proposals still pending.`
