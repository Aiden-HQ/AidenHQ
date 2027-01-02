---
name: knowledge-daily
description: "Checks meeting notes changed since the last pass against their sources and settles proposed identity links. Use on a Librarian daily pass."
tools: [ core.task_comment, core.task_close, core.task_search, core.task_get, apps.warehouse_query, apps.person_identity_decide, meetings.meeting_note_read, meetings.meeting_note_correct ]
---

# Knowledge daily pass

Start with both checks, then do the work they call for.

- **Notes** changed since the last pass that checked them: `src_meetings.changes` (`observed_at`; `field = 'note_hash'` is an edit), and new ones in `src_meetings.notes` (`first_seen_at`, `baseline = false`). The window runs from where that pass's comment says it ended (with none, the last day) to now, fixed before you query. Correct a note only when its transcript or a second dated source settles it.
- **People:** every row of `mod_apps_platform.people_identities` still `proposed`, however old. Confirm only on the same email that every linked source itself vouches for. An address a user typed into their own profile or commits proves nothing, and neither does a name. Reject on evidence (a bot, a shared mailbox); leave the doubtful ones proposed with why.

Comment what you found on the run task for the weekly report, with `Window: notes <since> to <until>` (UTC) when you checked them. When a check can't run (its module is off, a query fails), do the other and say which one and why: its zeros mean not observed.

Close the task and end with this line:

`Librarian daily pass YYYY-MM-DD: N new notes, N corrected, N identities confirmed, N rejected, N proposals still pending.`
