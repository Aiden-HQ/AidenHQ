---
name: knowledge-daily
description: "Checks new and changed meeting notes and fixes what their own sources settle. Use on a \"Librarian daily pass\" run."
tools: [ core.task_comment, core.task_close ]
---

# Knowledge daily pass

Without the meetings tools (`meeting_notes_search`, `meeting_note_read`), close with "no notes to check".

1. **Notes** new or changed since yesterday (`meeting_notes_search`): duplicates, contradictions, facts with no source and
   date. Fix a meeting note with `meeting_note_correct` only when its own transcript or a second dated source settles it;
   record the rest for the weekly report.
2. **People** (with `person_identity_decide`): each proposed identity link. Confirm it (the evidence as the reason) only when
   the same email is on every linked account; a display name that differs (a GitHub login) is no doubt. Doubtful (a shared or
   role mailbox, a second account, one email on two people) stays proposed with the reason; reject only on evidence (a bot).
3. Comment the findings on your run task; `task_close` with counts.
