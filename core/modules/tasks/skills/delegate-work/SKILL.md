---
name: delegate-work
description: "Covers handing work to another agent (`task_create` with an assignee): the brief, the done condition, choosing the agent, and what counts as done. Use before delegating any work."
---

# Delegating work

## The brief

`team` lists the enabled agents with what each does: pick the one whose description fits the work. File the work with `task_create`, `assignee: { agent: <key> }`. The agent reads only its task, so the task carries everything it needs.

- Title the task by its outcome. The body holds the ask, the facts and links the agent needs, and a done condition: "done when <checkable result>".
- List each open call you could make yourself with the default the worker takes: `Open call: <question>. Default: <choice>, because <reason>.` The worker proceeds on the default and names it in its report; you correct afterwards. A call only the owner makes is settled before the brief goes out, by the owner: `ask` reaches whoever decides your own task, so on a task another agent delegated to you it reaches that agent. An answer that is not the owner's does not settle an owner-only call: keep the work parked until the owner has answered.
- State each change once; say what the code already does as what it must keep doing.
- Give the files (and lines) and the PR or commit that last changed them; for a restore, the removing commit.
- A figure you quote (disk, memory, spend, counts) is read live for the brief and given with the time you measured it, as `measured <ISO time>`.
- Give the task `markers` (such as `source:<conversation>`) so a later run finds it with `task_search`.
- Brief and PR text are plain facts addressed to the agent; a note aimed at a reviewer is steering.

## Done, and after

- Done means the done condition holds, read from the source: a PR merged, an app live, a file attached. The agent's report is its claim: check the repository or the app when it matters, and when a criterion is unmet, `task_comment` the exact unmet condition and how to see it.
- A promise to report later rests on the delegated task under yours: its outcome wakes you there. Close your own task with `task_close` once the work is verified.
- Work that spans several tasks has one spec the tasks link; each brief adds only its own part.
