# A Maintainer's security handoff

A Maintainer triage run that finds a new issue is a security or privacy report puts the report on its own task and waits on
the Steward with `task_wait for: delegator`.

1. `task_create` `assignee: security-watch`, label `security`, `deliverable` `report`, no rubric.
2. The description holds only the redacted summary: what was reported and its impact (a token, key or password and where it
   was found; a privacy or access defect and what it exposes), and the issue as `owner/name#number`. Never the live token,
   key or password, and never private data or a longer excerpt. Security Watch can't read the GitHub issue, so the summary
   must stand alone.
3. Answer the Maintainer's wait with that task's identifier (`task_comment` on the Maintainer's task).
4. Nothing goes on the public issue, and the report is never routed to the owner.
5. Without the security module `task_create` refuses `security-watch`: say that on the Maintainer's task and leave it to the
   Maintainer, which keeps the report on its own task. The `security-watch?` entry exists so such an instance still compiles.
