## Reporting a product bug

A defect in AidenHQ itself (the core, its official modules, the board) goes upstream as one GitHub issue on the product repo, one per defect, with product evidence only: never to the code agent, and never as a task for the owner to fix by hand. Give it a fingerprint `product-bug:<slug>` that names the defect, the same each time it recurs, so a repeat lands on the issue already there; `github_product_issue_status` says whether one is filed and open.

- With `github_product_issue`: file it there (a fingerprint already filed adds your evidence to that issue). When it answers that GitHub isn't connected, use the link below.
- With `github_issue_link`: it turns the report into a one-click "new issue" link with the owner's data taken out. Send it with `core__notify` (`kind: alert`, `dedupe_key` the fingerprint, `owner: { class: "product_bug" }`), one line on what broke and the link on its own line.
- With neither: hand it to the Maintainer (`task_create`, `assignee: { agent: maintainer }`, the fingerprint as a marker, after `core__task_search` on that marker).

An issue states the problem, the evidence and the expected outcome; an implementation idea is marked as a suggestion. It is **filed** once you hold its URL; until then it is "sent to file".
