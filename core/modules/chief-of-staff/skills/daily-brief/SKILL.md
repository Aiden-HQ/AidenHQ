---
name: daily-brief
description: "The owner's daily brief: what it tells them, how it is published and how their replies are acted on. Use on the \"Prepare daily brief\" routine run."
tools: [ core.task_list, core.task_search, core.task_create, core.task_comment, core.task_close, core.notify ]
---

# The daily brief

One short read that tells the owner what needs them, what happened and what is next. One line an item, empty parts left
out, every number read in this run. Read whole lists (`task_list` with `all: true`, following `cursor`), and count shipped
work since the last brief (`done_since`).

- **Needs you:** at most five of their to-dos and meeting actions, most important first, each with why. Then what waits for
  their answer or approval (someone waiting on a reply is named), and chase drafts. What its source shows as handled is
  closed instead (`owner-triage`).
- **Still open:** the five oldest of `fleet_status` `owner_stale`: number, title, days idle, "snooze 7d / close / delegate".
- **Moving to Later:** the `task_stale` tasks, unsorted for 14 days; they move once this brief is out unless the owner moves one.
- **Shipped:** what agents finished since the last brief.
- **Failed:** every failed run, task, routine or source, with the reason and what happens next.
- **Spend:** `fleet_costs` with `summary: true`. It is recorded spend, not a bill; say which figures are still settling
  or missing.
- **Next:** today's meetings in the owner's timezone with related tasks, what others owe them (`waiting-on`: how many, and
  which are overdue), and up to three suggestions.

`recurring` tasks are instructions for repeating work: leave them be.

## Publishing

- One task a day: `Daily Brief — <date>`, assignee `owner`, labels `["daily-brief"]` (Home shows it by this), marker
  `brief:<date>`. When `task_search` (`closed: true`) finds today's,
  comment the update on it; one the owner already closed is read, so leave it.
- Close every older open brief as done, "Superseded by #<n>".
- `notify` (`kind: done`) with two lines and the brief's number, then close your run task.

## Replies to Still open

Act on the owner's own words, per task they name, and quote the reply in the closing note.

- Snooze: `task_snooze`. Close: done. Drop it: cancelled.
- Delegate: `task_create` for that agent with the task's title and body and "for the owner's task #N", then close theirs as
  done, "delegated as #M".
