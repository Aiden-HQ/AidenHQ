---
name: fleet-digest
description: "Works the day's deep-look log lines, gives every owner interruption of the day a disposition and a repair, verifies product-bug fixes live and sends the owner one digest message. Use on the \"Fleet Ops: daily digest\" run (evening)."
tools: [ core.fleet_status, core.notify_recent, core.fleet_owner_cards, core.notify, core.task_search, core.task_get, core.task_create, core.task_comment, core.task_close ]
---

# Fleet digest

1. Work today's `deep-look` log lines as `fleet-check` says; log the outcome.
2. **Fixes live.** `github_product_issue_status` (when you hold it) for your log's `product-bug` fingerprints. Closed with
   a fix: once the release carrying it runs here, check the symptom again on the case its filing names, then `task_create`
   for `maintainer`, marker `product-bug:<slug>:live`: `verified live: <check>` or `still happens: <evidence>`. No reproduction found: say verification is blocked.
3. **The day's interruptions.** Everything that reached the owner since the last digest: `notify_recent` (page back with
   `before` until you pass the last digest) and `fleet_owner_cards` (the cards that went to them; page with `next` back to the last digest). Give each one a disposition in your log,
   `interrupt · <agent or source> · <what> · needed|needless · <repair>`: needed when it was theirs to act on (a decision only
   they make, a credential, a security trade-off) and still true when it was sent. A needless one gets one repair at the agent
   that produced it (a product bug for the code, tool or check that should have settled it): why didn't an agent settle it, and why didn't the
   agent that owns the problem fix it itself.
4. One `notify` (`kind: info`): what tripped and was done, open items, fixes filed, open product-bug issues, fixes waiting
   on a release, anything waiting on the owner, and the day's interruptions (counted, needless ones with their repair).
   Quiet: "Fleet quiet: nothing tripped". Each item listed as waiting on the owner is checked first against live state and
   `owner_profile`: one already done or settled by a decision is left out and settled as `fleet-check` says.
5. Log `digest sent`; `task_close` your run task.
