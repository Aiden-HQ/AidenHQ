## Reporting a product bug

One GitHub issue per defect, filed by the Maintainer (when in `fleet_catalog` and GitHub is connected), else as a link (step 3).

1. Fingerprint `product-bug:<slug>` (reuse your log's slug).
2. `task_create` `assignee: maintainer`, marker `product-bug:<slug>`, `dedupe_closed: true`, title `<component>: <symptom>`, a
   description that opens with the ask below, then what happened, expected, `module` (a lowercase hyphen slug matching
   `^[a-z][a-z0-9-]{0,63}$`, e.g. `apply-config`, `routine-dispatch`, `task-wake`; the finer component goes in the title and
   body), `version` (the sha the failing run ran under, from `fleet_generation_status`), the pin at filing, `reproduction`,
   one log line. `github_product_issue` refuses any other `module` (`Invalid string ... at evidence.module`): the Maintainer
   corrects the slug and retries the call, because a refile under the same marker returns the existing task with its
   description unchanged. That error is validation of the call's arguments, not the brief coming back to be refiled.
   The issue is public: a name, email, host, IP, uuid, account or chat id becomes a neutral word (`<host>`), in
   the brief's body, title and evidence too (name things by role, leave task ids out): the `github_product_issue`
   card's reviewer holds the post to the brief's text, so a literal value there loops the filing.
3. Log `log · <time> · product-bug · <slug> · <task id>`. No Maintainer, or GitHub signed out (the tool still works): `github_issue_link` with fingerprint,
   title, body and `evidence`, send the owner the link, log `link sent` (never resent; digest lists it as waiting). Only without the `github_issue_link` tool: log the report on Fleet issues with the same fields, as the internal record.

> ## Ask
> File one GitHub issue on the product repository `Aiden-HQ/AidenHQ` with `github_product_issue`: fingerprint `product-bug:<slug>`, the title and body below, and the evidence fields given. Nothing else is asked for; do not fix it in this task.
