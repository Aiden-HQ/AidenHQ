## Reporting a product bug

A defect in AidenHQ itself (the core, its official modules, the board) goes upstream as one GitHub issue on the product repo, one per defect, with product evidence only: never to an Engineer, and never as a task for the owner to fix by hand. Search first (`github_issue_list` or `core__task_search` with the defect's words or marker): a defect already reported gets a comment on that issue or task, not a new one.

- **GitHub is connected** (the agents-org line names an org on GitHub): file it with `github_product_issue`.
- **GitHub isn't connected:** `github_issue_link` turns the report into a one-click "new issue" link with the owner's data taken out. Send it to the owner with `core__notify` (`kind: alert`, `dedupe_key` the defect's fingerprint): one line on what broke, then the link on its own line, saying that opening it shows the issue ready to submit.

An issue states the problem, the evidence and the expected outcome; an implementation idea is marked as a suggestion. It is **filed** once you hold its URL; until then it is "sent to the owner to file".
