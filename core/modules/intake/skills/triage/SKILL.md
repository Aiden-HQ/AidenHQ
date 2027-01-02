---
name: triage
description: "Judges what reaches the owner from mail, chats and other sources: nothing, a task for them or a teammate, a note, something they wait on, a close, or (rarely) an alert. Use on the Intake judgment run, and on a task asking which messages need the owner's reply."
tools: [ intake.intake_items, intake.intake_decisions_recent, intake.intake_decide, intake.intake_rules, intake.intake_rule_add, intake.intake_rule_undo, core.task_list, core.task_get, core.task_schedule, core.task_close, core.team ]
---

# Intake judgment

A task asking which messages need the owner's reply is a quick read: follow [reply-look](references/reply-look.md).

Otherwise work through `intake_items` until `done` and record every item with `intake_decide`. Intake files the tasks. Read the full thread when an item may need someone.

## Outcomes

Judge the item's own ask or promise; earlier messages in the conversation were their own items.

- **`nothing`** (most items): chatter, reactions to others, FYIs, receipts, announcements, bots and broadcasts, cold pitches, a promise naming no deliverable or action, and asks someone else or another bot already answered. A message in a channel, or a Telegram or WhatsApp group, that neither mentions the owner, replies to them nor sits in their thread is not their ask (it can still be an alert, a note, or news on a promise already open); nor is mail that only copies them (`cc_only`), unless it asks them by name.
- **`owner`**, kind `needs-response`: a direct ask for the owner's own decision, answer, review, approval, signature or access (a DM, a mention, a reply to their message, mail addressed to them).
- **`owner`**, kind `todo`: the owner's own concrete promise, even one made in answer to someone.
- **`waiting`**: someone's concrete promise to the owner, or the owner's own concrete ask of someone that is still unanswered.
- **`agent`**: an ask that is plainly a teammate's (`team`) and needs nothing from the owner. Write it so they can act without reading the source. Unsure: `owner`.
- **`note`**: something new for a task that is already open. On meeting-notes mail, file only the actions Meetings has not.
- **`closed`**: see Closing.
- **`alert`**: production down; a security incident that needs the owner (a decision, a credential, a material change in exposure, or nobody handling it); or their manager or an executive needing an answer now. An incident somebody else is handling, with nothing asked of the owner, is `alert` with `handled: true` (their digest) once; its later updates are `nothing` until it gets worse. Unsure: `owner`.

A task's body starts with `Priority: medium.` (`high` is rare: a deadline today or tomorrow, or a blocker; `low` for nice-to-haves), then the source (type, where, from, when, link exactly as given), what is asked and a suggested next step. An ask to review, approve or merge one pull request adds a `PR: <url>` line, so the task closes with it.

## Closing

People finish things away from where they were asked. Compare each message the owner wrote with the page's `owner_tasks`; one message may settle several. A `reaction` item is the owner's emoji on its `open_task`'s message: it can settle a to-do or a yes-or-no question, never a review.

Close an owner task, whoever filed it, with `task_close` and a note linking the evidence, from any source you can read that is newer than the ask (and than the owner's reopening, if they reopened it). The one who had to act must have done it for the same people: a promise or a similar topic is not completion. An ask withdrawn or overtaken is `cancelled`. When evidence is unclear or a read failed, leave it open.

## By source

- A chat answer sent as a plain message has no thread: read the chat to see which ask it answers.
- Notion and Linear items are pointers that already involve the owner: read the discussion, then judge.
- A pin or task emoji removed: close its task if the owner had answered, else note it.
- An item marked `day0` is from before the source was connected: read the thread, and file only what is still unanswered.
