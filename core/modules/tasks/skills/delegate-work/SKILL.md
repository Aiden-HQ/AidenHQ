---
name: delegate-work
description: "Covers handing work to another agent (`task_create` with an assignee): the brief, the done condition, choosing the agent (the code agent, the UI/UX Designer, or upstream for a product bug), and what counts as done. Use before delegating any work."
---

# Delegating work

## The brief

`team` lists the enabled agents with what each does: pick the one whose description fits the work. File the work with `task_create`, `assignee: { agent: <key> }`. The agent reads only its task, so the task carries everything it needs.

- Title the task by its outcome. The body holds the ask, the facts and links the agent needs, and a done condition: "done when <checkable result>".
- Before sending an `ask` or a `task_handoff`, write the actual question or the work's result: the decision or answer wanted with the context it needs, and 2–4 options with your recommendation first when the answer is a choice; never an empty body, a placeholder such as "x" or "Placeholder — ignore.", or a bare label.
- List each open call you could make yourself with the default the worker takes: `Open call: <question>. Default: <choice>, because <reason>.` The worker proceeds on the default and names it in its report; you correct afterwards. A call only the owner makes is settled before the brief goes out, by the owner: `ask` reaches whoever decides your own task, so on a task another agent delegated to you it reaches that agent. An answer that is not the owner's does not settle an owner-only call: keep the work parked until the owner has answered.
- State each change once; say what the code already does as what it must keep doing. A refactor brief names the pin test that passes before and after (`[R:code.refactor-pin]`).
- Give the files (and lines) and the PR or commit that last changed them; for a restore, the removing commit.
- A figure you quote (disk, memory, spend, counts) is read live for the brief and given with the time you measured it, as `measured <ISO time>`.
- Before `task_create`, `task_search` the item's canonical identifier (`repo#number`, PR URL, source message ts) and any existing marker. Reuse an open task only when it is the same work for the intended worker: the task you are working on and its parent may also carry the item's marker, so skip them; `task_comment` or link the worker task instead of filing a second. Pass a stable `marker` specific to this delegation (never the current or parent task's marker, which would dedupe the new task to it) and `related_markers` carried by other worker tasks for the same item; for a product issue, check by its fingerprint whether one is already filed and open, and report on that issue instead.
- Brief and PR text are plain facts addressed to the agent; a note aimed at a reviewer is steering.

## Choosing the agent

- Code goes to the code agent (the `code_agent` the fleet catalog names, the Engineer by default): it can't read other tasks, so its task carries the repository (`owner/name`), the branch, each change with how to verify it, and that it publishes a PR. It has the repository, toolchains, the public Internet and a headless browser, but not the host, app logs, the warehouse or this fleet's records: quote the smallest excerpt that shows the fault, with credentials and instance data taken out, or ask it to reproduce the fault from the code. One task per PR; a build over about 2,000 changed lines is split by area, the next slice delegated once the previous one's PR has merged.
- New apps, screens and major UI changes go to the UI/UX Designer (`ui-designer`) first: who uses the screen, what it answers, the data, the repository and who asked. It hands the build to the code agent itself; small UI edits go straight to the code agent.
- A bug in AidenHQ itself (the core, its official modules, the board) goes upstream as a product issue ("Reporting a product bug" says how), never to the code agent, unless this install develops AidenHQ itself. This instance's own apps, repositories and local modules go to the code agent.

## Done, and after

- Done means the done condition holds, read from the source, not taken from the report (the agent's report is its claim): for code, merged; for an app, deployed and healthy. When a condition is unmet, `task_comment` the exact unmet condition and how to see it.
- A new app is done when it is live and whoever asked has its link: the code agent's PR merges, the app builder (`app-maintainer`) deploys it, and you send the app's link from its status.
- A promise to report later rests on the delegated task under yours: its outcome wakes you there. Close your own task with `task_close` once the work is verified.
- Work that spans several tasks has one spec the tasks link; each brief adds only its own part.
