---
name: owner-triage
description: "The owner's tasks, filed and closed on evidence: check for the same ask before filing, then close any owner task once its source shows it answered, delivered or merged, citing the link. Also checking a task before preparing anything for it. Use whenever you file, prepare, update or close a task for the owner."
---

# Owner triage

The owner sees only what still needs them. Whoever files a task checks first that it is a real ask; any agent that sees its source show it handled closes it. The owner can reopen anything; their move always wins.

## Filing: one concrete ask

A task names one concrete ask of the owner (a decision, an answer, a review, a promised deliverable) and who it is for. Its title says what the owner does: "Reply to <person>: <topic>" only when that person asked the owner something; "Read: <topic>" for something the owner pinned or labelled to read. Information that asks nothing of the owner is not a task.

File with `task_create`, `assignee: "owner"`, and `markers` naming the source (`source:<conversation or message>`). Before you create one, `task_search` that marker: an open task already carrying it is the same ask only when its ask matches (same person, same deliverable): add the new detail to it with `task_comment` instead of filing again. A different ask in the same conversation is its own task: file it with the same marker. A task the owner filed is theirs: file nothing beside it. A search that failed or returned an error is not a "no match": file as usual.

## Closing on evidence

Any agent closes any open owner task, whoever filed it, once its source shows the ask finished: `task_close` with `status: "done"` and a `note` that names what happened and cites the link. The close is the record: one call, no separate "answered" comment.

Evidence is the source itself, read now, and it settles this task's own ask:

- the owner's own message that answers the ask, wherever they sent it in that conversation (its permalink);
- the promised thing delivered (the message, file, issue or doc link);
- the PR the task waits on merged (the PR link); a newer task that covers it (its number);
- the owner unpinning or unlabelling after answering, or removing the email label that made the task;
- for a meeting's action, the action itself done; the meeting having taken place finishes only a task whose ask is that the meeting happens.

Check before closing: the evidence is about the same ask (same person, same deliverable), and its author is the one who had to act (the owner for an answer, the other person for something owed). Read the task again with `task_get` and its comments right before the close; one that changed meanwhile is decided afresh. A task the owner reopened (an owner comment after an earlier close, or the task moved back) closes again only on evidence dated after that reopen.

Close with `status: "cancelled"` and the link when the ask is gone: withdrawn by the person who asked, or past a deadline after which it no longer matters. A duplicate is cancelled with the note "Duplicate of #<number>": keep the task with the fuller context.

A task stays open when the evidence is partial, ambiguous or unreadable: a message that only says "on it", a removed pin with no answer, a read that failed. A task that is only old stays open too.

## Before preparing anything for a task

Before you draft, research or pull data for an owner task, read it (`task_get`) and its source. When the source already shows it handled, close it on that evidence as above and stop: the run's result is the close.

## The recheck pass (Fleet Steward)

On the "Owner tasks: re-triage" run, every 6 hours, call `owner_tasks_recheck` once: it returns this run's slice, at most
20 of the owner's open tasks untouched for 48 hours, least recently checked first, and marks them checked so the next run
takes the next slice. For each task:

1. A PR row with `asks: true` (the PR its filer put on its `PR:` line, an ask to review, approve or merge it): read it with
   `pr_state`. It settles the ask when, at or after the task's `asked_at`, it merged, or, by its `finishes`, the owner
   approved it (`approve`) or reviewed it at all (`review`); a merge ask closes only on the merge, and a comment or a request
   for changes is neither. `task_get` it; still open and not reopened since, `task_close` it done citing the PR. That PR
   closed without merging at or after `asked_at`: the ask is gone, `task_close` it cancelled citing it (unless the owner's
   review already settled it).
2. Otherwise `task_get` it, then read its source (the `Source:` link or marker) and, where it points elsewhere, the related
   sources you can read: the conversation's later messages, the email thread, the calendar event, a linked issue or PR
   (`pr_state`). Close it on evidence, cancel it when withdrawn or a duplicate, or leave it open, as above.
3. Each source read once per run: tasks from the same conversation or repository share one read.

Then `task_close` the run task with the counts: checked, closed, cancelled, left open (and `due`, the tasks still waiting
their turn). The run does nothing else: placing and preparing tasks are their filers' and the chief of staff's.
