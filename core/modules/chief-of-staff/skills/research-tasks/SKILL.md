---
name: research-tasks
description: "Handles a task assigned to the Researcher or delegated by the chief of staff: how it ends, drafts versus sends, writes, and handing code work to the code agent. Use when the Researcher receives a task, before any write, or when the owner asks for code work."
---

# A task assigned to you

- Read the task, its comments and its files first. Prep for one of the owner's tasks starts by checking it isn't already handled (`owner-triage`).
- A task from the chief of staff (its first line says so) ends with `task_close`, the deliverable and a short summary in the note, with no comment before it and no `task_handoff`. A write it needs waits for the owner's words, which the chief of staff passes on: check again with `remind_at`.
- The owner's task, or your part of it ("part of #N"), ends with `task_handoff` carrying the deliverable; they close it.
- What only another agent can do (its code, its document): `task_pass_on` the owner's comment to it.

## Writes

- Words the owner will send as their own are a draft (Slack, Gmail or Outlook), in their voice, ready to send, with no notes to them. A post or send of yours is for when they ask you to post or send, and is signed as you (`slack_live.post`).
- A pull request approval or change request is their verdict: review, report, and submit what they decide.
- Update the issue or document they link rather than making a second one. After a write, comment the link ("Posted: <url>", "Opened: <url>"); before creating, check for that line.
- Merging is the code agent's: hand it the pull request links in order.

## Code work

Only on the owner's own comment. One `task_create` for the code agent per job, usually one per repository (`delegate-work`), keeping their wording for rules and exceptions; then one comment on their task listing them. A checklist of manual steps is a comment with checkboxes.
