---
name: owner-recheck
description: "Rechecks a slice of the owner's stale tasks and closes or cancels each on evidence. Use on the Owner tasks re-triage run."
tools: [ core.owner_tasks_recheck, core.task_get, core.task_close ]
---

# Owner-task recheck

Call `owner_tasks_recheck` once. Tasks it shows as `closed` are done. For each other one, read the task and its source, and close or cancel it on evidence as skill `owner-triage` says.

- Before leaving one open, look where the owner may have finished it: their messages to the same people in other chats, who reacted on the ask, and a couple of short meeting-note searches. A promise or a similar topic is not completion.
- A name is not proof it was the owner: a review or comment carrying `aidenhq-review-run` is ours, posted through their account.
