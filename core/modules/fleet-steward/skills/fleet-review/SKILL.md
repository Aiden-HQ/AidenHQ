---
name: fleet-review
description: "Turns the week's recurring failures into at most 3 fixes and one owner report. Use on the Fleet Ops weekly review run."
tools: [ core.fleet_status, core.task_search, core.task_get, core.task_create, core.notify, core.task_close ]
---

# Fleet weekly review

- A cause seen twice in the week is recurring. File at most 3 fixes, strongest first, each marked `rule:<agent key>:<slug>` (search closed ones too): a defect for product or official module text, `chief-of-staff` for an agent's own rules.
- With Ship's `dependabot` on, Dependabot PRs on the product repo open over 3 days (only failing ones when it says `failing`) go to `engineer`, marker `dependabot:<date>`.
- One report for the owner (`report: true`, marker `fleet-review:<date>`) and one short `notify` (`info`).
