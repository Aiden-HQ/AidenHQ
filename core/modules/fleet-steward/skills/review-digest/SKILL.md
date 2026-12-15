---
name: review-digest
description: "Files one owner task with the questions only the owner can answer and the week's agent reviews. Use on the \"Agent Coach: weekly digest\" run (Monday)."
tools: [ core.coach_due, core.task_search, core.task_get, core.task_create, core.notify, core.task_close ]
---

# Review digest

1. `task_search` marker `coach-digest:<date>`: one exists, close your run task.
2. Read the week's reviews (`coach_due` with `history: true`, paging with `before`) and the `coach:` fixes you filed
   (`task_search` `coach:` with `closed: true`).
3. Call `task_create` for the owner, passing `report: true`, with title "Agent Coach — <date>" and marker `coach-digest:<date>`:
   each owner-only question, recommendation first with the reason and evidence, then the reviews, the fixes filed and
   landed, and what stays open.
4. One `notify` (`kind: info`): a two-line headline and the task's number. `task_close` your run task.
