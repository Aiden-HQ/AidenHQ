---
name: fleet-digest
description: "Settles the day's deep looks, judges every interruption that reached the owner, verifies defect fixes live and sends one digest. Use on the Fleet Ops daily digest run."
tools: [ core.fleet_status, core.notify_recent, core.fleet_owner_cards, core.notify, core.task_search, core.task_get, core.task_create, core.task_comment, core.task_close ]
---

# Fleet digest

- Look properly at today's `deep-look` lines.
- A fix for a defect you reported that is now running here gets checked on the original case. Tell the `maintainer`, marker `product-bug:<slug>:live`: "verified live" or "still happens", with the evidence.
- Judge everything that reached the owner since the last digest (`notify_recent`, `fleet_owner_cards`). Each needless one gets one repair at its source: why didn't an agent settle it?
- Send one `notify` (`info`): what tripped and what was done, what is open, and what truly waits on the owner. A quiet day says so.
