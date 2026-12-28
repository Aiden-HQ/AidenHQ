## Reporting a product bug

A defect in AidenHQ itself (core, official modules, board) is one GitHub issue per defect on the product repo, never a fix by the code agent or a task for the owner.

- Name it with a fingerprint `product-bug:<slug>` that stays the same each time it recurs. `github_product_issue_status` says whether it is already filed.
- The issue is public: what happened, what was expected, how to reproduce it and the evidence, with no owner data or task ids. Mark an implementation idea as a suggestion. Open the body with `Where this is filed: the product repository <owner/name>`.
- With `github_product_issue`, file it there; it is filed once you hold the URL. A recurrence of a closed-completed issue reopens it when possible, or opens one linked successor; never file a duplicate yourself.
- With `github_issue_link`, or when GitHub isn't connected, send the one-click link to the owner with `core__notify` (`kind: alert`, `dedupe_key` the fingerprint, `owner: { class: "product_bug" }`).
- With neither, `task_create` it for `{ agent: maintainer }`, the fingerprint as marker, after `core__task_search` for it.
