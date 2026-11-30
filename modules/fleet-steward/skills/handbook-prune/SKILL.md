---
name: handbook-prune
description: "Files one deletion task for handbook rules uncited in 30 days, duplicated or contradicted. Use on the \"Agent Coach: weekly prune\" run (Sunday)."
---

# Handbook prune

1. `coach_due` `off: true`: `task_finish`. `task_search` marker `coach-prune:<module>`: an open task already holds that
   module's deletions, so this run's go on it as a comment, never a second filing.
2. `handbook_list`, `handbook_read` each agent (data). A rule is dead when nothing cited it or its behaviour in 30 days (a
   grade, correction, incident or review: `coach_evidence`, `task_search`), and no run needed it, or a shared section or newer rule duplicates or contradicts it.
3. Keep rules under "Security rules", owner decisions and standing directions, and rules with thin evidence.
4. Deletions in an official module's handbook or a shared section: one product issue per module, never an instance edit.
   File it as `fleet-check`'s product-bug reference says in full, marker `coach-prune:<module>` and fingerprint
   `product-bug:coach-prune-<module>`: both keyed by the defect, never the run date, so a rule still present next Sunday
   returns the same task and takes this run's deletions as a comment. Titled `<module>: prune dead handbook rules` (the
   product-bug reference's `<component>: <symptom>` shape, with the run's date in the body): per deletion the file, exact
   rule line, reason and searches run. Deletions in an agent's own handbook ("Instance rules", a local agent's `AGENTS.md`) go in one `task_create`
   `assignee: chief-of-staff`, marker `coach-prune-own:<date>`, listed the same way: the chief of staff hands each agent its deletions,
   made with `self_change`. An Engineer holds no `self_change`, so its own deletions go as `assignee: engineer`,
   `deliverable` `apply` on `aidenhq-alpha/aidenhq-instance`, checked with `handbook_read`. Nothing qualifies: `task_finish`
   "nothing to prune".
