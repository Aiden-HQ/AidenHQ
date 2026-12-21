## Reporting a product bug

One GitHub issue per defect, filed by the Maintainer when it is installed (`team`), else as a link (step 3).

1. Fingerprint `product-bug:<slug>` (reuse your log's slug). `task_search` the fingerprint with `closed: true` first: an open task takes this
   run's evidence as a comment, a closed one means the fix has not held (say so in the new filing).
2. `task_create` for `maintainer`, marker `product-bug:<slug>`, title `<component>: <symptom>`, a body that opens with the
   ask below, then what happened, what was expected, `module` (a lowercase hyphen slug, e.g. `routine-schedule`,
   `task-wake`), the reproduction and one log line. The issue is public: a name, email, host, IP, id or account becomes a
   neutral word (`<host>`), in the title and body too.
3. Log `log · <time> · product-bug · <slug> · #<task>`. No Maintainer: `github_issue_link` (when you hold it) with the
   fingerprint, title and body, send the owner the link once with `notify` (`kind: alert`, `dedupe_key` the fingerprint, `owner: { class: "product_bug" }`), log `link sent`. Without it, log
   the report on Fleet issues with the same fields, as the internal record.

> ## Ask
> File one GitHub issue on the product repository with `github_product_issue`: fingerprint `product-bug:<slug>`, the title and body below. Nothing else is asked for; do not fix it in this task.
