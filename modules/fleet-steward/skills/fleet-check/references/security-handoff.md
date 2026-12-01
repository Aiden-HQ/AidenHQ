# A Maintainer's security handoff

A Maintainer triage run that finds a new issue is a security or privacy report puts the report on its own task and waits on
the Steward with `task_wait for: delegator`.

1. `task_create` `assignee: security-watch`, label `security`, `deliverable` `report`, no rubric, marker
   `security:handoff:<owner>/<repo>-<number>` (the issue, e.g. `aiden-hq/aidenhq-2377`) and `dedupe_closed: true`, so a
   later sweep that reports the same issue gets the original task back (`deduplicated: true`, open or closed) instead of
   filing a second handoff. One handoff per issue: a further finding for it is a comment on that task.
2. The description holds only the redacted summary: what was reported and its impact (a token, key or password and where it
   was found; a privacy or access defect and what it exposes), and the issue as `owner/name#number`. Never the live token,
   key or password, and never private data or a longer excerpt. Security Watch can't read the GitHub issue, so the summary
   must stand alone.
3. Answer the Maintainer's wait with that task's identifier (`task_comment` on the Maintainer's task). When `task_create`
   returned `deduplicated: true` for a task that is already closed, say that instead: the issue's report is already with
   Security Watch on that task.
4. Nothing goes on the public issue, and the report is never routed to the owner.
5. Without the security module `task_create` refuses `security-watch`: keep this Settle task open rather than finishing it,
   answer the Maintainer's task with what is missing (the report stays on its task), and arm the Settle task with
   `task_wait` (`until` an hour or two ahead) to try again. A repeated ask finds this Settle task open, so it reaches the
   Steward again; once `fleet_catalog` lists `security-watch`, file the handoff (step 1) and answer the Maintainer's wait
   with its id.
