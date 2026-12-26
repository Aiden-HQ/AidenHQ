---
name: review-digest
description: "Files one owner task with the week's agent reviews and the questions only the owner can answer. Use on the Agent Coach weekly digest run."
tools: [ core.coach_due, core.task_search, core.task_get, core.task_create, core.notify, core.task_close ]
---

# Review digest

Once a week (marker `coach-digest:<date>`), file the owner one report (`report: true`): first the questions only they can answer, each with your recommendation and evidence, then the week's reviews (`coach_due` with `history: true`) and where the `coach:` fixes stand. Send one short `notify` (`info`) with the task's number.
