# A Maintainer's security handoff

A Maintainer triage run that finds a new issue is a security or privacy report puts the report on its own task and waits on
the Steward with `task_wait for: delegator`. Its task stays open on that wait, so nothing here comments on it until the
report is actually with Security Watch (step 5).

1. `task_create` `assignee: security-watch`, label `security`, `deliverable` `report`, no rubric, marker
   `security:handoff:<owner>/<repo>-<number>` (the issue, e.g. `aiden-hq/aidenhq-2377`) and `dedupe_closed: true`, so a
   later sweep that reports the same issue gets the original task back (`deduplicated: true`) instead of filing a second
   handoff. The response names the task's id, title, labels and assignee but **not its status**, so read it with
   `task_get` before deciding anything.
2. Compare the incoming redacted summary with what that task already records, then judge by both its state and its assignee
   (a handoff can be routed on to the Engineer, and reopening it wakes whoever holds it now):
   - **the same report, task `done`:** Security Watch finished with it; change nothing and answer the Maintainer that it
     already has the report on that task.
   - **the same report, task open or `cancelled`:** it did not finish, and a later sweep of the same unchanged issue must
     not reopen it; change nothing on that task. Answer the Maintainer that the report is still with Security Watch on
     that open task, or, for a cancelled one, that the handoff was cancelled and stays cancelled until there is new
     evidence.
   - **new evidence, task open and still assigned to `security-watch`:** add it as a comment there.
   - **new evidence, task `done` and still assigned to `security-watch`:** reopen it with `task_comment` `reopen: true`,
     carrying the new redacted finding.
   - **new evidence, any other closed task, or one that has moved to another agent:** reopening would wake the wrong
     agent and the report is not with Security Watch. File the handoff again as step 1 describes, with a marker that adds
     the finding, `security:handoff:<owner>/<repo>-<number>-<short-slug>`, saying it follows the existing task.
3. The description holds only the redacted summary: what was reported and its impact (a token, key or password and where it
   was found; a privacy or access defect and what it exposes), and the issue as `owner/name#number`. Never the live token,
   key or password, and never private data or a longer excerpt. Security Watch can't read the GitHub issue, so the summary
   must stand alone.
4. Nothing goes on the public issue, and the report is never routed to the owner. For the same reason, the Maintainer
   hears nothing until the report is with Security Watch: a comment on its task answers its wait and wakes it, so it is
   not a progress note.
5. Answer the Maintainer's wait (`task_comment` on the Maintainer's task) once the report is with Security Watch, naming
   the task that carries it: the open task from step 1, its reopened self, or the new handoff. That is the only thing said
   there, and only when it is true.
6. Without the security module `task_create` refuses `security-watch`: say that on this Settle task (not on the
   Maintainer's, whose wait stays unanswered), keep the Settle task open, and arm it with `task_wait` (`until` an hour or
   two ahead) to try again. A repeated ask finds this Settle task open, so it reaches the Steward again; once
   `fleet_catalog` lists `security-watch`, file the handoff (step 1) and answer the Maintainer's wait with its id.
