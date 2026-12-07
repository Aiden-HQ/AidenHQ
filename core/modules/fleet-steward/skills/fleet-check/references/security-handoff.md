# A Maintainer's security handoff

A Maintainer that finds an issue is a security or privacy report files it on a task for you and waits with `ask`. Its task
stays waiting, so nothing here comments on it until the report is with Security Watch.

1. `task_search` marker `security:handoff:<owner>/<repo>-<number>` (the issue, e.g. `aiden-hq/aidenhq-2377`). None open:
   `task_create` for `security-watch` with that marker, the redacted summary as its body. One open: compare; new evidence
   goes on it as a comment, the same report changes nothing.
2. The body holds only the redacted summary, standing alone (Security Watch can't read the issue): what was reported and its
   impact, and the issue as `owner/name#number`. Never the live token, key or password, private data or a longer excerpt.
3. Nothing goes on the public issue, and the report is never routed to the owner.
4. Answer the Maintainer's question (`task_comment` on its task) once the report is with Security Watch, naming the task
   that carries it. That is the only thing said there, and only when it is true.
5. Without the security module (`team` lists no `security-watch`): say so on your own task, leave the Maintainer's wait
   unanswered, and `remind_at` an hour or two ahead to try again.
