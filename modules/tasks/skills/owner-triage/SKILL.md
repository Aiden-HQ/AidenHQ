---
name: owner-triage
description: "The owner's tasks, filed, sorted and closed on evidence: check for the same ask before filing, place each new task in Today, Tomorrow or This week with a one-line reason, and close any owner task once its source shows it answered, delivered or merged, citing the link. Also checking a task before preparing anything for it, reports that supersede the last, and the Fleet Steward's recheck pass. Use whenever you file, prepare, update or close a task for the owner."
---

# Owner triage

The owner sees only what still needs them, already sorted. Whoever files a task sorts it; any agent that sees its source
show it handled closes it. The owner can move or reopen anything; their move always wins (a placement is accepted only while
the task is in New).

## Filing: one concrete ask

A task names one concrete ask of the owner (a decision, an answer, a review, a promised deliverable) and who it is for. Its
title says what the owner does: "Reply to <person>: <topic>" only when that person asked the owner something; "Read: <topic>"
for something the owner pinned or labelled to read. Information that asks nothing of the owner is not a task.

Look for an open owner task with the same ask before you `task_create`: `task_search` the person's name and the ask's key
words. The same commitment, deliverable and requester is one task wherever it came from (a channel thread, a DM, a meeting
action and a pin about it). A match: file with `related_markers: ["<its marker>"]`, which returns that task
(`deduplicated: true`) and files nothing new; when it is yours, one `task_comment` with the new source link. The new source
is recorded on a survivor you filed, so its answer still finds it; when `task_create` warns it was not recorded because
another agent filed the survivor, that filer records it. A match the owner made is theirs: file nothing. A search that failed
or returned an error is not a "no match": file as usual.

## Placing a new task

Right after `task_create` (not on `deduplicated: true`), `task_schedule` with `issue`, `column` and a one-line `reason`
naming the fact that decided it (the task shows it):

- **Today** (`today`): a deadline today or tomorrow, someone blocked on the owner now, or a meeting today it belongs to.
- **Tomorrow** (`tomorrow`): a direct ask waiting on the owner's reply with no date.
- **This week** (`later`): the owner's own promise or meeting action with no date this week, a deadline later this week,
  a pinned read, and a `waiting-on` task ("Owed by <person>; the chaser follows it").
- A stated date after this week: This week, with the date in the reason.
- Unsure: leave it in New. New is for what you can't place.

## Closing on evidence

Any agent closes any open owner task, whoever filed it (another agent, or the owner themselves), once its source shows the
ask finished: `task_finish` with `issue` and a comment that names what happened and cites the link. The close is the
record: one call, no separate "answered" comment. The owner sees each close on Home with one-tap Reopen.

Evidence is the source itself, read now, and it settles this task's own ask:

- the owner's own message that answers the ask, wherever they sent it in that conversation: the thread, or a DM or group
  DM with the person who asked (its permalink);
- the promised thing delivered (the message, file, issue or doc link);
- the PR the task waits on merged (the PR link); a newer task that covers it (its identifier);
- the owner unpinning or unlabelling after answering, or removing the email label that made the task;
- for a meeting's action, the action itself done (its own evidence, as above); the meeting having taken place finishes
  only a task whose ask is that the meeting happens.

Check three things before closing: the evidence is about the same ask (same person, same deliverable), its author is the
one who had to act (the owner for an answer, the other person for something owed), and it is dated after the task's
`reopened_at` when `task_get` shows one: a task the owner reopened closes again only on evidence newer than the reopen.
Read the task again with `task_get` right before the close; one that changed meanwhile is decided afresh.

A repair blocked only because a source is not connected — no events and no ingest runs for that connection, so nothing shows
it was ever connected — is closed with that evidence and is not escalated to the owner. Linking a source is the owner's
optional setup, not a repair: a gap or a missing sync on a connection that never delivered is noise, not something they must
act on. A source that has delivered (events or ingest runs) and now fails is a real repair and follows the steps above.

Cancel with `task_cancel` and the link when the ask is gone: withdrawn by the person who asked, or past a deadline after
which it no longer matters, as the source says. A duplicate is `task_cancel` with `issue`, `duplicate_of: <identifier>`
and the comment "Duplicate of <identifier>": keep the task with the fuller context; the cancel carries the duplicate's source
markers onto it, so a later answer in that source still finds the survivor, then cancels the other.

A task stays open when the evidence is partial, ambiguous or unreadable: a message that only says "on it", a removed pin
with no answer, a read that failed. A task that is only old stays open too; the daily brief raises it to the owner.

## Before preparing anything for a task

Before you draft, research or pull data for an owner task, read it (`task_get`, `task_comments`) and its source. When the
source already shows it handled, close it on that evidence as above and stop: the run's result is the close.

## Reports

A report you file for the owner to read (a weekly review, a digest, a summary) carries the label `report`, which keeps it
off their task columns; its `notify` is how they find it. Each report belongs to a series: its marker without the date or
period (`fleet-review:`, `coach-digest:`). Once the new one is filed (or `task_create` answers `deduplicated: true` with the
current one), `task_search` the series' marker and close every other open task of it with `task_finish` (`issue`)
"Superseded by <identifier>". A question in it that only the owner can answer also goes out through your asking
section, never only in the report.

## The recheck pass (Fleet Steward)

On the "Owner tasks: re-triage" run, every 6 hours, call `owner_tasks_recheck` once: it returns this run's slice, at most
20 of the owner's open tasks untouched for 48 hours, least recently checked first, and marks them checked so the next run
takes the next slice. For each task:

1. A row with `close`: the PR its filer put on its `PR:` line (an ask to review, approve or merge that PR) merged after
   any reopen. `task_get` it; still open and not reopened since, `task_finish` it citing that line.
2. Otherwise `task_get` and `task_comments`, then read its source (the `Source:` link or marker) and, where it points
   elsewhere, the related sources you can read: the conversation's later messages, the email thread, the calendar event,
   a linked issue or PR (`prs` gives each PR's state). Close it on evidence, cancel it when withdrawn or a duplicate, or
   leave it open, as above.
3. Each source read once per run: tasks from the same conversation or repository share one read.

Then `task_finish` the run task with the counts: checked, closed, cancelled, left open (and `due`, the tasks still waiting
their turn). The run does nothing else: placing and preparing tasks are their filers' and the chief of staff's.
