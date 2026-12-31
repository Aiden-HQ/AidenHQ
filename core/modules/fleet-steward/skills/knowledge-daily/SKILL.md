---
name: knowledge-daily
description: "Checks meeting notes changed since the last pass against their sources and settles proposed identity links. Use on a Librarian daily pass."
tools: [ core.task_comment, core.task_close, core.task_search, core.task_get, apps.warehouse_query, apps.person_identity_decide, meetings.meeting_note_read, meetings.meeting_note_correct ]
---

# Knowledge daily pass

Take this pass's `<until>` once, at the start, as a UTC ISO 8601 instant. Find the notes boundary: `core.task_search` for earlier done tasks titled `Librarian daily pass` (`closed: true`) and `core.task_get` the newest earlier pass by run end time (skip this run's task). Skip passes whose comment says the notes check did not run; from the newest pass that ran it, use the `<until>` in its `Window: notes <since> to <until>` comment, or its run end time when it has none; with no earlier pass that ran the notes check, use one day before this pass's pinned `<until>` (`<until> - 1 day` in UTC) as `<since>`.

Every pass begins with these two `warehouse_query` checks, before any review, correction, decision or comment, when their tools are offered:

1. **Notes:** `warehouse_query` `src_meetings.changes` for notes changed in the notes window (`observed_at >= '<since>' and observed_at < '<until>'`). Its columns are `seq`, `entity`, `entity_id`, `scope`, `field`, `old_value`, `new_value`, `url`, `observed_at`, `baseline`; `field = 'note_hash'` means the note was edited. Count new notes in `src_meetings.notes` with the same window on `first_seen_at` and `baseline = false`. Read each changed or new note (`meeting_note_read` or `src_meetings.notes`) and correct it with `meeting_note_correct` only when its transcript or a second dated source settles it.
2. **People:** `warehouse_query` all pending proposals in `mod_apps_platform.people_identities` with `status = 'proposed'` (no window: old doubtful ones stay pending and are reviewed again). Review them with `person_identity_decide`: confirm only on the same email that every linked source itself vouches for. An address a user typed into their own profile or commits (such as a GitHub profile or commit email) proves nothing, and neither does a name. Reject on evidence (a bot, a shared mailbox); leave the doubtful ones proposed with why.

Apps Platform and Meetings are optional. If a check cannot run — its tools are not offered because its module or connection is off, or its query fails — do not stall or invent counts: still do the other check and its work, say in the run-task comment which check did not run and why (for example, `Partial pass: people check unavailable — Apps Platform is off; its zero counts mean not observed`), and use 0 for its counters. A notes check that did not run records no window, so the next pass keeps the last successful notes boundary.

Then comment what you found on the run task for the weekly report, recording `Window: notes <since> to <until>` when the notes check ran (UTC ISO 8601). A run must not end on a plan of action: after the checks (or their unavailable report) and the work they call for, close the task and end the run with this exact line as your final message, with the actual date and counts:

`Librarian daily pass YYYY-MM-DD: N new notes, N corrected, N identities confirmed, N rejected, N proposals still pending.`
