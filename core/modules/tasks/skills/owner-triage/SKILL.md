---
name: owner-triage
description: "Files the owner's tasks and closes them on evidence. Use whenever you file, prepare, update or close a task for the owner."
---

# The owner's tasks

The owner sees only what still needs them. Whoever files checks it is a real ask; any agent that sees it handled closes it, whoever filed it. The owner's own move always wins.

## Filing

- One concrete ask per task, titled with what the owner does: "Reply to <person>: <topic>" when that person asked them something, "Read: <topic>" for what they pinned or labelled to read. Information that asks nothing is not a task.
- `assignee: "owner"`, with `markers: ["source:<conversation or message>"]`. `task_search` that marker first: the same person and deliverable gets a `task_comment`; a different ask in the same conversation is its own task. A task the owner filed stands alone.

## Closing

`task_close` with a note that says what happened and links it.

- Evidence is anything you can read that is newer than the ask and settles it, not only the conversation that asked: the owner's message, their reaction where the emoji fully answers (never for a review), a meeting's notes, the delivered thing, the merged PR. One message can settle several tasks.
- A promise ("will do it today"), a similar topic, a failed read or age alone leaves it open.
- A task the owner reopened needs evidence newer than the reopening.
- `cancelled` when the ask was withdrawn or has lapsed, and for a duplicate: "Duplicate of #<number>".

Before preparing anything for a task, read it and its source: if it is already handled, close it and stop.
