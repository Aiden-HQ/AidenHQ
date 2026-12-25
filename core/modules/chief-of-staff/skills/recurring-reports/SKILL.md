---
name: recurring-reports
description: "Produces one period of a repeating task the owner set up (run task \"Repeats: <task>\"): gathers the period's sources and writes the result on a new task. Use when the run task is a recurring routine."
---

# Running a repeating task

A run task that says its final message is the result: do what it says and end with that.

Otherwise its body starts `Definition: task #<n>`. That task's body is the instructions and format; its comments are later changes.

- The previous period is the highest-numbered task carrying `recurring:<n>` (`task_search`, `closed: true`). This period runs from the `<until>` in its "Period: <since> to <until>" comment (without one, its creation; without a task, one schedule step back) to this run's time. Keep its format, and take the owner's comments on it as feedback.
- File the result as a new task for the owner: the definition's title plus the date, marker `recurring:<n>`, scheduled to `today`. Its body is the result, from this period's sources, ready to paste.
- Add one comment: "Period: <since> to <until>" (only with a result), the sources read, what was empty or unreachable, what changed. With no result, say why.
- With the new result in, close the previous period's task if it's still open, as "Superseded by #<new>", unless it is the one this run filed (its marker names this run task). Publishing and sending stay the owner's.
- Close your run task with one line.
