# A Maintainer's security handoff

A Maintainer triage run that finds a new issue is a security or privacy report puts the report on its own task and waits on
the Steward with `task_wait for: delegator`. Its task stays open on that wait, so nothing here comments on it until the
report is actually with Security Watch.

1. `task_create` `assignee: security-watch`, label `security`, `deliverable` `report`, no rubric, marker
   `security:handoff:<owner>/<repo>-<number>` (the issue, e.g. `aiden-hq/aidenhq-2377`) and `dedupe_closed: true`, so a
   sweep that reports the same issue gets the original task back (`deduplicated: true`) instead of filing a second
   handoff. The response names the task's id, title, labels and assignee but **not its status**, so read it with
   `task_get` (`state.kind` and `assignee`) before deciding anything.
2. Compare the incoming redacted summary with what that task already records, then judge by both its state and its
   assignee — a handoff can be routed on to another agent, and reopening it wakes whoever holds it now:
   - **the same report, open or `done`, and `assignee: security-watch`:** the report is with Security Watch, or was and it
     has finished with it. Change nothing and answer the Maintainer's wait with its identifier (step 5).
   - **new evidence, open and `assignee: security-watch`:** add it as a comment there, then answer the wait with its
     identifier.
   - **new evidence, `done` and `assignee: security-watch`:** reopen it with `task_comment` `reopen: true` carrying the
     new redacted finding, then answer the wait with its identifier.
   - **`cancelled`, or any state without `assignee: security-watch`:** the report is not with Security Watch, and
     reopening would wake whoever holds it now. File it again with the same `task_create` as step 1, under the marker
     `security:handoff:<owner>/<repo>-<number>-<slug>`, where `<slug>` is a few lowercase words of what was reported and
     where (e.g. `token-in-readme`), and a description saying it follows the earlier task by identifier. The slug comes
     from the finding, not from the sweep, so re-reporting the same thing returns this same follow-up
     (`deduplicated: true`): read it with `task_get` and judge it by this step once more. If it is open or `done` and
     assigned to `security-watch`, answer the Maintainer's wait with its identifier. If it too is `cancelled` or has
     moved, post nothing on the Maintainer's task — a cancelled handoff is not delivery — and record that on this Settle
     task instead.
3. The description holds only the redacted summary: what was reported and its impact (a token, key or password and where it
   was found; a privacy or access defect and what it exposes), and the issue as `owner/name#number`. Never the live token,
   key or password, and never private data or a longer excerpt. Security Watch can't read the GitHub issue, so the summary
   must stand alone.
4. Nothing goes on the public issue, and the report is never routed to the owner. For the same reason, the Maintainer
   hears nothing until the report is with Security Watch: a comment on its task answers its wait and wakes it, so it is
   not a progress note, and a dropped handoff is never announced there.
5. Answer the Maintainer's wait (`task_comment` on the Maintainer's task) once the report is with Security Watch, naming
   the task that carries it: the task from step 1, its reopened self, or the follow-up from step 2. That is the only thing
   said there, and only when it is true.
6. Without the security module `task_create` refuses `security-watch`: say that on this Settle task (not on the
   Maintainer's, whose wait stays unanswered), keep the Settle task open, and arm it with `task_wait` (`until` an hour or
   two ahead) to try again. A repeated ask finds this Settle task open, so it reaches the Steward again; once
   `fleet_catalog` lists `security-watch`, file the handoff (step 1) and answer the Maintainer's wait with its id.
