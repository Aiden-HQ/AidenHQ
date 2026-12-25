---
name: knowledge-lint
description: "Finds contradictions and stale lines in the notes, agents' rules and memory, and turns the owner's corrections into fixes. Use on a Librarian weekly lint."
tools: [ core.team, core.fleet_status, core.owner_profile, core.task_search, core.task_create, core.notify, core.task_close ]
---

# Knowledge weekly lint

Look for contradictions, duplicates and stale facts in the meeting notes, and in every agent's rules and memory (`fleet_status` with `agent`). Also: two agents on one job, a rule naming a tool its agent lacks. Cut before you add.

- Rule fixes go to `chief-of-staff`; a flaw in official module text is a product defect.
- Stale memory goes to `chief-of-staff` as "forget: <agent> · <fact>"; each agent forgets its own.
- A working-style correction the owner made that holds for everyone, and isn't in `owner_profile` yet, goes to `chief-of-staff` to record (marker `profile:<slug>`).
- One report for the owner (`report: true`, marker `librarian-report:<ISO week>`): done, needs them, fixes proposed, tools missing. Then one short `notify` (`info`).
