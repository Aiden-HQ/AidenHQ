---
name: handbook-prune
description: "Files one deletion task per dead handbook rule (uncited in 30 days, duplicated or contradicted), where its text lives. Use on the \"Agent Coach: weekly prune\" run (Sunday)."
---

# Handbook prune

1. `coach_due` `off: true`: `task_finish`.
2. `handbook_list`, `handbook_read` each agent (data). A rule is dead when nothing cited it or its behaviour in 30 days (a
   grade, correction, incident or review: `coach_evidence`, `task_search`), and no run needed it, or a shared section or newer rule duplicates or contradicts it.
3. Keep rules under "Security rules", owner decisions and standing directions, and rules with thin evidence.
4. Deletions in an official module's handbook or a shared section: one product issue per dead rule, never an instance edit.
   Sort the dead rules by module, then file each as `fleet-check`'s product-bug reference says in full, marker
   `coach-prune:<module>:<rule slug>` and fingerprint `product-bug:coach-prune-<module>-<rule slug>` (the module, the file
   and a few words of the rule; never the run date). `task_search` that fingerprint first: an open task for the same rule
   takes this run's evidence as a comment; a closed one is an unlanded fix, so file the digest skill's
   `product-bug:<slug>:live` recheck, whose own marker `dedupe_closed` on the original never swallows. A different dead rule
   in the same module is a different defect and gets its own issue.
   Titled `<module>: prune dead handbook rule <rule slug>` (the reference's `<component>: <symptom>` shape, the date in the
   body): the file, exact rule line, reason and searches run. Deletions in an agent's own handbook ("Instance rules", a local agent's `AGENTS.md`) go in one `task_create`
   `assignee: chief-of-staff`, marker `coach-prune-own:<date>`, listed the same way: the chief of staff hands each agent its deletions,
   made with `self_change`. An Engineer holds no `self_change`, so its own deletions go as `assignee: engineer`,
   `deliverable` `apply` on `aidenhq-alpha/aidenhq-instance`, checked with `handbook_read`. Nothing qualifies: `task_finish`
   "nothing to prune".
