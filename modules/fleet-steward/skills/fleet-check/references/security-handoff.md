# A Maintainer's security handoff

A Maintainer triage run that finds a new issue is a security or privacy report puts the report on its own task and waits on
the Steward with `task_wait for: delegator`.

1. `task_create` `assignee: security-watch`, label `security`, `deliverable` `report`, no rubric, marker
   `security:handoff:<owner>/<repo>-<number>` (the issue, e.g. `aiden-hq/aidenhq-2377`) and `dedupe_closed: true`, so a
   later sweep that reports the same issue gets the original task back (`deduplicated: true`) instead of filing a second
   handoff. What that task's state decides:
   - **open:** the finding goes on it as a comment, and the Maintainer's wait is answered with its id.
   - **closed (`done` or `cancelled`):** a comment there wakes nobody, so never treat it as delivered. Reopen it with
     `task_comment` `reopen: true`, carrying the new redacted finding, so Security Watch gets it; when that reopen is
     refused, file a new handoff whose marker adds the finding, `security:handoff:<owner>/<repo>-<number>-<short-slug>`,
     and say in its description that it follows the closed task's id.
2. The description holds only the redacted summary: what was reported and its impact (a token, key or password and where it
   was found; a privacy or access defect and what it exposes), and the issue as `owner/name#number`. Never the live token,
   key or password, and never private data or a longer excerpt. Security Watch can't read the GitHub issue, so the summary
   must stand alone.
3. Answer the Maintainer's wait (`task_comment` on the Maintainer's task) with the id of the task that actually carries the
   report to Security Watch: the open task from step 1, or the reopened or newly filed one. Only say the report is already
   with Security Watch when that task is open; a closed one is not a delivery.
4. Nothing goes on the public issue, and the report is never routed to the owner.
5. Without the security module `task_create` refuses `security-watch`: keep this Settle task open rather than finishing it,
   answer the Maintainer's task with what is missing (the report stays on its task), and arm the Settle task with
   `task_wait` (`until` an hour or two ahead) to try again. A repeated ask finds this Settle task open, so it reaches the
   Steward again; once `fleet_catalog` lists `security-watch`, file the handoff (step 1) and answer the Maintainer's wait
   with its id.
