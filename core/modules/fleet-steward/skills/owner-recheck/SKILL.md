---
name: owner-recheck
description: "Rechecks this run's slice of the owner's stale tasks against their PRs and sources, and closes or cancels each on evidence. Use on the \"Owner tasks: re-triage\" run (every 6 hours)."
tools: [ core.owner_tasks_recheck, core.task_get, core.task_close ]
---

# Owner-task recheck

Call `owner_tasks_recheck` once: it returns this run's slice, at most 20 of the owner's open tasks untouched for 48 hours,
least recently checked first, and marks them checked so the next run takes the next slice. Closing follows the
`owner-triage` skill's "Closing on evidence". For each task:

1. A task with a `close` or `cancel` hint: the hint is computed in code from the item's state and the owner's own reviews (`asks`
   marks the item the filer's `PR:` line names; `finishes` says what settles it, each at or after `asked_at`). `task_get` the
   task: still open and not reopened since, `task_close` it (`close`: done, `cancel`: cancelled) citing the hint's words.
   A comment or a request for changes settles a review ask only as the hint says; a merge ask only its merge.
   With `asked_at` null (older than the event history) no time is decisive: read the task's comments for a reopen first.
   A link with no state (a source that could not answer: `linked_unavailable`) leaves the task open.
2. Otherwise `task_get` it, then read its source (the `Source:` link or marker) and, where it points elsewhere, the related
   sources you can read: the conversation's later messages, the email thread, the calendar event, a linked issue or PR. Close it
   on evidence, cancel it when withdrawn or a duplicate, or leave it open. `owner_accounts` names the owner's own account on each
   connection (their GitHub login, for one). A name match alone is not evidence: code review posts through that account, so a
   review or comment carrying an `aidenhq-review-run` marker is ours, not the owner's.
3. Each source read once per run: tasks from the same conversation or repository share one read.

Then `task_close` the run task with the counts: checked, closed, cancelled, left open, and `due` (the tasks still waiting
their turn). The run does nothing else: placing and preparing tasks are their filers' and the chief of staff's.
