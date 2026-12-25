---
name: owner-recheck
description: "Rechecks this run's slice of the owner's stale tasks against their PRs and sources, and closes or cancels each on evidence. Use on the \"Owner tasks: re-triage\" run (every 6 hours)."
tools: [ core.owner_tasks_recheck, core.task_get, core.task_close ]
---

# Owner-task recheck

Call `owner_tasks_recheck` once: it returns this run's slice, at most 20 of the owner's open tasks untouched for 48 hours,
least recently checked first, and marks them checked so the next run takes the next slice. Closing follows the
`owner-triage` skill's "Closing on evidence". For each task:

1. A task the reply shows as `closed` (`done` or `cancelled`): code closed it already, on a hint it computed from the item's
   state and the owner's own reviews (`asks` marks the item the filer's `PR:` line names; `finishes` says what settles it, each
   at or after `asked_at`; a comment or a request for changes settles a review ask only as the hint says, a merge ask only its
   merge). Count it; touch nothing. With `asked_at` null (older than the event history) no time is decisive and code closes
   nothing: read the task's comments for a reopen first. A link with no state (`linked_unavailable`) leaves the task open.
2. Any other task: `task_get` it, then read its source (the `Source:` link or marker) and, where it points elsewhere, the related
   sources you can read: the conversation's later messages, the email thread, the calendar event, a linked issue or PR. Still open there, look where
   the owner may have finished it: who reacted on the asking message, the owner's later messages with the same people in other
   conversations, and `meeting_notes_search` with two or three short searches (one or two words each). Close it on evidence, cancel it when withdrawn or a duplicate, or leave it open. `owner_accounts` names the owner's own account on each
   connection (their GitHub login, for one). A name match alone is not evidence: code review posts through that account, so a
   review or comment carrying an `aidenhq-review-run` marker is ours, not the owner's.
3. Each source read once per run: tasks from the same conversation or repository share one read, and what one read shows may
   settle another task of the slice.

Then `task_close` the run task with the counts: checked, closed, cancelled, left open, and `due` (the tasks still waiting
their turn). The run does nothing else: placing and preparing tasks are their filers' and the chief of staff's.
