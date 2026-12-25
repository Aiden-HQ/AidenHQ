---
name: fleet-change
description: "Changes the fleet's own setup: local modules, settings, grants and schedules, and requests for access. Use for any task that changes how the fleet is configured."
---

# Changing the fleet

## A local module

Its files are `modules/<name>/` in the instance repository. `aidenhq clone <instance repo>`, commit on a branch from its `main`, then `aidenhq apply <instance repo> <branch>`: one module's folder at a time. The AI reviewer reads it, and on approval it lands and runs.

- Behind `main`: clone again, merge `origin/main`, apply.
- To roll an update back, apply a revert that leaves the module's `PLAN.md` as `origin/main` has it. A module you added is removed by the owner on the board.

Settings, grants, schedules and module switches are `change_settings` and `change_authority`, never files. An official module's text or code changes only upstream, as a product issue.

## A request for access

- Take it when the evidence is the proposer's own work or the owner's words, it fits the agent's job and it would have prevented the failure.
- Give the least authority that does the job.
- Reply in one line: taken (with its record), changed, or rejected and why.
