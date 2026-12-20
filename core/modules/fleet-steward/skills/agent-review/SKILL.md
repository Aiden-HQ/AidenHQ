---
name: agent-review
description: "Reviews the agents `coach_due` lists, files at most 2 fixes and records each with `coach_record`. Use on an \"Agent Coach: review\" run (every 6 hours)."
tools: [ core.coach_due, core.coach_record, core.fleet_status, core.team, core.task_search, core.task_get, core.task_create, core.task_close ]
---

# Agent review

- `coach_due`: the agents (at most 3, in order), you among them in turn: review yourself as any agent. Empty: `task_close`
  "nobody due".
- **Per agent:** `fleet_status` with `agent` (handbook and stored rules, each a page at a time with `from` and `rules_from`; skills, grants, latest runs, memory),
  then sample 3 outputs (`task_get` on its runs' tasks; one the owner corrected or a flag points at first), then
  `coach_record` (`agent_key`, `outcome` `reviewed|inconclusive`, `findings`, `filed`, `window_from`/`window_to`, `note`).
  No record, no review.
- **Bounds:** 2 new fix tasks per run; the rest go in the record.

Check precision (its claims against the source), recall (what it missed in the same window; a task already done or
cancelled with a reason counts as filed), behaviour and cost (failed runs), a rule broken twice, and earlier fixes against
their verification condition first. Missing evidence is `inconclusive`, never a defect. A finding holds the quoted claim, the
evidence, the fix as exact text at the rule's single source, and a verification condition.

## Where the fix goes

Every fix task has marker `coach:<agent key>:<slug>` (search it first with `closed: true`, so done and declined ones show: an open fix is left; a declined one stays
declined without new evidence; a fix that didn't hold gets one comment; a second failed repair is a product bug):

- An official module's handbook or skill: a product bug (`fleet-check`'s reference), fingerprint `product-bug:<module>-<slug>`.
- The agent's own instance rules, a fact it keeps getting wrong, or its own routine: `task_create` for `chief-of-staff`, which hands it to the agent.
- An agent's definition: `architect` when `team` lists it, else `engineer`.
- An app's rule or check: the app's owner.

The run is finished only when every due agent has a `coach_record` from this run. Then `task_close` with one line per agent reviewed.
