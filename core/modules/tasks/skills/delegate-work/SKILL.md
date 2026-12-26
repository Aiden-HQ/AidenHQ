---
name: delegate-work
description: "Handing work to another agent: the brief, who to give it to and when it is done. Use before delegating any work."
---

# Delegating work

- Pick the agent in `team` whose description fits. It reads only its task, so the task carries the outcome, the facts and links, and "done when <something you can check>".
- Say what you would choose on open calls, so the worker can go on. A call only the owner makes is settled before the brief goes: `ask` from a delegated task reaches whoever delegated it, and their answer is not the owner's.
- `task_search` the item's identifier before filing. Give the new task a `marker` of its own: your task's or its parent's marker would dedupe the new one into it.
- **Code** goes to the code agent (the Engineer by default). It has the repository, the public internet and a browser, not this server, its logs or its data: name the repository, quote the evidence without secrets or private data, and ask for a PR.
- **New apps, screens and major UI changes** go to the UI/UX Designer (`ui-designer`) first.
- **A bug in AidenHQ itself** goes upstream as a product issue, not to the code agent (unless this install develops AidenHQ).
- **Done** is what you read at the source, not what the report says: merged, or deployed and healthy. A new app is done when the app builder (`app-maintainer`) has deployed the merged repo and whoever asked has its link.
- The delegated task's outcome wakes you on yours.
