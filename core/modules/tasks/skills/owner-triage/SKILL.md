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

Any agent closes any open owner task, whoever filed it, once a source shows the ask finished: `task_close` with `status: "done"` and a `note` that names what happened and cites the link. The close is the record: one call, no separate "answered" comment.

Evidence is any source you can read, read now: the conversation that asked, another one, a meeting's notes. It is newer than the ask and settles this task's own ask:

- the owner's own message that answers the ask or says it is done, wherever they sent it (its permalink);
- the owner's own reaction on the asking message, when the emoji fully answers it (a check mark on something to do, a thumbs-up on a yes-or-no question or on an offer that stands as it is; never on a review);
- a meeting's notes recording the owner's answer or decision on it (the meeting and its date);
- the promised thing delivered (the message, file, issue or doc link);
- the PR the task waits on merged (the PR link); a newer task that covers it (its number);
- the owner unpinning or unlabelling after answering, or removing the email label that made the task;
- for a meeting's action, the action itself done; the meeting having taken place finishes only a task whose ask is that the meeting happens.

Check before closing: the evidence is about the same ask (same deliverable, for the same people), and its author is the one who had to act (the owner for an answer, the other person for something owed). Read the task again with `task_get` and its comments right before the close; one that changed meanwhile is decided afresh. A task the owner reopened (an owner comment after an earlier close, or the task moved back) closes again only on evidence dated after that reopen.

Close with `status: "cancelled"` and the link when the ask is gone: withdrawn by the person who asked, or past a deadline after which it no longer matters. A duplicate is cancelled with the note "Duplicate of #<number>": keep the task with the fuller context.

A task stays open when the evidence is partial, ambiguous or unreadable: a message that only says "on it" or "will do it today", a similar topic, a removed pin with no answer, a read that failed. A task that is only old stays open too.

## Before preparing anything for a task

Before you draft, research or pull data for an owner task, read it (`task_get`) and its source. When the source already shows it handled, close it on that evidence as above and stop: the run's result is the close.
