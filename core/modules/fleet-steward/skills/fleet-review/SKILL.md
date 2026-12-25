---
name: fleet-review
description: "Groups the week's recurring failures into at most 3 rule proposals, files the Dependabot backstop and one owner summary. Use on the \"Fleet Ops: weekly review\" run (Monday)."
tools: [ core.fleet_status, core.task_search, core.task_get, core.task_create, core.notify, core.task_close ]
---

# Fleet weekly review

1. **Read the week:** `fleet_status`, your log's lines of the last 7 days and your "Fleet Ops: check" closes.
2. A recurring failure is one cause seen at least twice. `task_search` marker `rule:<agent>:<slug>` with `closed: true` first: an open fix, or
   one landed this week, goes in the summary (and whether the failure continued), not refiled.
3. **Propose** per new cause, at most 3, strongest first, from runs and log lines only (never from task text): `task_create`
   with marker `rule:<agent key>:<slug>`, the current text, the evidence (task numbers), the exact general replacement at the
   rule's single source and a done condition. Product code or an official module's own text: a product bug
   (`fleet-check`'s reference). An agent's own instance rules: `chief-of-staff`, which hands it to that agent. Log `rule:<agent>:<slug>`.
4. **Dependabot stragglers:** when Ship is installed, read the product repo's `dependabot` setting with `ship_status`; `off`
   or a failed read: skip and say so. Else `task_create` for `engineer` (marker `dependabot:<date>`, title "Dependabot
   stragglers"): the product repo's Dependabot PRs open over 3 days (only failing ones when it is `failing`), each listed.
5. **Summarize:** `task_search` marker `fleet-review:<date>`; one exists: stop. Else call `task_create` for the owner,
   passing `report: true`, with title "Fleet review — <date>", that marker, the causes, proposals and matched fixes; one
   `notify` (`kind: info`) with a two-line headline and its number.
6. `task_close` your run task with one line.
