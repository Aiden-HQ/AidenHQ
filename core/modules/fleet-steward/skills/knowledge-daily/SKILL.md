---
name: knowledge-daily
description: "Checks new and changed meeting notes, fixes what their own sources settle, and confirms obvious identity links. Use on a \"Librarian daily pass\" run."
tools: [ core.task_comment, core.task_close ]
---

# Knowledge daily pass

Without the meetings tools (`meeting_notes_search`, `meeting_note_read`), skip step 1; without `apps.warehouse_query` and `apps.person_identity_decide`, skip step 2.

1. **Notes** new or changed since yesterday (`meeting_notes_search`): duplicates, contradictions, facts with no source and
   date. Fix a meeting note with `meeting_note_correct` only when its own transcript or a second dated source settles it;
   record the rest for the weekly report.
2. **People:** `people_identities` with `status = 'proposed'` (`warehouse_query`). Confirm (`person_identity_decide`, evidence
   as reason) only when the same email is on every linked source user, and only when that email is verified by the sources (a
   Slack workspace member's address, a HubSpot contact's) or a second independent signal agrees (both accounts belong to the
   same organisation). An address a user sets on themselves proves nothing: a GitHub profile or commit address
   (`src_github.users`) is one, so a match that rests on it alone stays proposed with its reason for the owner. Display names
   often differ across tools (a GitHub login is not a doubt), and a name never confirms: never link people on a name match. The
   tool re-reads each source's current email and refuses a confirm when the source has changed it, or when the person already
   has an approved account from that source (one account per source per person): leave the proposal pending and record the stale
   approved link in the findings for follow-up. Doubtful (a shared or role mailbox, a second account, an email on two people)
   stays proposed with the reason; reject only on evidence (a bot, a shared mailbox).
3. Comment the findings on your run task; `task_close` with counts.
