---
name: owner-recheck
description: "Rechecks this run's slice of the owner's stale tasks against their PRs and sources, and closes or cancels each on evidence. Use on the \"Owner tasks: re-triage\" run (every 6 hours)."
tools: [ core.owner_tasks_recheck, core.task_get, core.task_close ]
---

# Owner-task recheck

Call `owner_tasks_recheck` once: it returns this run's slice, at most 20 of the owner's open tasks untouched for 48 hours,
least recently checked first, and marks them checked so the next run takes the next slice. Closing follows the
`owner-triage` skill's "Closing on evidence". For each task:

1. A PR row with `asks: true` (the PR its filer put on its `PR:` line: an ask to review, approve or merge it):
   - Merged: with `asked_at` set and no `reopened_at`, `pr_state` showing it merged settles the ask. With a `reopened_at`, only a
     merge after it does: read its `merged_at` in the `pr_stats` warehouse view.
   - `finishes: review` or `approve`: the owner's own review (`pr_reviews`, by the owner's GitHub login, `submitted_at` at or
     after `asked_at`) settles a review ask; an approve ask needs one with state `approved`. `pr_state`'s `approved` is any
     writer's, so it is not the owner's review. A comment or a request for changes settles neither; a merge ask only its merge.
   - Closed without merging, by `pr_state` now, at or after `asked_at` (`pr_stats.closed_at`): the ask is gone, `task_close` it
     cancelled citing it (unless the owner's review already settled it).
   - `asked_at` null (older than the event history): no PR time is decisive; read the task's comments for a reopen first.
   Settled: `task_get` it; still open and not reopened since, `task_close` it done citing the PR. Evidence you can't read
   leaves the task open.
2. Otherwise `task_get` it, then read its source (the `Source:` link or marker) and, where it points elsewhere, the related
   sources you can read: the conversation's later messages, the email thread, the calendar event, a linked issue or PR. Close it
   on evidence, cancel it when withdrawn or a duplicate, or leave it open.
3. Each source read once per run: tasks from the same conversation or repository share one read.

Then `task_close` the run task with the counts: checked, closed, cancelled, left open, and `due` (the tasks still waiting
their turn). The run does nothing else: placing and preparing tasks are their filers' and the chief of staff's.
