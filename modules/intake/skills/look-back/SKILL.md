---
name: look-back
description: "A one-time look back over the owner's last 7 days from every source Intake reads, replayed through Intake's rules and judged like new items, so a new teammate starts with real work. Use on the inbox look-back run (Intake)."
tools: [ intake.intake_lookback, intake.intake_items, intake.intake_decide ]
---

# Inbox look-back

The owner just set up a teammate that works from your tasks. Give it a first result: what the last 7 days hold for the owner, settled exactly as new items are, so they later deduplicate against it. Nothing older than 7 days becomes a task.

1. `intake_lookback` with `days: 7`. Every source Intake reads replays its last 7 days into Intake (in the background; a source that can't replay says so). The replayed items go through Intake's rules, and an item settled before is never settled twice.
2. Call `intake_lookback` with no `days` every few minutes until no run says `running` (at most 30 minutes; say which ones were still running in your finish line). A run that is not `complete` stopped at its source's limit: say so.
3. Then work the queue like a judgment run (skill `triage`): `intake_items` with no `batch` gives the oldest waiting batch; decide every item, `intake_decide`, and repeat until `intake_items` has no batch and `intake_lookback`'s status shows nothing `pending`. A source's run says done once it has handed its items to the log, and they reach Intake within a minute: after the last run is done, wait a minute and look again before you conclude the queue is empty. The live judgment routine may take some of these batches meanwhile: an item it already decided is reported as `already` and needs nothing more.
4. Finish the run with a count line, e.g. "Looked back 7 days (email complete, Slack complete): 4 waiting-on, 2 needs-response, 1 todo": `task_finish` on your run task, or, when the run is woken on a task you filed for the owner (this run's own task), that count line as the `task_comment` (plus, when the task is assigned to you, `task_wait` `for: "owner"` with `question: "Nothing left on this task; please close it."`), and never `task_finish` there.
