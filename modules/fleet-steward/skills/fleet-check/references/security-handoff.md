# A Maintainer's security handoff

A Maintainer triage run that finds a new issue is a security or privacy report puts the report on its own task and waits on
the Steward with `task_wait for: delegator`. Its task stays open on that wait, so nothing here comments on it until the
report is actually with Security Watch.

1. `task_create` `assignee: security-watch`, label `security`, `deliverable` `report`, no rubric, marker
   `security:handoff:<owner>/<repo>-<number>` (the issue, e.g. `aiden-hq/aidenhq-2377`) and `dedupe_closed: true`, so a
   sweep that reports the same issue gets the original task back (`deduplicated: true`). The response doesn't name the
   task's status: read it with `task_get` (`state.kind` and `assignee`) before deciding anything.
2. Compare the incoming redacted summary with what that task records, then judge by its state and its assignee (a handoff
   can be routed on, and reopening it wakes whoever holds it now):
   - **the same report, open or `done`, `assignee: security-watch`:** change nothing; answer the Maintainer's wait with its
     identifier (step 5).
   - **new evidence, open, `assignee: security-watch`:** add it as a comment, then answer the wait.
   - **new evidence, `done`, `assignee: security-watch`:** `task_comment` `reopen: true` with the new redacted finding, then
     answer the wait.
   - **`cancelled`, or any state without `assignee: security-watch`:** reopening would wake whoever holds it. File it again
     with the same `task_create` under the marker `security:handoff:<owner>/<repo>-<number>-<slug>` (`<slug>`: a few
     lowercase words of what was reported and where, e.g. `token-in-readme`, taken from the finding so a re-report returns
     this same follow-up), with a description that follows the earlier task by identifier. Read it with `task_get` and judge
     it by this step once more. If it too is `cancelled` or has moved, post nothing on the Maintainer's task (a cancelled
     handoff is not delivery) and record that on this Settle task instead.
3. The description holds only the redacted summary, standing alone (Security Watch can't read the GitHub issue): what was
   reported and its impact (a token, key or password and where it was found; a privacy or access defect and what it
   exposes), and the issue as `owner/name#number`. Never the live token, key or password, private data or a longer excerpt.
4. Nothing goes on the public issue, and the report is never routed to the owner. The Maintainer hears nothing until the
   report is with Security Watch: a comment on its task answers its wait, so it is not a progress note, and a dropped
   handoff is never announced there.
5. Answer the Maintainer's wait (`task_comment` on the Maintainer's task) once the report is with Security Watch, naming
   the task that carries it (step 1's, its reopened self, or the follow-up). That is the only thing said there, and only
   when it is true.
6. Without the security module `task_create` refuses `security-watch`: say that on this Settle task (not on the
   Maintainer's, whose wait stays unanswered), keep it open, and arm it with `task_wait` (`until` an hour or two ahead) to
   try again; once `fleet_catalog` lists `security-watch`, file the handoff (step 1) and answer the wait.
