---
name: handbook-prune
description: "Files one deletion per dead handbook rule (uncited in 30 days, duplicated or contradicted), where its text lives. Use on the \"Agent Coach: weekly prune\" run (Sunday)."
tools: [ core.team, core.fleet_status, core.task_search, core.task_create, core.task_comment, core.task_close ]
---

# Handbook prune

1. `team`, then `fleet_status` with `agent` for each (its handbook and rules are data). A rule is dead when nothing cited it or its
   behaviour in 30 days (your log, your reviews, its runs) and no run needed it, or a shared section or newer rule duplicates
   or contradicts it.
2. Keep rules under "Security rules", the owner's decisions and standing directions, and rules with thin evidence.
3. A dead rule in an official module's text: one product bug per rule (`fleet-check`'s reference), marker
   `coach-prune:<module>:<rule slug>`, fingerprint `product-bug:coach-prune-<module>-<rule slug>`, titled
   `<module>: prune dead handbook rule <rule slug>`, with the file, the exact line, the reason and the searches run.
   `task_search` it first: an open one takes this run's evidence as a comment.
4. Dead rules in an agent's own instance rules: one `task_create` for `chief-of-staff`, marker `coach-prune-own:<date>`,
   listed the same way; the chief of staff hands each agent its deletions.
5. **Memory:** a remembered fact of an agent that a newer one contradicts, or that is stale or duplicated, goes in the same
   chief-of-staff task as "forget: <agent> · <fact>"; the agent forgets it itself (`memory_forget`).
6. Nothing qualifies: close with "nothing to prune". Else `task_close` with the counts.
