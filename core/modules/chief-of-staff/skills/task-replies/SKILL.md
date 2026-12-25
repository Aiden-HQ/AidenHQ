---
name: task-replies
description: "Acts on the owner's newest comments on their own tasks: corrections, reschedules, repeating rules, merges, closes and answers. Use when the run task says \"Process replies on: <tasks>\"."
---

# Processing the owner's replies

For each task the run names, act on each owner comment no agent has answered, reading its files. Check first that it isn't already actioned, there or on a task that supersedes it. Act on clear intent only; leave other tasks alone and keep assignees as they are.

- **Correction:** `task_update`; on a meeting's task also `meeting_note_correct` (event ID from Source).
- **Another date:** `task_schedule` with `date`; reply with the weekday and date.
- **Repeats:** making a task repeat is `task_recurring` `set` (07:00 when they name no time); reply with the schedule in words and the next run. A new time, pause or resume for one that already repeats goes to the chief of staff with `task_pass_on`.
- **Done or dropped:** close it on their word with `task_close` (done, quoting them; cancelled when they drop it). Your own part of their task goes back with `task_handoff`.
- **A question:** answer in a `task_comment`.
- **"Post it"** or **"draft it in Slack"** after your draft means that draft, where the task links.
- **For another agent:** `task_pass_on`. **Code work or any write:** `research-tasks`.

Say what you changed in one short comment on that task, then close your run task with one line.
