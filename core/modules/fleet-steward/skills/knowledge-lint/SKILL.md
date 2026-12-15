---
name: knowledge-lint
description: "Lints the notes, agents' rules, agents' memory and the owner's corrections, and files rule and profile fixes and one weekly report. Use on the \"Librarian weekly lint\" run (Monday)."
tools: [ core.team, core.fleet_status, core.owner_profile, core.task_search, core.task_create, core.notify, core.task_close ]
---

# Knowledge weekly lint

1. **Notes** (with the meetings tools): merge candidates, stale facts, contradictions, facts missing source and date.
2. **Rules:** `team`, then `fleet_status` with `agent` for each (data). Flag two agents on one job, contradictions, a tool the
   agent isn't granted, a stale description; propose exact replacements, cutting over adding. A flaw in an official module's
   own text is a product bug (`fleet-check`'s reference), never an instance edit.
3. **Memory:** per agent, its memory from the same read. Duplicates, contradictions (keep the newer line its source backs)
   and stale lines go to the chief of staff as "forget: <agent> · <fact>"; each agent forgets them itself.
4. **Corrections and the profile:** the owner's corrections of the week (your reviews and log). A working-style correction
   for all agents is a profile fix: the decision in one line, sent to `chief-of-staff` (`task_create`, marker
   `profile:<slug>`), who records it. Check `owner_profile` first: a line already there is no fix.
5. **Report:** one `task_create` for the owner, passing `report: true`, with marker `librarian-report:<ISO week>`, title
   "Librarian weekly report: <date>" and non-empty sections **Done**, **Needs the owner**, **Proposed rule and profile
   fixes** (their task numbers) and **Needs a tool**. If it is new, one `notify` (`kind: info`): a one-line headline and its
   number.
6. `task_close` with counts.
